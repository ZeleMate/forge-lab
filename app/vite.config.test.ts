// The dev server stands in front of TrueForge's API, which has no login, so what it
// refuses other pages is checked here: first the config, then a real dev server with a
// stand-in for TrueForge behind it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inlineScriptHashes } from "@forge-lab/lib/csp";
import { HOST, TRUEFORGE_ORIGIN } from "@forge-lab/lib/ports";
import { createServer, type ViteDevServer } from "vite";
import config from "./vite.config";

test("the app listens on loopback only and forwards the API to TrueForge", () => {
  expect(config.server?.host).toBe(HOST);
  expect(config.server?.proxy?.["/api"]).toMatchObject({ target: TRUEFORGE_ORIGIN });
});

test("other pages can't read the API through the app, or put the app in a frame", () => {
  // Left out, Vite allows every localhost origin.
  expect(config.server?.cors).toBe(false);
  expect(config.server?.headers).toMatchObject({ "X-Frame-Options": "DENY" });
});

test("no other host name is accepted, which would allow DNS rebinding", () => {
  expect(config.server?.allowedHosts).toBeUndefined();
});

describe("the running dev server", () => {
  let api: ReturnType<typeof Bun.serve>;
  let vite: ViteDevServer;
  let origin: string;
  const editor = process.env.LAUNCH_EDITOR;

  beforeAll(async () => {
    // Should the editor endpoint ever answer again, its test starts this and not a real editor.
    process.env.LAUNCH_EDITOR = "/usr/bin/true";
    api = Bun.serve({ port: 0, hostname: HOST, fetch: () => Response.json({ data: "a chat" }) });
    // These options are merged over vite.config.ts, so only the ports and the target
    // differ from what the user runs. Port 0 means any free one.
    vite = await createServer({
      root: import.meta.dir,
      configFile: `${import.meta.dir}/vite.config.ts`,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { port: 0, proxy: { "/api": { target: api.url.origin } } },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("the dev server has no port");
    origin = `http://${HOST}:${address.port}`;
  });
  afterAll(async () => {
    // Assigning `undefined` to an environment variable would store the text "undefined".
    if (editor === undefined) delete process.env.LAUNCH_EDITOR;
    else process.env.LAUNCH_EDITOR = editor;
    await vite.close();
    await api.stop(true);
  });

  test("its own page reads the API through the proxy", async () => {
    const res = await fetch(`${origin}/api/v1/sessions`);
    expect(await res.json()).toEqual({ data: "a chat" });
  });

  test("another localhost page gets no CORS header, on the API or the page", async () => {
    for (const path of ["/api/v1/sessions", "/"]) {
      const res = await fetch(origin + path, { headers: { origin: "http://localhost:3000" } });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  test("a foreign host name is refused, so DNS rebinding doesn't reach the API", async () => {
    const res = await fetch(`${origin}/api/v1/sessions`, { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  // A plain GET from any page (an `<img>` is enough) would start the editor on a path it chose.
  test("no page can open a file in the editor", async () => {
    for (const path of [
      "/__open-in-editor?file=/etc/hosts",
      "/__open-in-editor",
      "/__open-in-editor/?file=/etc/hosts",
    ]) {
      expect((await fetch(origin + path)).status).toBe(403);
    }
  });

  // Mermaid's image node loads its URL without asking, and an HTML file the Agent wrote
  // opens in a frame that gets this policy too. Without it, either could send the chat
  // to any server.
  test("the page loads, connects to and runs only its own server's things", async () => {
    const html = await (await fetch(`${origin}/`, { headers: { accept: "text/html" } })).text();
    const loadedBefore: string[] = [];
    const nonces: (string | null)[] = [];
    // One list of rules per policy. A single hash-based policy covers both inline scripts
    // and dynamic imports without needing a second policy or `'unsafe-inline'`.
    const policies: string[][] = [];
    // Bun's streaming HTML parser: each handler runs as its tag goes by, in page order.
    new HTMLRewriter()
      .on("img, link, style, script", {
        element(el) {
          if (policies.length === 0) loadedBefore.push(el.tagName);
        },
      })
      .on("script", {
        element(el) {
          nonces.push(el.getAttribute("nonce"));
        },
      })
      .on('meta[http-equiv="Content-Security-Policy"]', {
        element(el) {
          policies.push((el.getAttribute("content") ?? "").split("; "));
        },
      })
      .transform(html);

    const [rules] = policies;
    expect(policies).toHaveLength(1);
    expect(rules).toContain("default-src 'self'");
    expect(rules).toContain("img-src 'self' data: blob:");
    expect(rules).toContain("connect-src 'self'");
    expect(rules).toContain("worker-src 'self' blob:");
    // A frame or a form can carry text out in its address, and `base-uri` could point every
    // relative link elsewhere. The guard's policy must equal this one, so loosening both
    // passes that test and has to fail here.
    expect(rules).toContain("frame-src 'self' data: blob:");
    expect(rules).toContain("form-action 'self'");
    expect(rules).toContain("base-uri 'self'");
    expect(rules).toContain("object-src 'none'");
    // No script carries a nonce (which would pass on to dynamic `import()`), and script
    // directives never allow `'unsafe-inline'`.
    expect(nonces.length).toBeGreaterThan(0);
    expect(nonces.every((n) => n === null)).toBe(true);
    const scriptRules = (rules ?? []).filter((r) => r.startsWith("script-src"));
    expect(scriptRules).toHaveLength(1);
    expect(scriptRules[0]).not.toContain("'unsafe-inline'");
    expect(scriptRules[0]).not.toContain("'nonce-");
    // Every inline script Vite injected (e.g. React Refresh preamble) has its exact SHA-256 hash.
    const expectedHashes = inlineScriptHashes(html);
    expect(expectedHashes.length).toBeGreaterThan(0);
    expect(scriptRules[0]).toBe(`script-src 'self' ${expectedHashes.join(" ")}`);
    // A policy counts only from where it stands. Vite's own scripts may come before it.
    expect(loadedBefore.filter((tag) => tag !== "script")).toEqual([]);
  });

  test("the chat UI's devtools widget, which loads its code from a CDN, is replaced", async () => {
    const found = await vite.environments.client.pluginContainer.resolveId("@openuidev/devtools");
    expect(found?.id).toBe(`${import.meta.dir}/src/no-devtools.ts`);
  });

  test("the page can't be framed", async () => {
    const res = await fetch(`${origin}/`, { headers: { accept: "text/html" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

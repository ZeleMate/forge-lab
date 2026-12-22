// The dev server stands in front of TrueForge's API, which has no login, so what it
// refuses other pages is checked here: first the config, then a real dev server with a
// stand-in for TrueForge behind it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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

  beforeAll(async () => {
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

  // Mermaid's image node loads its URL without asking, and an HTML file the Agent wrote
  // opens in a frame that gets this policy too. Without it, either could send the chat
  // to any server.
  test("the page loads, connects to and runs only its own server's things", async () => {
    const html = await (await fetch(`${origin}/`, { headers: { accept: "text/html" } })).text();
    const policy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1]?.split("; ") ?? [];
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("img-src 'self' data: blob:");
    expect(policy).toContain("connect-src 'self'");
    // A policy counts only from where it stands, so nothing that loads may come before it.
    expect(html.slice(0, html.indexOf("Content-Security-Policy"))).not.toMatch(/<(img|link|style)\b/);

    // `find` returns undefined when there's no such rule, and the match then fails.
    const nonce = /^script-src 'self' 'nonce-([0-9a-f-]{36})'$/.exec(
      policy.find((r) => r.startsWith("script-src")) ?? "",
    )?.[1];
    expect(nonce).toBeDefined();
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
  });

  test("the page can't be framed", async () => {
    const res = await fetch(`${origin}/`, { headers: { accept: "text/html" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

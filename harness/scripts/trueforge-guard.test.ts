// The guard on Node, where TrueForge runs, in front of a stand-in server. `bun run dev`
// checks the real TrueForge at every start (scripts/dev.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { buildPagePolicy } from "@forge-lab/lib/csp";
import { HOST } from "@forge-lab/lib/ports";

const REPO = `${import.meta.dir}/../..`;
const HARNESS_DIR = `${import.meta.dir}/..`;
// Two servers in one process: the guarded one on PORT, and one on another port, as the
// sandbox's network proxy is. The second prints its port, since it takes any free one.
const STAND_IN = `
  import { createServer } from "node:http";
  const answer = (req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("a chat");
  const main = createServer(answer);
  main.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n"));
  main.on("connect", (_req, socket) => socket.end("HTTP/1.1 200 Connection Established\\r\\n\\r\\n"));
  main.listen(Number(process.env.PORT), "${HOST}", () => {
    const other = createServer(answer).listen(0, "${HOST}", () => console.log(other.address().port));
  });`;

let node: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
let guardedPort = 0;
let guarded = "";
let other = "";

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: HOST, fetch: () => new Response() });
  const port = probe.port ?? 0;
  await probe.stop(true);
  return port;
}

// Reads until the first newline so a chunk split or early exit doesn't silently corrupt the port.
async function readFirstLine(proc: Bun.Subprocess<"ignore", "pipe", "inherit">): Promise<string> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (!buf.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stand-in exited early (code ${await proc.exited})`);
      buf += decoder.decode(value, { stream: true });
    }
    return buf.slice(0, buf.indexOf("\n")).trim();
  } finally {
    reader.releaseLock();
  }
}

function sendRaw(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({ host: HOST, port }, () => socket.write(request));
    socket.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

beforeAll(async () => {
  guardedPort = await freePort();
  node = Bun.spawn(["node", "--import", "./scripts/trueforge-guard.ts", "--input-type=module", "-e", STAND_IN], {
    cwd: HARNESS_DIR,
    env: { PATH: process.env.PATH ?? "", PORT: String(guardedPort) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const otherPort = await readFirstLine(node);
  guarded = `${HOST}:${guardedPort}`;
  other = `${HOST}:${otherPort}`;
});
afterAll(async () => {
  if (!node) return;
  node.kill();
  await node.exited;
});

const get = (at: string, headers: Record<string, string> = {}) => fetch(`http://${at}/`, { headers });

describe("the guard", () => {
  test("scripts, the server's own page and the chat app pass", async () => {
    const sources: Record<string, string>[] = [
      {},
      { origin: `http://${guarded}` },
      { origin: "http://127.0.0.1:5173" },
    ];
    for (const headers of sources) expect(await (await get(guarded, headers)).text()).toBe("a chat");
  });

  test("a rebound host name and another site's page get a 403 and no content", async () => {
    const sources: Record<string, string>[] = [
      { host: "evil.example" },
      { host: `evil.example:${guardedPort}` },
      { origin: "https://evil.example" },
      { origin: "null" },
    ];
    for (const headers of sources) {
      const res = await get(guarded, headers);
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("a chat");
    }
  });

  test("answers carry the page policy and can't be framed by another site", async () => {
    const html = await Bun.file(`${REPO}/harness/node_modules/@truefoundry/trueforge/dist/_frontend/index.html`).text();
    const expectedPolicy = buildPagePolicy(html, {
      frameAncestors: "'self'",
      replaceTokens: { "%%TRUEFORGE_BASE_PATH%%": "/" },
    });
    const { headers } = await get(guarded);
    expect(headers.get("content-security-policy")).toBe(expectedPolicy);
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  test("other servers in the process are left alone, as the sandbox's proxy needs", async () => {
    const res = await get(other, { host: "pypi.org" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  test("upgrade and connect sockets follow the same host and origin rule", async () => {
    const upgradeReq = (host: string, origin?: string) =>
      [
        "GET /ws HTTP/1.1",
        `Host: ${host}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        ...(origin ? [`Origin: ${origin}`] : []),
        "",
        "",
      ].join("\r\n");

    expect(await sendRaw(guardedPort, upgradeReq(guarded, `http://${guarded}`))).toStartWith("HTTP/1.1 101");
    expect(await sendRaw(guardedPort, upgradeReq(guarded, "https://evil.example"))).toBe("");
    expect(await sendRaw(guardedPort, upgradeReq(`evil.example:${guardedPort}`))).toBe("");

    const connectReq = (host: string) => [`CONNECT ${host} HTTP/1.1`, `Host: ${host}`, "", ""].join("\r\n");
    expect(await sendRaw(guardedPort, connectReq(guarded))).toStartWith("HTTP/1.1 200");
    expect(await sendRaw(guardedPort, connectReq(`evil.example:${guardedPort}`))).toBe("");
  });

  test("invalid PORT fails fast at startup rather than failing open", async () => {
    for (const badPort of ["abc", "0", "99999"]) {
      const proc = Bun.spawn(["node", "--import", "./scripts/trueforge-guard.ts", "-e", ""], {
        cwd: HARNESS_DIR,
        env: { PATH: process.env.PATH ?? "", PORT: badPort },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await proc.exited).not.toBe(0);
    }
  });

  test("blank PORT falls back safely and a late PORT change (like --port) is still guarded", async () => {
    const latePort = await freePort();
    // Starts with PORT="" (must not become 0), then sets PORT after --import as TrueForge's --port does.
    const lateScript = `
      import { createServer } from "node:http";
      process.env.PORT = "${latePort}";
      createServer((_req, res) => res.end("ok")).listen(${latePort}, "${HOST}", () => console.log("ready"));
    `;
    const proc = Bun.spawn(
      ["node", "--import", "./scripts/trueforge-guard.ts", "--input-type=module", "-e", lateScript],
      {
        cwd: HARNESS_DIR,
        env: { PATH: process.env.PATH ?? "", PORT: "" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    try {
      expect(await readFirstLine(proc)).toBe("ready");
      const allowed = await get(`${HOST}:${latePort}`);
      expect(allowed.status).toBe(200);
      const refused = await get(`${HOST}:${latePort}`, { host: `evil.example:${latePort}` });
      expect(refused.status).toBe(403);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});

describe("the page policy", () => {
  const read = (path: string) => Bun.file(`${REPO}/${path}`).text();
  const trueforgePolicy = (html: string) =>
    buildPagePolicy(html, {
      frameAncestors: "'self'",
      replaceTokens: { "%%TRUEFORGE_BASE_PATH%%": "/" },
    });

  // A TrueForge bump can add an inline script in a form the policy doesn't allow yet.
  test("allows every inline script of the installed TrueForge page", async () => {
    const html = await read("harness/node_modules/@truefoundry/trueforge/dist/_frontend/index.html");
    const rendered = html.replaceAll("%%TRUEFORGE_BASE_PATH%%", "/");
    // Independent check with Bun's HTMLRewriter so a parser bug in `lib/csp.ts` can't hide itself.
    const inlineBodies = new Set<string>();
    let inInline = false;
    let buf = "";
    new HTMLRewriter()
      .on("script", {
        element(el) {
          inInline = !el.hasAttribute("src");
          buf = "";
          el.onEndTag(() => {
            if (inInline && buf.length > 0) inlineBodies.add(buf);
            inInline = false;
          });
        },
        text(chunk) {
          if (inInline) buf += chunk.text;
        },
      })
      .transform(rendered);

    const expectedHashes = new Set(
      [...inlineBodies].map((body) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`),
    );
    const policy = trueforgePolicy(html);
    const scriptSrc = policy.split("; ").find((rule) => rule.startsWith("script-src ")) ?? "";
    const actualHashes = scriptSrc.match(/'sha256-[^']+'/g) ?? [];
    expect(expectedHashes.size).toBeGreaterThan(0);
    expect(actualHashes).toHaveLength(expectedHashes.size);
    expect(new Set(actualHashes)).toEqual(expectedHashes);
  });

  test("hashes inline scripts regardless of tag casing", () => {
    expect(trueforgePolicy("<SCRIPT>window.x = 1;</SCRIPT>")).toBe(trueforgePolicy("<script>window.x = 1;</script>"));
  });

  test("is the chat app's policy, but for the script rule and framing", async () => {
    const app =
      /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(await read("app/index.html"))?.[1] ?? "";
    expect(buildPagePolicy("")).toBe(app);
    expect(trueforgePolicy("")).toBe(`${app}; frame-ancestors 'self'`);
  });
});

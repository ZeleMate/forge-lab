// The guard on Node, where TrueForge runs, in front of a stand-in server. `bun run dev`
// checks the real TrueForge at every start (scripts/dev.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { HOST } from "@forge-lab/lib/ports";
import { MAX_EVENTS_BYTES, mayPostEvents } from "./lib/approval-policy";
import { pagePolicy, scriptElements } from "./lib/page-policy";

const REPO = `${import.meta.dir}/../..`;
const HARNESS_DIR = `${import.meta.dir}/..`;
// Two servers in one process: the guarded one on PORT, and one on another port, as the
// sandbox's network proxy is. The second prints its port, since it takes any free one.
// A POST gets its body back: read through the HTTP adapter TrueForge itself uses, or from
// the plain stream under /plain. GET /drain starts the shutdown and answers a moment later.
const STAND_IN = `
  import { realpathSync } from "node:fs";
  import { createServer } from "node:http";
  import { createRequire } from "node:module";
  const trueforge = realpathSync("node_modules/@truefoundry/trueforge/package.json");
  const { getRequestListener } = createRequire(trueforge)("@hono/node-server");
  const echo = getRequestListener(async (req) => new Response("got " + (await req.text())));
  const answer = async (req, res) => {
    if (req.method === "POST" && !req.url.startsWith("/plain")) return echo(req, res);
    let body = "a chat";
    if (req.method === "POST") {
      body = "got ";
      for await (const chunk of req) body += chunk;
    }
    if (req.url === "/drain") {
      main.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    res.writeHead(200, { "content-type": "text/plain" }).end(body);
  };
  const main = createServer(answer);
  main.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n"));
  main.on("connect", (_req, socket) => socket.end("HTTP/1.1 200 Connection Established\\r\\n\\r\\n"));
  main.listen(Number(process.env.PORT), "${HOST}", () => {
    const other = createServer(answer).listen(0, "${HOST}", () => console.log(other.address().port));
  });`;

type StandIn = Bun.Subprocess<"ignore", "pipe", "inherit">;
let node: StandIn | undefined;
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

function startStandIn(port: number): StandIn {
  return Bun.spawn(["node", "--import", "./scripts/trueforge-guard.ts", "--input-type=module", "-e", STAND_IN], {
    cwd: HARNESS_DIR,
    env: { PATH: process.env.PATH ?? "", PORT: String(port) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
}

beforeAll(async () => {
  guardedPort = await freePort();
  node = startStandIn(guardedPort);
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
    const { headers } = await get(guarded);
    expect(headers.get("content-security-policy")).toContain("connect-src 'self'");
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

  // `server.close()` empties `address()`, but open connections still get answers.
  test("a server that is shutting down still refuses other hosts on its open connections", async () => {
    const port = await freePort();
    const closing = startStandIn(port);
    try {
      await readFirstLine(closing);
      const request = (path: string, host: string, ...more: string[]) =>
        [`GET ${path} HTTP/1.1`, `Host: ${host}`, ...more, "", ""].join("\r\n");
      // Both go out on one connection; by the time the second is read, `close()` has run.
      const answers = await sendRaw(
        port,
        request("/drain", `${HOST}:${port}`) + request("/", `evil.example:${port}`, "Connection: close"),
      );
      expect(answers.match(/HTTP\/1\.1 \d+/g)).toEqual(["HTTP/1.1 200", "HTTP/1.1 403"]);
    } finally {
      closing.kill();
      await closing.exited;
    }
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

describe("an Approval that outlasts its call", () => {
  const EVENTS = "/api/v1/sessions/s1/turns/t1/events";
  const post = (body: string, path = EVENTS) =>
    fetch(`http://${guarded}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const policy = (name: string, server_name = "sessions", expire_at?: string) => ({
    server_name,
    name,
    policy: { type: "allow_session", ...(expire_at ? { expire_at } : {}) },
  });
  const sticky = (...policies: unknown[]) =>
    JSON.stringify({ events: [{ type: "user.tool_approval_policy", policies }] });
  const ONCE = { type: "user.tool_approval", thread_id: "main", tool_call_id: "c1", approval: { status: "allow" } };
  const inTenMinutes = new Date(Date.now() + 600_000).toISOString();

  const GATED = ["get_chat_turn", "list_chat_events", "fork_turn", "rerun_turn", "cancel_session"];
  test.each(GATED)("%s can't be allowed for the session or for 10 minutes", async (tool) => {
    for (const body of [sticky(policy(tool)), sticky(policy(tool, "sessions", inTenMinutes))]) {
      const res = await post(body);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Approval for every call");
    }
  });

  test("nor can all tools, all servers, or a policy that names no server", async () => {
    const wide = [
      sticky(policy("*")),
      sticky(policy("get_chat_turn", "*")),
      sticky({ name: "get_chat_turn", policy: { type: "allow_session" } }),
      sticky(null),
      JSON.stringify({ events: [{ type: "user.tool_approval_policy" }] }),
    ];
    for (const body of wide) expect((await post(body)).status).toBe(403);
  });

  test("one such policy among harmless entries is enough to refuse the request", async () => {
    expect((await post(sticky(policy("ask_wiki_question", "deepwiki"), policy("fork_turn")))).status).toBe(403);
    const mixed = { events: [ONCE, { type: "user.tool_approval_policy", policies: [policy("fork_turn")] }] };
    expect((await post(JSON.stringify(mixed))).status).toBe(403);
  });

  test("another spelling of the path, the tool or the event doesn't get around it", async () => {
    const body = sticky(policy("get_chat_turn"));
    for (const path of [`${EVENTS}?x=1`, EVENTS.replace("events", "%65vents"), `${EVENTS}/`, `${EVENTS}%ff`]) {
      expect((await post(body, path)).status).toBe(403);
    }
    expect((await post(body.replace("get_chat_turn", "get\\u005fchat_turn"))).status).toBe(403);
    expect((await post(body.replace("tool_approval_policy", "tool\\u005fapproval_policy"))).status).toBe(403);
    expect((await post(`\uFEFF${body}`)).status).toBe(403);
  });

  // Both readers: TrueForge's HTTP adapter and a plain stream.
  test.each([EVENTS, `/plain${EVENTS}`])("everything else reaches the server unchanged (%s)", async (path) => {
    const fine = [
      JSON.stringify({ events: [ONCE] }),
      JSON.stringify({ events: [{ ...ONCE, approval: { status: "deny", reason: "no" } }] }),
      JSON.stringify({
        events: [{ type: "user.tool_response", thread_id: "main", tool_call_id: "c1", content: "é ✓" }],
      }),
      JSON.stringify({ events: [{ type: "user.mcp_auth_continue" }] }),
      sticky(policy("ask_wiki_question", "deepwiki")),
      // Longer than one network chunk.
      JSON.stringify({ events: [{ type: "user.tool_response", content: "x".repeat(300_000) }] }),
      // Valid JSON of the wrong shape is TrueForge's to refuse.
      "{}",
      "null",
    ];
    for (const body of fine) {
      const res = await post(body, path);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(`got ${body}`);
    }
  });

  test("a body the guard can't read doesn't pass", async () => {
    for (const body of ["", "{", "not json"]) expect((await post(body)).status).toBe(400);
    const tooLong = JSON.stringify({ events: [], pad: "x".repeat(MAX_EVENTS_BYTES) });
    expect((await post(tooLong)).status).toBe(413);
  });

  test("other routes keep their bodies, whatever they hold", async () => {
    const message = JSON.stringify({ input: [{ type: "user.message", content: "user.tool_approval_policy" }] });
    for (const body of [message, "not json"]) {
      const res = await post(body, "/api/v1/sessions/s1/turns");
      expect(await res.text()).toBe(`got ${body}`);
    }
  });

  test("a path that can't be decoded counts as the events route", () => {
    expect(mayPostEvents("/api/v1/sessions/%ff/turns")).toBe(true);
    expect(mayPostEvents("/api/v1/sessions/s1/turns")).toBe(false);
  });
});

describe("the page policy", () => {
  const read = (path: string) => Bun.file(`${REPO}/${path}`).text();

  // A TrueForge bump can add an inline script in a form the policy doesn't allow yet.
  test("allows every inline script of the installed TrueForge page", async () => {
    const html = await read("harness/node_modules/@truefoundry/trueforge/dist/_frontend/index.html");
    const inline = scriptElements(html).filter(({ openTag }) => !/\ssrc=/i.test(openTag));
    expect(pagePolicy(html).match(/'sha256-/g)?.length ?? 0).toBe(inline.length);
  });

  test("hashes inline scripts regardless of tag casing", () => {
    expect(pagePolicy("<SCRIPT>window.x = 1;</SCRIPT>")).toBe(pagePolicy("<script>window.x = 1;</script>"));
  });

  test("is the chat app's policy, but for the script rule and framing", async () => {
    const app =
      /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(await read("app/index.html"))?.[1] ?? "";
    const rest = (policy: string) => policy.split("; ").filter((rule) => !/^(script-src|frame-ancestors) /.test(rule));
    expect(rest(pagePolicy(""))).toEqual(rest(app));
  });
});

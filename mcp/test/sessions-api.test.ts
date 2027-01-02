// The real SessionsApi over the SDK, against a stub HTTP server that fails every
// request. A write must reach TrueForge exactly once, because a retried create
// could start a second paid Turn (#21 section 8); a read may be retried.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { HOST } from "@forge-lab/lib/ports";
import { type SessionsApi, sdkSessionsApi } from "../src/sessions/api";
import { SPEC } from "./sessions-fake";

let status = 500;
let requests: string[] = [];
// Port 0 asks the system for any free port.
const server = Bun.serve({
  hostname: HOST,
  port: 0,
  fetch: (req) => {
    requests.push(`${req.method} ${new URL(req.url).pathname}`);
    // `retry-after: 0` keeps the read's retries from waiting.
    return Response.json({ error: { message: "stub" } }, { status, headers: { "retry-after": "0" } });
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  requests = [];
});

const api = sdkSessionsApi(server.url.origin);
const WRITES: Record<string, (api: SessionsApi) => Promise<unknown>> = {
  createSession: (a) => a.createSession({ spec: SPEC, metadata: {} }),
  updateSession: (a) => a.updateSession("s1", { metadata: { experiment: "x" } }),
  createTurn: (a) => a.createTurn("s1", { input: [{ type: "user.message", content: "hi" }], previousTurnId: "none" }),
  cancel: (a) => a.cancel("s1"),
};

// 408, 429 and 5xx are the statuses the SDK retries by default.
for (const [name, write] of Object.entries(WRITES))
  test(`${name} is sent once, whatever TrueForge answers`, async () => {
    for (status of [408, 429, 500, 503]) {
      requests = [];
      await expect(write(api)).rejects.toThrow();
      expect(requests, `status ${status}`).toHaveLength(1);
    }
  });

test("a read is retried", async () => {
  status = 503;
  await expect(api.getSession("s1")).rejects.toThrow();
  expect(requests.length).toBeGreaterThan(1);
});

test("an id can't climb to another API route", async () => {
  status = 404;
  await expect(api.getSession("../agents/a1")).rejects.toThrow();
  expect(requests[0]).toBe("GET /api/v1/sessions/..%2Fagents%2Fa1");
});

// `mcpServers.list()` reads the slim list, not the one under /settings, which
// includes each server's auth settings. It has no pages, so one request is all of it.
test("the registered MCP servers come back as names and addresses only", async () => {
  const url = "http://127.0.0.1:8791/mcp/sessions";
  const asked: string[] = [];
  const stub = Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: (req) => {
      const { pathname, search } = new URL(req.url);
      asked.push(`${req.method} ${pathname}${search}`);
      return Response.json({ data: [{ name: "history", url, auth_status: { status: "authenticated" } }] });
    },
  });
  try {
    expect(await sdkSessionsApi(stub.url.origin).listMcpServers()).toEqual([{ name: "history", url }]);
    expect(asked).toEqual(["GET /api/v1/mcp-servers"]);
  } finally {
    await stub.stop(true);
  }
});

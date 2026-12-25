import { afterAll, beforeAll, expect, test } from "bun:test";
import { startProbeMcp } from "./probe-mcp";

let calls = 0;
let probe: ReturnType<typeof startProbeMcp>;

beforeAll(() => {
  probe = startProbeMcp(0, [
    {
      name: "echo",
      description: "records a call",
      annotations: { readOnlyHint: true },
      run: async () => {
        calls += 1;
        return { ok: true };
      },
    },
  ]);
});

afterAll(() => probe?.stop());

const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(probe.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("a foreign Host or any browser Origin gets a 403 before logging or running tools", async () => {
  const port = new URL(probe.url).port;
  const blocked: Record<string, string>[] = [
    { host: `evil.example:${port}` },
    { origin: "https://evil.example" },
    { origin: `http://127.0.0.1:${port}` },
    { origin: "null" },
  ];
  for (const headers of blocked) {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo" } }, headers);
    expect(res.status).toBe(403);
  }
  expect(probe.log).toEqual([]);
  expect(calls).toBe(0);
});

test("a loopback script with no Origin passes and can call a tool", async () => {
  const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo" } });
  expect(res.status).toBe(200);
  expect(calls).toBe(1);
  expect(probe.log).toHaveLength(1);
});

// Running an Experiment against a fake TrueForge: what happens when a stream or
// a run ends early. `fetch`, `Bun.sleep` and the clock are replaced, so no server
// is needed and no time passes.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPin } from "@forge-lab/lib/snapshot";
import { runExperiment, runToEnd } from "./experiment";

let now = 0;
let calls: string[] = [];
// The stored Turn stops running at this time.
let doneAt = 0;

async function fake(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input)).pathname.replace("/api/v1", "");
  const method = init?.method ?? "GET";
  calls.push(`${method} ${path}`);
  if (path === "/healthz") return Response.json({ version: readPin().version });
  if (path === "/agents")
    return Response.json({ data: [{ id: "a", name: "cartographer", manifest: { model: { name: "m" } } }] });
  if (path === "/sessions") return Response.json({ data: { id: "s1" } });
  if (path.endsWith("/cancel")) return Response.json({});
  // The stream shows the Turn's start, then the server closes it early.
  if (method === "POST") return new Response('data: {"type":"turn.created","turn_id":"t1"}\n\n');
  if (path.endsWith("/events")) return Response.json({ data: [] });
  return Response.json({ data: { id: "t1", state: { status: now >= doneAt ? "done" : "running" } } });
}

const spies = [spyOn(globalThis, "fetch"), spyOn(Bun, "sleep"), spyOn(Date, "now"), spyOn(console, "warn")] as const;
const [fetchSpy, sleepSpy, nowSpy, warnSpy] = spies;
beforeEach(() => {
  [now, calls, doneAt] = [0, [], 0];
  // `Object.assign` adds the `preconnect` method Bun's `fetch` type asks for.
  fetchSpy.mockImplementation(Object.assign(fake, { preconnect: () => {} }));
  // A sleep moves the clock on instead of waiting.
  sleepSpy.mockImplementation(async (ms) => {
    now += Number(ms);
  });
  nowSpy.mockImplementation(() => now);
  warnSpy.mockImplementation(() => {});
});
afterEach(() => {
  for (const spy of spies) spy.mockReset();
});
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const plan = { approvals: new Map(), answers: new Map() };
const run = (timeoutMs: number) => runToEnd("s1", "hi", undefined, plan, { approvals: [], questions: [] }, timeoutMs);

describe("runToEnd, when the server closes the stream before the Turn ends", () => {
  test("waits for the Turn instead of returning it still running", async () => {
    doneAt = 60_000;
    expect((await run(600_000)).map((r) => r.state.status)).toEqual(["done"]);
  });

  test("throws when the Turn outlasts the time the run has", async () => {
    doneAt = Number.POSITIVE_INFINITY;
    await expect(run(60_000)).rejects.toThrow("still running");
  });
});

describe("runExperiment, when drive throws", () => {
  test("cancels the Sessions it opened, and reports the first error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-experiment-test-"));
    writeFileSync(join(dir, "x.expected.md"), "## Expectations\n\n- **E1** one\n\n## Approvals\n");
    const failing = runExperiment({
      name: "x",
      dir,
      async drive(ctx) {
        await ctx.openSession();
        throw new Error("the stream timed out");
      },
      checks: { E1: () => ({ verdict: "met", observed: null }) },
    });
    await expect(failing).rejects.toThrow("the stream timed out");
    expect(calls.at(-1)).toBe("POST /sessions/s1/cancel");
    rmSync(dir, { recursive: true });
  });
});

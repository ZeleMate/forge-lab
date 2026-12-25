// Running an Experiment against a fake TrueForge: what happens when a run ends
// early. `fetch` and `console.warn` are replaced, so no server is needed.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPin } from "@forge-lab/lib/snapshot";
import { runExperiment } from "./experiment";

let calls: string[] = [];

async function fake(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input)).pathname.replace("/api/v1", "");
  const method = init?.method ?? "GET";
  calls.push(`${method} ${path}`);
  if (path === "/healthz") return Response.json({ version: readPin().version });
  if (path === "/agents")
    return Response.json({ data: [{ id: "a", name: "cartographer", manifest: { model: { name: "m" } } }] });
  if (path === "/sessions") return Response.json({ data: { id: "s1" } });
  if (path.endsWith("/cancel")) return Response.json({});
  return Response.json({ data: {} });
}

const spies = [spyOn(globalThis, "fetch"), spyOn(console, "warn")] as const;
const [fetchSpy, warnSpy] = spies;
beforeEach(() => {
  calls = [];
  // `Object.assign` adds the `preconnect` method Bun's `fetch` type asks for.
  fetchSpy.mockImplementation(Object.assign(fake, { preconnect: () => {} }));
  warnSpy.mockImplementation(() => {});
});
afterEach(() => {
  for (const spy of spies) spy.mockReset();
});
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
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

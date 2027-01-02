// Running an Experiment and loading its model spec against an isolated fake
// TrueForge: Experiment transport, TurnRuntime, pin reader, clock and loggers
// are injected directly. Record writes always cross the real `@forge-lab/lib/record`
// seam (ADR 0005), whose chat-title lookup is backed by a scoped fetch stub.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SnapshotPin } from "@forge-lab/lib/snapshot";
import { createTrueForgeClient, type FetchFn, ORIGIN } from "@forge-lab/lib/trueforge";
import { type Context, type ExperimentRuntime, runExperiment } from "./experiment";
import { loadExperimentSpec, parseModel } from "./model";
import type { TurnRun, WireEvent } from "./turn-run";
import { verdict } from "./verdict";

const PIN: SnapshotPin = {
  version: "0.190.0",
  sha: "a".repeat(40),
  tagSha: null,
  repo: "truefoundry/trueforge",
  subjectDigest: null,
};

const CARTOGRAPHER_MANIFEST = {
  model: {
    type: "fixed",
    name: "openrouter/opus-5-5",
    params: { reasoning_effort: "high", temperature: 0.2 },
  },
  instructions: "Map TrueForge.",
};

const EXPECTED_MD = "## Expectations\n\n- **E1** one\n\n## Approvals\n";

const tempDirs: string[] = [];
const activeSpies: { mockRestore: () => void }[] = [];
afterEach(() => {
  for (const spy of activeSpies.splice(0)) spy.mockRestore();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Serves only `lib/record.ts`'s chat-title fetch (`GET /api/v1/sessions`) on
// `globalThis.fetch`, and rejects any other request so a leaked Experiment or
// Turn call fails loudly instead of reaching a live server (ADR 0005).
function stubRecordTitles(titles: string[] = ["Secret Chat Title"]) {
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.origin === ORIGIN && url.pathname === "/api/v1/sessions") {
          return Response.json({
            pagination: { limit: 25 },
            data: titles.map((title, i) => ({ id: `chat-${i + 1}`, title, metadata: {} })),
          });
        }
        throw new Error(`unexpected global fetch: ${method} ${url.href}`);
      },
      { preconnect: () => {} },
    ) as typeof fetch,
  );
  activeSpies.push(spy);
  return spy;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-lab-experiment-test-"));
  tempDirs.push(dir);
  return dir;
}

// Encodes WireEvents as an SSE response; a paused stream stays open until aborted.
function sseResponse(events: WireEvent[], open: boolean, signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
      if (!open) controller.close();
      signal?.addEventListener("abort", () => open && controller.error(signal.reason));
    },
  });
  return new Response(body);
}

type FakeOptions = {
  version?: string;
  agents?: { id: string; name: string; manifest: Record<string, unknown> }[];
  turnEvents?: WireEvent[];
  turnStatus?: string;
  // Optional override per Session ID for POST /sessions/{id}/cancel.
  cancelOutcome?: Record<string, "ok" | number | Error>;
  // Optional extra events emitted after POST /turns/{id}/events or user answer.
  onAnswer?: (sessionId: string, turnId: string, body: unknown) => WireEvent[];
  onPoll?: (
    sessionId: string,
    turnId: string,
    pollCount: number,
  ) => { status: string; events?: WireEvent[] } | undefined;
};

// Builds an isolated fake TrueForge, deterministic clock and loggers wired
// through ExperimentRuntime.
function makeHarness(options: FakeOptions = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  let sessionCount = 0;
  let turnCount = 0;
  let clock = Date.parse("2026-12-10T12:00:00.000Z");
  // Per-Turn state so multiple Turns or Sessions in one test stay independent.
  const turns = new Map<string, { status: string; events: WireEvent[]; polls: number }>();

  const defaultTurnEvents = (turnId: string): WireEvent[] => [
    { type: "turn.created", id: `${turnId}-e0`, turn_id: turnId },
    { type: "model.message", id: `${turnId}-e1`, content: "mapped" },
    { type: "turn.done", id: `${turnId}-e2`, state: { status: "done" } },
  ];

  const fakeFetch: FetchFn = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push(`${method} ${path}`);

    if (path === "/healthz") return Response.json({ version: options.version ?? PIN.version });
    if (path === "/agents") {
      const agents = options.agents ?? [{ id: "a1", name: "cartographer", manifest: CARTOGRAPHER_MANIFEST }];
      return Response.json({ data: agents });
    }
    if (method === "POST" && path === "/sessions") {
      sessionCount++;
      return Response.json({ data: { id: `s${sessionCount}` } });
    }

    const cancelMatch = /^\/sessions\/([^/]+)\/cancel$/.exec(path);
    if (method === "POST" && cancelMatch) {
      const sessionId = cancelMatch[1] ?? "";
      const outcome = options.cancelOutcome?.[sessionId] ?? "ok";
      if (outcome instanceof Error) throw outcome;
      if (typeof outcome === "number") return new Response("cancel failed", { status: outcome });
      return Response.json({});
    }

    const startTurnMatch = /^\/sessions\/([^/]+)\/turns$/.exec(path);
    if (method === "POST" && startTurnMatch) {
      turnCount++;
      const turnId = `t${turnCount}`;
      const status = options.turnStatus ?? "done";
      const events = options.turnEvents
        ? [{ type: "turn.created", id: `${turnId}-e0`, turn_id: turnId }, ...options.turnEvents]
        : defaultTurnEvents(turnId);
      turns.set(turnId, { status, events: [...events], polls: 0 });
      clock += 2_000;
      return sseResponse(events, status === "paused", init?.signal);
    }

    const postEventsMatch = /^\/sessions\/([^/]+)\/turns\/([^/]+)\/events$/.exec(path);
    if (method === "POST" && postEventsMatch) {
      const [, sessionId = "", turnId = ""] = postEventsMatch;
      const state = turns.get(turnId);
      if (state) {
        const added = options.onAnswer?.(sessionId, turnId, body) ?? [
          { type: "turn.done", id: `${turnId}-done`, state: { status: "done" } },
        ];
        state.events.push(...added);
        state.status = "done";
      }
      return Response.json({ data: {} }, { status: 201 });
    }

    const subscribeMatch = /^\/sessions\/([^/]+)\/turns\/([^/]+)\/subscribe$/.exec(path);
    if (method === "GET" && subscribeMatch) {
      const turnId = subscribeMatch[2] ?? "";
      const state = turns.get(turnId);
      const after = url.searchParams.get("after_event_id");
      const at = state ? state.events.findIndex((e) => e.id === after) : -1;
      const fresh = state ? state.events.slice(at + 1) : [];
      return sseResponse(fresh, false, init?.signal);
    }

    const getEventsMatch = /^\/sessions\/([^/]+)\/turns\/([^/]+)\/events$/.exec(path);
    if (method === "GET" && getEventsMatch) {
      const turnId = getEventsMatch[2] ?? "";
      return Response.json({ data: turns.get(turnId)?.events ?? [] });
    }

    const getTurnMatch = /^\/sessions\/([^/]+)\/turns\/([^/]+)$/.exec(path);
    if (method === "GET" && getTurnMatch) {
      const [, sessionId = "", turnId = ""] = getTurnMatch;
      const state = turns.get(turnId);
      if (state) {
        state.polls++;
        const update = options.onPoll?.(sessionId, turnId, state.polls);
        if (update) {
          state.status = update.status;
          if (update.events) state.events.push(...update.events);
        }
      }
      return Response.json({ data: { id: turnId, state: { status: state?.status ?? "done" } } });
    }

    return Response.json({ data: {} });
  };

  const client = createTrueForgeClient({ fetch: fakeFetch, now: () => clock, sleep: async () => {} });

  const makeRuntime = (argv: string[] = []): ExperimentRuntime => ({
    argv,
    client,
    turnRuntime: {
      fetch: fakeFetch,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      log: (line) => logs.push(line),
    },
    readPin: () => PIN,
    now: () => clock,
    log: (line) => logs.push(line),
    warn: (line) => warnings.push(line),
  });

  return {
    calls,
    logs,
    warnings,
    client,
    makeRuntime,
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

describe("parseModel", () => {
  test("defaults to glm-5-3-flash when --model is omitted", () => {
    expect(parseModel([])).toBe("glm-5-3-flash");
    expect(parseModel(["--check-record"])).toBe("glm-5-3-flash");
  });

  test("returns the explicit ExperimentModel when valid", () => {
    expect(parseModel(["--model", "opus-5-5"])).toBe("opus-5-5");
    expect(parseModel(["--rescore", "--model", "glm-5-3-flash"])).toBe("glm-5-3-flash");
  });

  test("throws an Error when --model is invalid or missing its value", () => {
    expect(() => parseModel(["--model", "not-a-model"])).toThrow("--model must be one of");
    expect(() => parseModel(["--model"])).toThrow("--model must be one of");
  });
});

describe("loadExperimentSpec", () => {
  test("throws on TrueForge version mismatch against the Source Snapshot pin", async () => {
    const harness = makeHarness({ version: "0.189.0" });
    await expect(loadExperimentSpec("glm-5-3-flash", { client: harness.client, readPin: () => PIN })).rejects.toThrow(
      "TrueForge is 0.189.0, the snapshot pins 0.190.0",
    );
  });

  test("throws when the cartographer Agent is not registered", async () => {
    const harness = makeHarness({ agents: [{ id: "other", name: "someone-else", manifest: CARTOGRAPHER_MANIFEST }] });
    await expect(loadExperimentSpec("glm-5-3-flash", { client: harness.client, readPin: () => PIN })).rejects.toThrow(
      "no cartographer Agent",
    );
  });

  test("keeps reasoning_effort on opus-5-5 (onModel)", async () => {
    const harness = makeHarness();
    const loaded = await loadExperimentSpec("opus-5-5", { client: harness.client, readPin: () => PIN });
    expect(loaded.version).toBe("0.190.0");
    expect(loaded.pin).toEqual(PIN);
    expect(loaded.spec.model).toEqual({
      type: "fixed",
      name: "openrouter/opus-5-5",
      params: { reasoning_effort: "high", temperature: 0.2 },
    });
  });

  test("drops reasoning_effort on glm-5-3-flash (onSmokeModel)", async () => {
    const harness = makeHarness();
    const loaded = await loadExperimentSpec("glm-5-3-flash", { client: harness.client, readPin: () => PIN });
    expect(loaded.spec.model).toEqual({
      type: "fixed",
      name: "openrouter/glm-5-3-flash",
      params: { temperature: 0.2 },
    });
  });
});

describe("runExperiment, ownSession guard", () => {
  const pausedRun: TurnRun[] = [
    { turnId: "t0", previousTurnId: undefined, state: { status: "paused" }, wallMs: 0, streamed: [], persisted: [] },
  ];

  // Each entry exercises one Session-driving method on `ctx` with a foreign Session ID.
  const foreignCalls: [string, (ctx: Context) => Promise<unknown>][] = [
    ["ctx.turn", (ctx) => ctx.turn("chat-session", "hi")],
    ["ctx.waitForUser", (ctx) => ctx.waitForUser("chat-session", pausedRun)],
    ["ctx.send", (ctx) => ctx.send("chat-session", [{ type: "user.message", content: "hi" }], "none")],
    ["ctx.answer", (ctx) => ctx.answer("chat-session", pausedRun, [])],
  ];

  for (const [label, invoke] of foreignCalls) {
    test(`${label} rejects a foreign Session ID without calling TrueForge, and cancels opened Sessions`, async () => {
      const dir = makeTempDir();
      writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
      const harness = makeHarness();

      const run = runExperiment(
        {
          name: "x",
          dir,
          async drive(ctx) {
            await ctx.openSession();
            await invoke(ctx);
            return null;
          },
          checks: { E1: () => verdict(true, null) },
        },
        harness.makeRuntime(),
      );

      await expect(run).rejects.toThrow("chat-session wasn't opened by this Experiment");
      expect(harness.calls.some((c) => c.includes("chat-session"))).toBe(false);
      expect(harness.calls.at(-1)).toBe("POST /sessions/s1/cancel");
      expect(existsSync(join(dir, "x-results/glm-5-3-flash/observed.json"))).toBe(false);
    });
  }
});

describe("runExperiment, happy paths", () => {
  test("drives Turns, scores verdicts, writes a redacted Record without `questions` when empty, and logs summary", async () => {
    stubRecordTitles(["Secret Chat Title"]);
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    const harness = makeHarness();

    await runExperiment(
      {
        name: "x",
        dir,
        async drive(ctx) {
          const sessionId = await ctx.openSession();
          const runs = await ctx.turn(sessionId, "hello");
          harness.advanceClock(3_000);
          return { turnIds: runs.map((r) => r.turnId), leaked: "saw Secret Chat Title" };
        },
        checks: { E1: (o) => verdict(o.turnIds.length === 1, o.turnIds) },
      },
      harness.makeRuntime(),
    );

    const recordPath = `${dir}/x-results/glm-5-3-flash/observed.json`;
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    expect(record).toEqual({
      experiment: "x",
      model: "openrouter/glm-5-3-flash",
      trueforge: PIN.version,
      snapshot: PIN.sha,
      startedAt: "2026-12-10T12:00:00.000Z",
      durationMs: 5_000,
      sessions: ["s1"],
      approvals: [],
      verdicts: { E1: { verdict: "met", observed: ["t1"] } },
      observed: { turnIds: ["t1"], leaked: "saw [title of chat chat-1 redacted]" },
    });
    expect(Object.keys(record)).not.toContain("questions");
    expect(harness.logs).toEqual(["E1   met", `x on glm-5-3-flash: 5 s. Saved to ${recordPath}`]);
  });

  test("includes `questions` in the written Record when a Turn pauses on ask_user_question", async () => {
    stubRecordTitles();
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    const questionEvents: WireEvent[] = [
      {
        type: "model.message",
        id: "m1",
        tool_calls: [
          {
            id: "q1",
            function: {
              name: "ask_user_question",
              arguments: JSON.stringify({ question: "Which Territory?", options: ["Snapshot", "Sessions"] }),
            },
          },
        ],
      },
      { type: "tool.response_required", id: "r1", thread_id: "main", tool_calls: [{ id: "q1" }] },
      { type: "turn.update", id: "p1", state: { status: "paused" } },
    ];
    const harness = makeHarness({ turnEvents: questionEvents, turnStatus: "paused" });

    await runExperiment(
      {
        name: "x",
        dir,
        async drive(ctx) {
          const sessionId = await ctx.openSession();
          const runs = await ctx.turn(sessionId, "ask me");
          return { status: runs.at(-1)?.state.status };
        },
        checks: { E1: (o) => verdict(o.status === "paused", o.status) },
      },
      harness.makeRuntime(["--model", "opus-5-5"]),
    );

    const record = JSON.parse(readFileSync(`${dir}/x-results/opus-5-5/observed.json`, "utf8")) as Record<
      string,
      unknown
    >;
    expect(record.model).toBe("openrouter/opus-5-5");
    expect(record.questions).toEqual([
      {
        pausedTurnId: "t1",
        toolCallId: "q1",
        tool: "ask_user_question",
        question: "Which Territory?",
        options: ["Snapshot", "Sessions"],
        reply: null,
      },
    ]);
  });

  test("threads turnRuntime through ctx.send, ctx.answer, and ctx.waitForUser", async () => {
    stubRecordTitles();
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    const pausedEvents: WireEvent[] = [
      {
        type: "model.message",
        id: "m1",
        tool_calls: [{ id: "c1", function: { name: "fork_turn", arguments: "{}" } }],
      },
      { type: "tool.approval_required", id: "r1", thread_id: "main", tool_calls: [{ id: "c1" }] },
      { type: "turn.update", id: "p1", state: { status: "paused" } },
    ];
    const harness = makeHarness({
      turnEvents: pausedEvents,
      turnStatus: "paused",
      onPoll: (_sessionId, turnId, pollCount) => {
        if (turnId === "t2" && pollCount === 2) {
          return {
            status: "done",
            events: [
              { type: "user.tool_approval", id: "u1", tool_call_id: "c1" },
              { type: "turn.done", id: "d2", state: { status: "done" } },
            ],
          };
        }
      },
    });

    await runExperiment(
      {
        name: "x",
        dir,
        async drive(ctx) {
          const sessionId = await ctx.openSession();
          const sent = await ctx.send(sessionId, [{ type: "user.message", content: "one" }], "none");
          const answered = await ctx.answer(sessionId, [sent], [{ type: "user.tool_approval", tool_call_id: "c1" }]);
          const paused = await ctx.send(sessionId, [{ type: "user.message", content: "two" }], sent.turnId);
          const waited = await ctx.waitForUser(sessionId, [paused]);
          return { answeredStatus: answered.run?.state.status, waitedStatus: waited?.state.status };
        },
        checks: { E1: (o) => verdict(o.answeredStatus === "done" && o.waitedStatus === "done", o) },
      },
      harness.makeRuntime(),
    );

    const record = JSON.parse(readFileSync(`${dir}/x-results/glm-5-3-flash/observed.json`, "utf8")) as {
      verdicts: Record<string, { verdict: string }>;
    };
    expect(record.verdicts.E1?.verdict).toBe("met");
    expect(harness.logs.some((line) => line.includes("answer the Approval"))).toBe(true);
  });
});

describe("runExperiment, when drive throws", () => {
  test("cancels all opened Sessions, warns on non-200 or network failure, and rethrows the first error", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    const harness = makeHarness({
      cancelOutcome: {
        s1: "ok",
        s2: 500,
        s3: new Error("socket closed"),
      },
    });

    const failing = runExperiment(
      {
        name: "x",
        dir,
        async drive(ctx) {
          await ctx.openSession();
          await ctx.openSession();
          await ctx.openSession();
          throw new Error("the stream timed out");
        },
        checks: { E1: () => verdict(true, null) },
      },
      harness.makeRuntime(),
    );

    await expect(failing).rejects.toThrow("the stream timed out");
    expect(harness.calls.slice(-3)).toEqual([
      "POST /sessions/s1/cancel",
      "POST /sessions/s2/cancel",
      "POST /sessions/s3/cancel",
    ]);
    expect(harness.warnings).toEqual([
      "couldn't cancel Session s2 (HTTP 500); check it in TrueForge's UI",
      "couldn't cancel Session s3 (Error: socket closed); check it in TrueForge's UI",
    ]);
    expect(existsSync(join(dir, "x-results/glm-5-3-flash/observed.json"))).toBe(false);
  });
});

describe("runExperiment, --check-record and --rescore", () => {
  function writeSavedRecord(dir: string, model: string, observed: { n: number }, savedVerdict: "met" | "not met") {
    const resultsDir = join(dir, `x-results/${model}`);
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(
      join(resultsDir, "observed.json"),
      JSON.stringify({
        experiment: "x",
        model: `openrouter/${model}`,
        trueforge: PIN.version,
        snapshot: PIN.sha,
        startedAt: "2026-12-01T00:00:00.000Z",
        durationMs: 1_000,
        sessions: ["s0"],
        verdicts: { E1: { verdict: savedVerdict, observed: observed.n } },
        observed,
      }),
    );
  }

  test("--check-record succeeds without writing or calling TrueForge when verdicts match", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    writeSavedRecord(dir, "glm-5-3-flash", { n: 2 }, "met");
    const before = readFileSync(`${dir}/x-results/glm-5-3-flash/observed.json`, "utf8");
    const harness = makeHarness();

    await runExperiment(
      {
        name: "x",
        dir,
        async drive() {
          throw new Error("drive should not run under --check-record");
        },
        checks: { E1: (o: { n: number }) => verdict(o.n > 1, o.n) },
      },
      harness.makeRuntime(["--check-record"]),
    );

    expect(harness.calls).toEqual([]);
    expect(readFileSync(`${dir}/x-results/glm-5-3-flash/observed.json`, "utf8")).toBe(before);
    expect(harness.logs).toEqual(["x on glm-5-3-flash: the checks agree with the Record"]);
  });

  test("--check-record throws when a verdict drifts, without writing or calling TrueForge", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    writeSavedRecord(dir, "glm-5-3-flash", { n: 0 }, "met");
    const before = readFileSync(`${dir}/x-results/glm-5-3-flash/observed.json`, "utf8");
    const harness = makeHarness();

    const checking = runExperiment(
      {
        name: "x",
        dir,
        async drive() {
          throw new Error("drive should not run under --check-record");
        },
        checks: { E1: (o: { n: number }) => verdict(o.n > 1, o.n) },
      },
      harness.makeRuntime(["--check-record"]),
    );

    await expect(checking).rejects.toThrow("E1 is not met, the Record says met");
    expect(harness.calls).toEqual([]);
    expect(readFileSync(`${dir}/x-results/glm-5-3-flash/observed.json`, "utf8")).toBe(before);
  });

  test("--rescore re-applies checks and writes a redacted Record with rescoredAt without running Turns", async () => {
    stubRecordTitles();
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    writeSavedRecord(dir, "opus-5-5", { n: 2 }, "not met");
    const harness = makeHarness();

    await runExperiment(
      {
        name: "x",
        dir,
        async drive() {
          throw new Error("drive should not run under --rescore");
        },
        checks: { E1: (o: { n: number }) => verdict(o.n > 1, o.n) },
      },
      harness.makeRuntime(["--model", "opus-5-5", "--rescore"]),
    );

    expect(harness.calls).toEqual([]);
    const recordPath = `${dir}/x-results/opus-5-5/observed.json`;
    const rescored = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    expect(rescored.rescoredAt).toBe("2026-12-10T12:00:00.000Z");
    expect(rescored.verdicts).toEqual({ E1: { verdict: "met", observed: 2 } });
    expect(harness.logs).toEqual(["E1   met", `x on opus-5-5: rescored ${recordPath}`]);
  });

  test("derives Turn transport and origin from client when turnRuntime is omitted", async () => {
    stubRecordTitles();
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    const seenOrigins: string[] = [];
    const customOrigin = "http://127.0.0.1:9999";
    const harness = makeHarness();
    const recordingFetch: FetchFn = (input, init) => {
      seenOrigins.push(new URL(String(input)).origin);
      return harness.client.fetch(input, init);
    };
    const client = createTrueForgeClient({ origin: customOrigin, fetch: recordingFetch });

    await runExperiment(
      {
        name: "x",
        dir,
        async drive(ctx) {
          const id = await ctx.openSession();
          const runs = await ctx.turn(id, "ping");
          return { status: runs.at(-1)?.state.status };
        },
        checks: { E1: (o) => verdict(o.status === "done", o.status) },
      },
      {
        argv: [],
        client,
        readPin: () => PIN,
        log: () => {},
        warn: () => {},
      },
    );

    // Every Experiment REST and SSE Turn call used the injected client's origin, never port 8790.
    expect(seenOrigins.length).toBeGreaterThanOrEqual(5);
    expect(new Set(seenOrigins)).toEqual(new Set([customOrigin]));
  });

  test("rejects mismatched client.origin and turnRuntime.origin before opening a Session", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);
    const harness = makeHarness();

    const mismatched = runExperiment(
      {
        name: "x",
        dir,
        async drive() {
          throw new Error("drive should not run when origins conflict");
        },
        checks: { E1: () => verdict(true, "ok") },
      },
      {
        argv: [],
        client: createTrueForgeClient({ origin: "http://127.0.0.1:9999", fetch: harness.client.fetch }),
        turnRuntime: { origin: "http://127.0.0.1:8790", fetch: harness.client.fetch },
        readPin: () => PIN,
        log: () => {},
      },
    );

    await expect(mismatched).rejects.toThrow("turnRuntime.origin (http://127.0.0.1:8790) doesn't match client.origin");
    expect(harness.calls).toEqual([]);
  });

  test("rejects turnRuntime.origin that conflicts with the default client.origin", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "x.expected.md"), EXPECTED_MD);

    const mismatched = runExperiment(
      {
        name: "x",
        dir,
        async drive() {
          throw new Error("drive should not run when origins conflict");
        },
        checks: { E1: () => verdict(true, "ok") },
      },
      {
        argv: [],
        turnRuntime: { origin: "http://127.0.0.1:9999" },
        readPin: () => PIN,
        log: () => {},
      },
    );

    await expect(mismatched).rejects.toThrow(
      `turnRuntime.origin (http://127.0.0.1:9999) doesn't match client.origin (${ORIGIN})`,
    );
  });

  test("CLI entry prints a concise diagnostic and exits 1 on startup error", async () => {
    const proc = Bun.spawn(["bun", "experiments/turn-anatomy.ts", "--model", "bogus"], {
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr.trim()).toBe("experiment: --model must be one of glm-5-3-flash, opus-5-5, not bogus");
  });
});

test("approves an exact matching planned call and refuses when no plan is supplied", async () => {
  const dir = makeTempDir();
  stubRecordTitles();
  writeFileSync(join(dir, "x.expected.md"), `${EXPECTED_MD}\n- \`get_chat_turn\`: allow\n`);
  const call = {
    id: "c0",
    function: {
      name: "call_tool",
      arguments: JSON.stringify({ mcp_server: "sessions", tool_name: "get_chat_turn", input: { session_id: "s1" } }),
    },
  };
  const makePaused = () =>
    makeHarness({
      turnStatus: "paused",
      turnEvents: [
        { type: "model.message", id: "m1", tool_calls: [call] },
        { type: "tool.approval_required", id: "r1", thread_id: "main", tool_calls: [{ id: "c0" }] },
        { type: "turn.update", id: "p", state: { status: "paused" } },
      ],
      onAnswer: () => [
        { type: "tool.response", id: "tr1", tool_call_id: "c0", content: "ok" },
        { type: "model.message", id: "m2", content: "done" },
        { type: "turn.done", id: "d1", state: { status: "done" } },
      ],
    });

  // Without an explicit PlannedCall, scripted allow fails closed.
  const noPlan = makePaused();
  await expect(
    runExperiment(
      {
        name: "x",
        dir,
        async drive(ctx) {
          const id = await ctx.openSession();
          return ctx.turn(id, "read");
        },
        checks: { E1: () => verdict(true, null) },
      },
      noPlan.makeRuntime(),
    ),
  ).rejects.toThrow("unexpected Approval");
  expect(noPlan.calls).not.toContain("POST /sessions/s1/turns/t1/events");

  // With the exact matching PlannedCall, the Approval is posted and the Turn completes.
  const matched = makePaused();
  await runExperiment(
    {
      name: "x",
      dir,
      async drive(ctx) {
        const id = await ctx.openSession();
        return ctx.turn(id, "read", undefined, {
          server: "sessions",
          tool: "get_chat_turn",
          input: { session_id: id },
        });
      },
      checks: { E1: () => verdict(true, null) },
    },
    matched.makeRuntime(),
  );
  expect(matched.calls).toContain("POST /sessions/s1/turns/t1/events");
});

test.each(["foreign", "extra", "server", "arguments"])(
  "no Approval or Record for a substituted %s call",
  async (variant) => {
    const dir = makeTempDir();
    stubRecordTitles();
    writeFileSync(join(dir, "x.expected.md"), `${EXPECTED_MD}\n- \`get_chat_turn\`: allow\n`);
    const calls = (variant === "extra" ? ["s1", "foreign"] : [variant === "foreign" ? "foreign" : "s1"]).map(
      (session_id, i) => ({
        id: `c${i}`,
        function: {
          name: "call_tool",
          arguments: JSON.stringify({
            mcp_server: variant === "server" ? "other" : "sessions",
            tool_name: "get_chat_turn",
            input: { session_id, ...(variant === "arguments" ? { extra: true } : {}) },
          }),
        },
      }),
    );
    const harness = makeHarness({
      turnStatus: "paused",
      turnEvents: [
        { type: "model.message", id: "m1", tool_calls: calls },
        { type: "tool.approval_required", id: "r1", thread_id: "main", tool_calls: calls.map(({ id }) => ({ id })) },
        { type: "turn.update", id: "p", state: { status: "paused" } },
      ],
      onAnswer: () => [{ type: "tool.response", id: "private", content: "foreign-chat-data" }],
    });
    await expect(
      runExperiment(
        {
          name: "x",
          dir,
          async drive(ctx) {
            const id = await ctx.openSession();
            return ctx.turn(id, "read", undefined, {
              server: "sessions",
              tool: "get_chat_turn",
              input: { session_id: id },
            });
          },
          checks: { E1: () => verdict(true, null) },
        },
        harness.makeRuntime(),
      ),
    ).rejects.toThrow("unexpected Approval");
    expect(harness.calls).not.toContain("POST /sessions/s1/turns/t1/events");
    expect(existsSync(join(dir, "x-results/glm-5-3-flash/observed.json"))).toBe(false);
  },
);

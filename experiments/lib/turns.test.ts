// Driving a Turn against a fake TrueForge that keeps one Turn's state: what
// happens when it pauses, is answered and resumes, and when a stream ends early.
// `fetch`, `Bun.sleep` and the clock are replaced, so no server is needed and no time passes.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Decision } from "./expected";
import { type PauseLog, type TurnRun, type WireEvent, wholeTurn } from "./turn-run";
import { runToEnd, waitForUser } from "./turns";

const NEVER = Number.POSITIVE_INFINITY;
let now = 0;

// The one Turn the fake server holds. Each test sets what differs from this.
let turn: {
  status: string;
  events: WireEvent[];
  endsAt: number; // when a running Turn is done
  resumeAfterMs: number; // how long after its answers the stored Turn still reads `paused`
  resumedAt: number;
  pauses: number; // how often it pauses before it ends
  createStatus: number; // what POST /turns returns
  emitCreated: boolean; // whether POST /turns streams turn.created
  answerStatus: number; // what posting answers returns
  subscribeStatus: number;
};
let requests: { method: string; path: string; query: URLSearchParams; body: unknown }[] = [];

const message = (n: number): WireEvent => ({
  type: "model.message",
  id: `m${n}`,
  thread_id: "main",
  tool_calls: [{ id: `c${n}`, function: { name: "fork_turn", arguments: "{}" } }],
});
const pause = (n: number): WireEvent[] => [
  message(n),
  { type: "tool.approval_required", id: `r${n}`, thread_id: "main", tool_calls: [{ id: `c${n}` }] },
  { type: "turn.update", id: `p${n}`, state: { status: "paused" } },
];

// Moves the stored Turn on to what it would be at `now`.
function advance() {
  if (turn.status === "running" && now >= turn.endsAt) turn.status = "done";
  if (turn.status !== "paused" || now < turn.resumedAt) return;
  turn.resumedAt = NEVER;
  turn.pauses--;
  const n = turn.events.filter((e) => e.type === "tool.approval_required").length;
  turn.events.push({ type: "turn.update", id: `u${n}`, state: { status: "running" } });
  turn.events.push({ type: "tool.response", id: `x${n}`, thread_id: "main", tool_call_id: `c${n}`, content: "ok" });
  if (turn.pauses > 0) turn.events.push(...pause(n + 1));
  else {
    turn.events.push({ type: "turn.done", id: "done", state: { status: "done" } });
    turn.status = "done";
  }
}

const answer = (events: WireEvent[]) => {
  turn.events.push(...events.map((e, i) => ({ ...e, id: `a${turn.events.length + i}` })));
  turn.resumedAt = now + turn.resumeAfterMs;
};

// An SSE body. A paused Turn's stream stays open until the client aborts it.
function stream(events: WireEvent[], open: boolean, signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
      if (!open) c.close();
      signal?.addEventListener("abort", () => open && c.error(signal.reason));
    },
  });
  return new Response(body);
}

async function fake(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const path = url.pathname.replace("/api/v1/sessions/s1/turns", "");
  const method = init?.method ?? "GET";
  const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, path, query: url.searchParams, body });
  advance();
  if (method === "POST" && path === "") {
    if (turn.createStatus >= 400) return new Response("bad turn", { status: turn.createStatus });
    const created = { type: "turn.created", id: "e0", turn_id: "t1" };
    if (turn.emitCreated) turn.events.push(created);
    if (turn.pauses > 0) turn.events.push(...pause(1));
    if (turn.pauses > 0) turn.status = "paused";
    return stream(turn.events, turn.pauses > 0, init?.signal);
  }
  if (method === "POST" && path === "/t1/events") {
    if (turn.answerStatus >= 400) return new Response("refused", { status: turn.answerStatus });
    answer((body as { events: WireEvent[] }).events);
    return Response.json({ data: {} }, { status: turn.answerStatus });
  }
  if (path === "/t1/subscribe") {
    if (turn.subscribeStatus >= 400) return new Response("no stream", { status: turn.subscribeStatus });
    const at = turn.events.findIndex((e) => e.id === url.searchParams.get("after_event_id"));
    const fresh = turn.events.slice(at + 1);
    return stream(fresh, turn.status === "paused" && fresh.at(-1)?.type === "turn.update", init?.signal);
  }
  if (path === "/t1/events") return Response.json({ data: turn.events });
  return Response.json({ data: { id: "t1", state: { status: turn.status } } });
}

const spies = [spyOn(globalThis, "fetch"), spyOn(Bun, "sleep"), spyOn(Date, "now"), spyOn(console, "log")] as const;
const [fetchSpy, sleepSpy, nowSpy, logSpy] = spies;
beforeEach(() => {
  now = 0;
  requests = [];
  turn = {
    status: "running",
    events: [],
    endsAt: 0,
    resumeAfterMs: 0,
    resumedAt: NEVER,
    pauses: 0,
    createStatus: 200,
    emitCreated: true,
    answerStatus: 201,
    subscribeStatus: 200,
  };
  // `Object.assign` adds the `preconnect` method Bun's `fetch` type asks for.
  fetchSpy.mockImplementation(Object.assign(fake, { preconnect: () => {} }));
  // A sleep moves the clock on instead of waiting.
  sleepSpy.mockImplementation(async (ms) => {
    now += Number(ms);
  });
  nowSpy.mockImplementation(() => now);
  logSpy.mockImplementation(() => {});
});
afterEach(() => {
  for (const spy of spies) spy.mockReset();
});
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const decide = (decision: Decision) => ({ approvals: new Map([["fork_turn", decision]]), answers: new Map() });
const run = (timeoutMs = 600_000, decision: Decision = "allow", log: PauseLog = { approvals: [], questions: [] }) =>
  runToEnd("s1", "hi", undefined, decide(decision), log, timeoutMs);
const ids = (r: TurnRun | undefined) => r?.persisted.map((e) => e.id);

describe("runToEnd, when the server closes the stream before the Turn ends", () => {
  test("waits for the Turn instead of returning it still running", async () => {
    turn.endsAt = 60_000;
    expect((await run()).map((r) => r.state.status)).toEqual(["done"]);
  });

  test("throws when the Turn outlasts the time the run has", async () => {
    turn.endsAt = NEVER;
    await expect(run(60_000)).rejects.toThrow("still running");
  });

  test("throws with the HTTP status when POST /turns is refused", async () => {
    turn.createStatus = 422;
    await expect(run()).rejects.toThrow("POST turns -> HTTP 422: bad turn");
  });

  test("throws when the stream has no turn.created event", async () => {
    turn.emitCreated = false;
    await expect(run()).rejects.toThrow("turn.created has no turn_id");
  });
});

describe("runToEnd, when the Turn pauses", () => {
  test("answers on the same Turn, and splits it into segments that share no event", async () => {
    turn.pauses = 1;
    const log: PauseLog = { approvals: [], questions: [] };
    const runs = await run(600_000, "allow", log);

    expect(runs.map((r) => [r.turnId, r.state.status])).toEqual([
      ["t1", "paused"],
      ["t1", "done"],
    ]);
    expect(ids(runs[0])).toEqual(["e0", "m1", "r1", "p1"]);
    expect(ids(runs[1])).toEqual(["a4", "u1", "x1", "done"]);
    expect(ids(wholeTurn(runs))).toEqual(turn.events.map((e) => e.id));
    expect(log.approvals.map((a) => [a.tool, a.decision])).toEqual([["fork_turn", "allow"]]);
    // One answer, for the paused call; then the stream picks up after the last event seen.
    expect(requests.find((r) => r.path === "/t1/events" && r.method === "POST")?.body).toEqual({
      events: [{ type: "user.tool_approval", thread_id: "main", tool_call_id: "c1", approval: { status: "allow" } }],
    });
    expect(requests.find((r) => r.path === "/t1/subscribe")?.query.get("after_event_id")).toBe("p1");
    expect(runs[1]?.streamed.map((s) => s.event.type).at(-1)).toBe("turn.done");
  });

  test("a second pause on the same Turn is answered too", async () => {
    turn.pauses = 2;
    const runs = await run();
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "paused", "done"]);
    expect(new Set(runs.flatMap((r) => ids(r))).size).toBe(turn.events.length);
  });

  // TrueForge accepts the answers before it resumes the Turn, so the stored Turn
  // reads `paused` a while longer with nothing left to answer.
  test("waits out a Turn that's answered but not resumed yet, instead of answering again", async () => {
    turn.pauses = 1;
    turn.resumeAfterMs = 3_000;
    const runs = await run();
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "done"]);
    expect(requests.filter((r) => r.path === "/t1/events" && r.method === "POST")).toHaveLength(1);
  });

  test("reads what happened from the persisted events when the Turn has no live stream left", async () => {
    turn.pauses = 1;
    turn.subscribeStatus = 400;
    const [, resumed] = await run();
    expect(resumed?.streamed).toEqual([]);
    expect(ids(resumed)).toEqual(["a4", "u1", "x1", "done"]);
  });

  test("throws with the server's reason when the answers are refused", async () => {
    turn.pauses = 1;
    turn.answerStatus = 409;
    await expect(run()).rejects.toThrow("answering Turn t1 -> HTTP 409: refused");
  });

  test("stops a Turn that never stops pausing", async () => {
    turn.pauses = NEVER;
    await expect(run()).rejects.toThrow("more than 10 pauses");
  });

  test("throws with the full timeout when a resumed Turn stays running past it", async () => {
    turn.pauses = 1;
    turn.resumeAfterMs = 20_000;
    turn.endsAt = NEVER;
    // Stay settling for 20 s, then move to `running` and never finish.
    const origAdvance = turn;
    sleepSpy.mockImplementation(async (ms) => {
      now += Number(ms);
      if (now >= origAdvance.resumedAt && origAdvance.status === "paused") {
        origAdvance.resumedAt = NEVER;
        origAdvance.status = "running";
      }
    });
    await expect(run(30_000)).rejects.toThrow("still running after 30000 ms");
  });
});

describe("waitForUser", () => {
  test("returns the segment the person's answer started, once the Turn has moved on", async () => {
    turn.pauses = 1;
    turn.resumeAfterMs = 3_000;
    const paused = await run(600_000, "user");
    expect(paused.map((r) => r.state.status)).toEqual(["paused"]);
    // The person answers a minute later, while the script polls.
    sleepSpy.mockImplementation(async (ms) => {
      now += Number(ms);
      if (now >= 60_000 && turn.resumedAt === NEVER && turn.status === "paused")
        answer([{ type: "user.tool_approval", tool_call_id: "c1", approval: { status: "allow" } }]);
    });
    const answered = await waitForUser("s1", paused);
    expect(answered?.state.status).toBe("done");
    expect(ids(answered)).toEqual(["a4", "u1", "x1", "done"]);
    expect(answered?.streamed).toEqual([]);
  });

  test("gives up when nobody answers", async () => {
    turn.pauses = 1;
    const paused = await run(600_000, "user");
    expect(await waitForUser("s1", paused)).toBeUndefined();
    expect(now).toBeGreaterThan(15 * 60_000);
  });
});

// Driving a Turn against a fake TrueForge that keeps one Turn's state: what
// happens when it pauses (Approvals, questions, `user` handover, MCP auth), is
// answered and resumes, and when a stream ends early. All runtime hooks are
// passed through TurnRuntime, so no server is needed, no time passes and no
// globals are patched.
import { describe, expect, test } from "bun:test";
import type { PlannedCall } from "@forge-lab/lib/trueforge";
import type { Decision } from "./expected";
import { type PauseLog, type TurnRun, type WireEvent, wholeTurn } from "./turn-run";
import { runToEnd, type TurnRuntime, waitForUser } from "./turns";

const NEVER = Number.POSITIVE_INFINITY;

const call = (name: string, args: string, id = "c1", toolInfo?: unknown) => ({
  id,
  function: { name, arguments: args },
  ...(toolInfo !== undefined ? { tool_info: toolInfo } : {}),
});
const FORK_INFO = { type: "mcp", server_name: "sessions", name: "fork_turn" };
const FORK_ALLOW: PlannedCall = { server: "sessions", tool: "fork_turn", input: {} };
const pausedUpdate = (id = "e9"): WireEvent => ({ type: "turn.update", id, state: { status: "paused" } });

const message = (n: number): WireEvent => ({
  type: "model.message",
  id: `m${n}`,
  thread_id: "main",
  tool_calls: [call("fork_turn", "{}", `c${n}`, FORK_INFO)],
});
const pause = (n: number): WireEvent[] => [
  message(n),
  { type: "tool.approval_required", id: `r${n}`, thread_id: "main", tool_calls: [{ id: `c${n}` }] },
  pausedUpdate(`p${n}`),
];

type FakeTurn = {
  status: string;
  requiredActions?: unknown[];
  events: WireEvent[];
  initialEvents?: WireEvent[]; // custom events emitted on POST /turns
  initialStatus?: string;
  endsAt: number; // when a running Turn is done
  resumeAfterMs: number; // how long after its answers the stored Turn still reads `paused`
  resumedAt: number;
  pauses: number; // how often it pauses before it ends
  createStatus: number; // what POST /turns returns
  emitCreated: boolean; // whether POST /turns streams turn.created
  answerStatus: number; // what posting answers returns
  subscribeStatus: number;
  pageSize?: number; // when set, paginates GET /t1/events across pages
  onSleep?: (ms: number) => void;
};

type RecordedRequest = { method: string; path: string; query: URLSearchParams; body: unknown };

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

// One isolated fake TrueForge + clock + logger, wired through TurnRuntime.
function makeHarness(overrides: Partial<FakeTurn> = {}) {
  let now = 0;
  const requests: RecordedRequest[] = [];
  const logs: string[] = [];
  const turn: FakeTurn = {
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
    ...overrides,
  };

  function advance() {
    if (turn.status === "running" && now >= turn.endsAt) turn.status = "done";
    if (turn.status !== "paused" || now < turn.resumedAt) return;
    turn.resumedAt = NEVER;
    turn.pauses = Math.max(0, turn.pauses - 1);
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

  async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1/sessions/s1/turns", "");
    const method = init?.method ?? "GET";
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path, query: url.searchParams, body });
    advance();
    if (method === "POST" && path === "") {
      if (turn.createStatus >= 400) return new Response("bad turn", { status: turn.createStatus });
      if (turn.emitCreated) turn.events.push({ type: "turn.created", id: "e0", turn_id: "t1" });
      if (turn.initialEvents) {
        turn.events.push(...turn.initialEvents);
        turn.status = turn.initialStatus ?? "paused";
      } else if (turn.pauses > 0) {
        turn.events.push(...pause(1));
        turn.status = "paused";
      }
      return stream(turn.events, turn.status === "paused", init?.signal);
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
    if (path === "/t1/events") {
      if (turn.pageSize) {
        const start = Number(url.searchParams.get("page_token") ?? "0");
        const slice = turn.events.slice(start, start + turn.pageSize);
        const next = start + turn.pageSize < turn.events.length ? String(start + turn.pageSize) : null;
        return Response.json({ data: slice, pagination: { next_page_token: next } });
      }
      return Response.json({ data: turn.events });
    }
    return Response.json({
      data: {
        id: "t1",
        state: {
          status: turn.status,
          ...(turn.requiredActions ? { required_actions: turn.requiredActions } : {}),
        },
      },
    });
  }

  const runtime: TurnRuntime = {
    fetch: fakeFetch,
    // A sleep moves the clock on instead of waiting.
    sleep: async (ms) => {
      now += ms;
      turn.onSleep?.(ms);
    },
    now: () => now,
    log: (m) => logs.push(m),
  };

  const run = (
    plan: { approvals: Map<string, Decision>; answers: Map<string, string> } = {
      approvals: new Map([["fork_turn", "allow"]]),
      answers: new Map(),
    },
    log: PauseLog = { approvals: [], questions: [] },
    timeoutMs = 600_000,
    allow: PlannedCall | readonly PlannedCall[] = Array.from(
      { length: turn.pauses === NEVER ? 11 : Math.max(turn.pauses, 1) },
      () => FORK_ALLOW,
    ),
  ) => runToEnd("s1", "hi", undefined, plan, log, timeoutMs, runtime, allow);

  return { turn, requests, logs, runtime, answer, run, now: () => now };
}

const decide = (decision: Decision) => ({
  approvals: new Map([["fork_turn", decision]]),
  answers: new Map<string, string>(),
});
const ids = (r: TurnRun | undefined) => r?.persisted.map((e) => e.id);
const postedEvents = (requests: RecordedRequest[]) =>
  requests
    .filter((r) => r.path === "/t1/events" && r.method === "POST")
    .map((r) => (r.body as { events: unknown[] }).events);

describe("runToEnd, when the server closes the stream before the Turn ends", () => {
  test("waits for the Turn instead of returning it still running", async () => {
    const harness = makeHarness({ endsAt: 60_000 });
    expect((await harness.run()).map((r) => r.state.status)).toEqual(["done"]);
  });

  test("throws when the Turn outlasts the time the run has", async () => {
    const harness = makeHarness({ endsAt: NEVER });
    await expect(harness.run(decide("allow"), { approvals: [], questions: [] }, 60_000)).rejects.toThrow(
      "still running",
    );
  });

  test("throws with the HTTP status when POST /turns is refused", async () => {
    const harness = makeHarness({ createStatus: 422 });
    await expect(harness.run()).rejects.toThrow("POST turns -> HTTP 422: bad turn");
  });

  test("throws when the stream has no turn.created event", async () => {
    const harness = makeHarness({ emitCreated: false });
    await expect(harness.run()).rejects.toThrow("turn.created has no turn_id");
  });

  test("follows paginated persisted events across pages", async () => {
    const harness = makeHarness({
      pageSize: 2,
      initialStatus: "done",
      initialEvents: [
        { type: "model.message", id: "e1", content: "hi" },
        { type: "turn.done", id: "e2", state: { status: "done" } },
      ],
    });
    const [first] = await harness.run();
    expect(ids(first)).toEqual(["e0", "e1", "e2"]);
  });
});

describe("runToEnd, when the Turn pauses", () => {
  test("answers on the same Turn, and splits it into segments that share no event", async () => {
    const harness = makeHarness({ pauses: 1 });
    const log: PauseLog = { approvals: [], questions: [] };
    const runs = await harness.run(decide("allow"), log);

    expect(runs.map((r) => [r.turnId, r.state.status])).toEqual([
      ["t1", "paused"],
      ["t1", "done"],
    ]);
    expect(ids(runs[0])).toEqual(["e0", "m1", "r1", "p1"]);
    expect(ids(runs[1])).toEqual(["a4", "u1", "x1", "done"]);
    expect(ids(wholeTurn(runs))).toEqual(harness.turn.events.map((e) => e.id));
    expect(log.approvals.map((a) => [a.tool, a.decision])).toEqual([["fork_turn", "allow"]]);
    // One answer, for the paused call; then the stream picks up after the last event seen.
    expect(postedEvents(harness.requests)).toEqual([
      [{ type: "user.tool_approval", thread_id: "main", tool_call_id: "c1", approval: { status: "allow" } }],
    ]);
    expect(harness.requests.find((r) => r.path === "/t1/subscribe")?.query.get("after_event_id")).toBe("p1");
    expect(runs[1]?.streamed.map((s) => s.event.type).at(-1)).toBe("turn.done");
  });

  test("a second pause on the same Turn is answered too", async () => {
    const harness = makeHarness({ pauses: 2 });
    const runs = await harness.run();
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "paused", "done"]);
    expect(new Set(runs.flatMap((r) => ids(r))).size).toBe(harness.turn.events.length);
  });

  // TrueForge accepts the answers before it resumes the Turn, so the stored Turn
  // reads `paused` a while longer with nothing left to answer.
  test("waits out a Turn that's answered but not resumed yet, instead of answering again", async () => {
    const harness = makeHarness({ pauses: 1, resumeAfterMs: 3_000 });
    const runs = await harness.run();
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "done"]);
    expect(postedEvents(harness.requests)).toHaveLength(1);
  });

  test("reads what happened from the persisted events when the Turn has no live stream left", async () => {
    const harness = makeHarness({ pauses: 1, subscribeStatus: 400 });
    const [, resumed] = await harness.run();
    expect(resumed?.streamed).toEqual([]);
    expect(ids(resumed)).toEqual(["a4", "u1", "x1", "done"]);
  });

  test("throws with the server's reason when the answers are refused", async () => {
    const harness = makeHarness({ pauses: 1, answerStatus: 409 });
    await expect(harness.run()).rejects.toThrow("answering Turn t1 -> HTTP 409: refused");
  });

  test("stops a Turn that never stops pausing", async () => {
    const harness = makeHarness({ pauses: NEVER });
    await expect(harness.run()).rejects.toThrow("more than 10 pauses");
  });

  test("throws with the full timeout when a resumed Turn stays running past it", async () => {
    const harness = makeHarness({ pauses: 1, resumeAfterMs: 20_000, endsAt: NEVER });
    // Stay settling for 20 s, then move to `running` and never finish.
    harness.turn.onSleep = () => {
      if (harness.now() >= harness.turn.resumedAt && harness.turn.status === "paused") {
        harness.turn.resumedAt = NEVER;
        harness.turn.status = "running";
      }
    };
    await expect(harness.run(decide("allow"), { approvals: [], questions: [] }, 30_000)).rejects.toThrow(
      "still running after 30000 ms",
    );
  });
});

describe("runToEnd, deciding each pause kind", () => {
  // Two calls in one model message: one direct, one deferred.
  const twoCalls: WireEvent[] = [
    {
      type: "model.message",
      id: "e1",
      tool_calls: [
        call("fork_turn", "{}", "a", FORK_INFO),
        call("call_tool", '{"mcp_server":"sessions","tool_name":"cancel_session"}', "b"),
      ],
    },
    { type: "tool.approval_required", id: "e2", thread_id: "main", tool_calls: [{ id: "a" }, { id: "b" }] },
    pausedUpdate(),
  ];
  const twoPlan = {
    approvals: new Map<string, Decision>([
      ["fork_turn", "allow"],
      ["cancel_session", "deny"],
    ]),
    answers: new Map<string, string>(),
  };

  // A question alongside a gated write, in one model message.
  const askedEvents: WireEvent[] = [
    {
      type: "model.message",
      id: "e1",
      tool_calls: [
        call("fork_turn", "{}", "a", FORK_INFO),
        call("ask_user_question", '{"question":"Which Session?","options":["The first","The second"]}', "q"),
      ],
    },
    { type: "tool.approval_required", id: "e2", thread_id: "main", tool_calls: [{ id: "a" }] },
    { type: "tool.response_required", id: "e3", thread_id: "main", tool_calls: [{ id: "q" }] },
    pausedUpdate(),
  ];

  test("answers each paused call from the decision list, deferred ones by their real name", async () => {
    const harness = makeHarness({ initialEvents: twoCalls });
    const log: PauseLog = { approvals: [], questions: [] };
    const runs = await harness.run(twoPlan, log);
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "done"]);
    expect(postedEvents(harness.requests)).toEqual([
      [
        { type: "user.tool_approval", thread_id: "main", tool_call_id: "a", approval: { status: "allow" } },
        { type: "user.tool_approval", thread_id: "main", tool_call_id: "b", approval: { status: "deny" } },
      ],
    ]);
    expect(log.approvals.map((a) => a.tool)).toEqual(["fork_turn", "cancel_session"]);
    expect(log.questions).toEqual([]);
  });

  test("a pause on a tool with no decision throws instead of guessing", async () => {
    const harness = makeHarness({ initialEvents: twoCalls });
    await expect(harness.run(decide("allow"))).rejects.toThrow(/cancel_session/);
    expect(postedEvents(harness.requests)).toEqual([]);
  });

  test("a Turn that isn't paused needs no answers, whatever its events asked", async () => {
    for (const status of ["done", "error"]) {
      const harness = makeHarness({ initialEvents: twoCalls, initialStatus: status });
      const runs = await harness.run(twoPlan);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.state.status).toBe(status);
      expect(postedEvents(harness.requests)).toEqual([]);
    }
  });

  test("a 0.184 Record's `done` with required_actions isn't a pause to answer", async () => {
    const harness = makeHarness({
      initialEvents: twoCalls,
      initialStatus: "done",
      requiredActions: [{ type: "tool.approval_required" }],
    });
    const runs = await harness.run(twoPlan);
    expect(runs).toHaveLength(1);
    expect(postedEvents(harness.requests)).toEqual([]);
  });

  test("a request answered already in the same Turn isn't answered again", async () => {
    const harness = makeHarness({
      initialEvents: [...twoCalls, { type: "user.tool_approval", id: "e10", tool_call_id: "a" }],
    });
    const runs = await harness.run(twoPlan);
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "done"]);
    expect(postedEvents(harness.requests)).toEqual([
      [{ type: "user.tool_approval", thread_id: "main", tool_call_id: "b", approval: { status: "deny" } }],
    ]);
  });

  test("a paused Turn with every request answered throws instead of posting no answers", async () => {
    const harness = makeHarness({
      initialEvents: [
        ...twoCalls,
        { type: "user.tool_approval", id: "e10", tool_call_id: "a" },
        { type: "user.tool_approval", id: "e11", tool_call_id: "b" },
      ],
    });
    await expect(harness.run(twoPlan)).rejects.toThrow(/nothing open/);
    expect(postedEvents(harness.requests)).toEqual([]);
  });

  test("a question with a scripted reply is answered with user.tool_response, in the same batch as the Approval", async () => {
    const harness = makeHarness({ initialEvents: askedEvents });
    const log: PauseLog = { approvals: [], questions: [] };
    const runs = await harness.run({ ...twoPlan, answers: new Map([["ask_user_question", "The first"]]) }, log);
    expect(runs.map((r) => r.state.status)).toEqual(["paused", "done"]);
    expect(postedEvents(harness.requests)).toEqual([
      [
        { type: "user.tool_approval", thread_id: "main", tool_call_id: "a", approval: { status: "allow" } },
        { type: "user.tool_response", thread_id: "main", tool_call_id: "q", content: "The first" },
      ],
    ]);
    expect(log.questions).toEqual([
      {
        pausedTurnId: "t1",
        toolCallId: "q",
        tool: "ask_user_question",
        question: "Which Session?",
        options: ["The first", "The second"],
        reply: "The first",
      },
    ]);
  });

  test("a question with no reply stops the run and records the question, answering nothing", async () => {
    const harness = makeHarness({ initialEvents: askedEvents });
    const log: PauseLog = { approvals: [], questions: [] };
    const runs = await harness.run(twoPlan, log);
    expect(runs.map((r) => r.state.status)).toEqual(["paused"]);
    expect(postedEvents(harness.requests)).toEqual([]);
    expect(log).toEqual({
      questions: [
        {
          pausedTurnId: "t1",
          toolCallId: "q",
          tool: "ask_user_question",
          question: "Which Session?",
          options: ["The first", "The second"],
          reply: null,
        },
      ],
      // The write asked for alongside the question waited at its gate and never ran.
      approvals: [{ pausedTurnId: "t1", toolCallId: "a", tool: "fork_turn", decision: "pending" }],
    });
  });

  test("an unplanned Approval still throws when a question would stop the run", async () => {
    const harness = makeHarness({ initialEvents: askedEvents });
    await expect(harness.run({ approvals: new Map(), answers: new Map() })).rejects.toThrow(/fork_turn/);
    expect(postedEvents(harness.requests)).toEqual([]);
  });

  test("a `user` decision stops the run and sends nothing, even for calls the list could answer", async () => {
    const harness = makeHarness({ initialEvents: twoCalls });
    const log: PauseLog = { approvals: [], questions: [] };
    const handOver = {
      approvals: new Map<string, Decision>([
        ["fork_turn", "user"],
        ["cancel_session", "deny"],
      ]),
      answers: new Map<string, string>(),
    };
    const runs = await harness.run(handOver, log);
    expect(runs.map((r) => r.state.status)).toEqual(["paused"]);
    expect(postedEvents(harness.requests)).toEqual([]);
    // One batch must answer every call, so the denial waits for the person too.
    expect(log).toEqual({
      questions: [],
      approvals: [
        { pausedTurnId: "t1", toolCallId: "a", tool: "fork_turn", decision: "user" },
        { pausedTurnId: "t1", toolCallId: "b", tool: "cancel_session", decision: "pending" },
      ],
    });
  });

  test("a `user` stop records a scripted reply as unsent", async () => {
    const harness = makeHarness({ initialEvents: askedEvents });
    const log: PauseLog = { approvals: [], questions: [] };
    const runs = await harness.run(
      {
        approvals: new Map<string, Decision>([["fork_turn", "user"]]),
        answers: new Map([["ask_user_question", "The first"]]),
      },
      log,
    );
    expect(runs.map((r) => r.state.status)).toEqual(["paused"]);
    expect(postedEvents(harness.requests)).toEqual([]);
    expect(log.questions.map((q) => q.reply)).toEqual([null]);
  });

  test("a pause Experiments can't answer, such as MCP auth, throws", async () => {
    const harness = makeHarness({
      initialEvents: [{ type: "mcp.auth_required", id: "e5", thread_id: null }, pausedUpdate()],
    });
    await expect(harness.run(twoPlan)).rejects.toThrow(/mcp_auth/);
    expect(postedEvents(harness.requests)).toEqual([]);
  });
});

describe("waitForUser", () => {
  test("returns the segment the person's answer started, once the Turn has moved on", async () => {
    const harness = makeHarness({ pauses: 1, resumeAfterMs: 3_000 });
    const paused = await harness.run(decide("user"));
    expect(paused.map((r) => r.state.status)).toEqual(["paused"]);
    // The person answers a minute later, while the script polls.
    harness.turn.onSleep = () => {
      if (harness.now() >= 60_000 && harness.turn.resumedAt === NEVER && harness.turn.status === "paused")
        harness.answer([{ type: "user.tool_approval", tool_call_id: "c1", approval: { status: "allow" } }]);
    };
    const answered = await waitForUser("s1", paused, harness.runtime);
    expect(answered?.state.status).toBe("done");
    expect(ids(answered)).toEqual(["a4", "u1", "x1", "done"]);
    expect(answered?.streamed).toEqual([]);
    expect(harness.logs.some((m) => m.includes("answer the Approval"))).toBe(true);
  });

  test("gives up when nobody answers", async () => {
    const harness = makeHarness({ pauses: 1 });
    const paused = await harness.run(decide("user"));
    expect(await waitForUser("s1", paused, harness.runtime)).toBeUndefined();
    expect(harness.now()).toBeGreaterThan(15 * 60_000);
  });
});

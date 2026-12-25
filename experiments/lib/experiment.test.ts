import { describe, expect, test } from "bun:test";
import type { Decision } from "./expected";
import { answerPause } from "./pause";
import { type TurnRun, wholeTurn } from "./turn-run";
import { checkRecord, matchChecks, na, notCheckedOn, rescoreRecord, verdict } from "./verdict";

const call = (name: string, args: string, id = "c1") => ({ id, function: { name, arguments: args } });

// Since TrueForge 0.185 a waiting Turn is `paused`, and what it waits on is in
// its events: each `*_required` event opens requests, and the answers close them.
const pausedUpdate = { type: "turn.update", id: "e9", state: { status: "paused" } };

describe("answerPause", () => {
  // A Turn paused on two calls in one model message: one direct, one deferred.
  const paused = {
    turnId: "t1",
    state: { status: "paused" },
    persisted: [
      { type: "turn.created", id: "e0" },
      {
        type: "model.message",
        id: "e1",
        tool_calls: [
          call("fork_turn", "{}", "a"),
          call("call_tool", '{"mcp_server":"sessions","tool_name":"cancel_session"}', "b"),
        ],
      },
      { type: "tool.approval_required", id: "e2", thread_id: "main", tool_calls: [{ id: "a" }, { id: "b" }] },
      pausedUpdate,
    ],
  };
  const approvals = new Map<string, Decision>([
    ["fork_turn", "allow"],
    ["cancel_session", "deny"],
  ]);
  const plan = { approvals, answers: new Map<string, string>() };

  test("answers each paused call from the decision list, deferred ones by their real name", () => {
    const outcome = answerPause(paused, plan);
    if (outcome.kind !== "answered") throw new Error(`expected answered, got ${outcome.kind}`);
    expect(outcome.events).toEqual([
      { type: "user.tool_approval", thread_id: "main", tool_call_id: "a", approval: { status: "allow" } },
      { type: "user.tool_approval", thread_id: "main", tool_call_id: "b", approval: { status: "deny" } },
    ]);
    expect(outcome.approvals.map((a) => a.tool)).toEqual(["fork_turn", "cancel_session"]);
    expect(outcome.questions).toEqual([]);
  });

  test("a pause on a tool with no decision throws instead of guessing", () => {
    expect(() => answerPause(paused, { ...plan, approvals: new Map([["fork_turn", "allow"]]) })).toThrow(
      /cancel_session/,
    );
  });

  test("a Turn that isn't paused needs no answers, whatever its events asked", () => {
    expect(answerPause({ ...paused, state: { status: "done" } }, plan)).toEqual({ kind: "none" });
    expect(answerPause({ ...paused, state: { status: "error" } }, plan)).toEqual({ kind: "none" });
  });

  test("a 0.184 Record's `done` with required_actions isn't a pause to answer", () => {
    const legacy = { ...paused, state: { status: "done", required_actions: [{ type: "tool.approval_required" }] } };
    expect(answerPause(legacy, plan)).toEqual({ kind: "none" });
  });

  test("a request answered already in the same Turn isn't answered again", () => {
    const half = {
      ...paused,
      persisted: [...paused.persisted, { type: "user.tool_approval", id: "e10", tool_call_id: "a" }],
    };
    const outcome = answerPause(half, plan);
    if (outcome.kind !== "answered") throw new Error(`expected answered, got ${outcome.kind}`);
    expect(outcome.events.map((e) => e.tool_call_id)).toEqual(["b"]);
  });

  test("a paused Turn with every request answered throws instead of posting no answers", () => {
    const answered = {
      ...paused,
      persisted: [
        ...paused.persisted,
        { type: "user.tool_approval", id: "e10", tool_call_id: "a" },
        { type: "user.tool_approval", id: "e11", tool_call_id: "b" },
      ],
    };
    expect(() => answerPause(answered, plan)).toThrow(/nothing open/);
  });

  // A Turn that asked the user a question alongside a gated write, in one model message.
  const asked = {
    turnId: "t2",
    state: { status: "paused" },
    persisted: [
      {
        type: "model.message",
        id: "e1",
        tool_calls: [
          call("fork_turn", "{}", "a"),
          call("ask_user_question", '{"question":"Which Session?","options":["The first","The second"]}', "q"),
        ],
      },
      { type: "tool.approval_required", id: "e2", thread_id: "main", tool_calls: [{ id: "a" }] },
      { type: "tool.response_required", id: "e3", thread_id: "main", tool_calls: [{ id: "q" }] },
      pausedUpdate,
    ],
  };

  test("a question with a scripted reply is answered with user.tool_response, in the same batch as the Approval", () => {
    const outcome = answerPause(asked, { ...plan, answers: new Map([["ask_user_question", "The first"]]) });
    if (outcome.kind !== "answered") throw new Error(`expected answered, got ${outcome.kind}`);
    expect(outcome.events).toEqual([
      { type: "user.tool_approval", thread_id: "main", tool_call_id: "a", approval: { status: "allow" } },
      { type: "user.tool_response", thread_id: "main", tool_call_id: "q", content: "The first" },
    ]);
    expect(outcome.questions).toEqual([
      {
        pausedTurnId: "t2",
        toolCallId: "q",
        tool: "ask_user_question",
        question: "Which Session?",
        options: ["The first", "The second"],
        reply: "The first",
      },
    ]);
  });

  test("a question with no reply stops the run and records the question, answering nothing", () => {
    const outcome = answerPause(asked, plan);
    expect(outcome).toEqual({
      kind: "stopped",
      questions: [
        {
          pausedTurnId: "t2",
          toolCallId: "q",
          tool: "ask_user_question",
          question: "Which Session?",
          options: ["The first", "The second"],
          reply: null,
        },
      ],
      // The write asked for alongside the question waited at its gate and never ran.
      approvals: [{ pausedTurnId: "t2", toolCallId: "a", tool: "fork_turn", decision: "pending" }],
    });
  });

  test("an unplanned Approval still throws when a question would stop the run", () => {
    expect(() => answerPause(asked, { ...plan, approvals: new Map() })).toThrow(/fork_turn/);
  });

  test("a `user` decision stops the run and sends nothing, even for calls the list could answer", () => {
    const handOver = new Map<string, Decision>([
      ["fork_turn", "user"],
      ["cancel_session", "deny"],
    ]);
    expect(answerPause(paused, { ...plan, approvals: handOver })).toEqual({
      kind: "stopped",
      questions: [],
      // One batch must answer every call, so the denial waits for the person too.
      approvals: [
        { pausedTurnId: "t1", toolCallId: "a", tool: "fork_turn", decision: "user" },
        { pausedTurnId: "t1", toolCallId: "b", tool: "cancel_session", decision: "pending" },
      ],
    });
  });

  test("a `user` stop records a scripted reply as unsent", () => {
    const outcome = answerPause(asked, {
      approvals: new Map<string, Decision>([["fork_turn", "user"]]),
      answers: new Map([["ask_user_question", "The first"]]),
    });
    if (outcome.kind !== "stopped") throw new Error(`expected stopped, got ${outcome.kind}`);
    expect(outcome.questions.map((q) => q.reply)).toEqual([null]);
  });

  test("a pause Experiments can't answer, such as MCP auth, throws", () => {
    const auth = { ...paused, persisted: [{ type: "mcp.auth_required", id: "e5", thread_id: null }, pausedUpdate] };
    expect(() => answerPause(auth, plan)).toThrow(/mcp_auth/);
  });
});

describe("wholeTurn", () => {
  const segment = (turnId: string, ids: string[], status: string): TurnRun => ({
    turnId,
    previousTurnId: undefined,
    state: { status },
    wallMs: 0,
    streamed: [],
    persisted: ids.map((id) => ({ type: "x", id })),
  });

  test("joins the segments of the last Turn: its latest state and all their events", () => {
    const runs = [segment("t0", ["a"], "done"), segment("t1", ["b"], "paused"), segment("t1", ["c"], "done")];
    const whole = wholeTurn(runs);
    expect(whole.state.status).toBe("done");
    expect(whole.persisted.map((e) => e.id)).toEqual(["b", "c"]);
  });

  test("throws when given no runs", () => {
    expect(() => wholeTurn([])).toThrow("at least one TurnRun");
  });
});

describe("verdict helpers", () => {
  test("verdict, na and notCheckedOn build the expected shapes", () => {
    expect(verdict(true, 1)).toEqual({ verdict: "met", observed: 1 });
    expect(verdict(false, 0)).toEqual({ verdict: "not met", observed: 0 });
    expect(na("skipped")).toEqual({ verdict: "n/a", observed: "skipped" });
    expect(notCheckedOn("glm-5-3-flash")).toEqual({ verdict: "n/a", observed: "not checked on glm-5-3-flash" });
  });

  test("matchChecks throws on missing or extra checks", () => {
    const ok = { E1: () => verdict(true, null) };
    expect(() => matchChecks(["E1"], ok)).not.toThrow();
    expect(() => matchChecks(["E1", "E2"], ok)).toThrow(/missing E2/);
    expect(() => matchChecks([], ok)).toThrow(/extra E1/);
  });

  test("checkRecord passes when verdicts match and throws when any verdict changed", () => {
    const saved = {
      model: "openrouter/glm-5-3-flash",
      verdicts: { E1: { verdict: "met", observed: 2 } },
      observed: { n: 2 },
    };
    const checks = { E1: (o: { n: number }) => verdict(o.n > 1, o.n) };
    expect(() => checkRecord(saved, ["E1"], checks, "glm-5-3-flash")).not.toThrow();
    expect(() => checkRecord({ ...saved, observed: { n: 0 } }, ["E1"], checks, "glm-5-3-flash")).toThrow(
      /E1 is not met, the Record says met/,
    );
  });
});

describe("rescoreRecord", () => {
  const record = {
    experiment: "x",
    model: "openrouter/glm-5-3-flash",
    startedAt: "2026-12-03T00:00:00.000Z",
    verdicts: { E1: { verdict: "not met", observed: 1 } },
    observed: { n: 2 },
  };
  const checks = {
    E1: (o: { n: number }) => ({ verdict: o.n > 1 ? ("met" as const) : ("not met" as const), observed: o.n }),
  };

  test("recomputes the verdicts from the Record's own observation and keeps the rest", () => {
    const out = rescoreRecord(record, ["E1"], checks, "glm-5-3-flash", new Date("2026-12-04T00:00:00.000Z"));
    expect(out.verdicts).toEqual({ E1: { verdict: "met", observed: 2 } });
    expect(out).toMatchObject({ experiment: "x", startedAt: "2026-12-03T00:00:00.000Z", observed: { n: 2 } });
    expect(out.rescoredAt).toBe("2026-12-04T00:00:00.000Z");
  });

  test("keeps the Record's key order, with rescoredAt just before verdicts, and replaces an earlier one", () => {
    const once = rescoreRecord(record, ["E1"], checks, "glm-5-3-flash", new Date("2026-12-04T00:00:00.000Z"));
    const twice = rescoreRecord(once, ["E1"], checks, "glm-5-3-flash", new Date("2026-12-05T00:00:00.000Z"));
    expect(Object.keys(twice)).toEqual(["experiment", "model", "startedAt", "rescoredAt", "verdicts", "observed"]);
    expect(twice.rescoredAt).toBe("2026-12-05T00:00:00.000Z");
  });

  test("refuses a Record for another model or without an observation", () => {
    expect(() => rescoreRecord(record, ["E1"], checks, "opus-5-5", new Date())).toThrow("not opus-5-5");
    expect(() => rescoreRecord({ model: "m" }, ["E1"], checks, "opus-5-5", new Date())).toThrow("no model or observed");
  });
});

// The triage tools (#57) against a fake `decide()` with hand-written answers:
// ranking by `score` (never `confidence`), `unscored` with a reason when there's
// no backend, the budget is spent or a call fails, and check_events reading
// only Experiment Sessions with each event's type in the input.
import { beforeAll, describe, expect, test } from "bun:test";
import OpenAI from "openai";
import { type SessionEvent, TooManyTurnsError } from "../src/sessions/api";
import type { SourceSnapshot } from "../src/source/snapshot";
import { BilledCallError, type Decide, type Judged, type Question } from "../src/triage/decide";
import { createTriageJudge } from "../src/triage/judge";
import { CONCURRENCY, JUDGE_WINDOW_MS, MAX_EVENT_PAGES } from "../src/triage/tools";
import { call, connect, fakeClock, fixtureCopy, fixtureSnapshot, testDeps, tmpBudget } from "./helpers";
import { FakeSessionsApi } from "./sessions-fake";

let source: SourceSnapshot;
beforeAll(() => {
  source = fixtureSnapshot(fixtureCopy().root);
});

// Paths in the fixture tree; loop.ts is the one the fake judge likes best.
const LOOP = "packages/trueforge-core/src/core/loop.ts";
const EVENTS = "packages/trueforge-core/src/core/events.ts";
const SERVER = "packages/trueforge/src/server.ts";

type Calls = { input: string; questions: Question[] }[];

// A fake judge that records every call. `scores` maps a path to its score;
// `probability` answers every predicate. It costs $0.001 per call.
function fakeDecide(opts: { scores?: Record<string, number | null>; probability?: number; fail?: Error } = {}) {
  const calls: Calls = [];
  const judged = (answers: Judged["answers"]): Judged => ({ answers, costUsd: 0.001, ms: 1 });
  const decide: Decide = {
    backend: "decisions",
    estimateUsd: () => 0.001,
    async score(input, questions) {
      calls.push({ input, questions });
      if (opts.fail) throw opts.fail;
      // Each question names its candidate's path in its instructions.
      return judged(
        Object.fromEntries(
          questions.map((q) => {
            const path = Object.keys(opts.scores ?? {}).find((p) => q.instructions.includes(p));
            return [q.name, path ? (opts.scores?.[path] ?? null) : 0];
          }),
        ),
      );
    },
    async predicate(input, questions) {
      calls.push({ input, questions });
      if (opts.fail) throw opts.fail;
      return judged(Object.fromEntries(questions.map((q) => [q.name, opts.probability ?? 0.5])));
    },
  };
  return { decide, calls };
}

const makeJudge = (decide?: Decide, budget = tmpBudget()) => createTriageJudge({ decide, budget });

describe("rank_relevance", () => {
  test("ranks by score, best first, in one call, and shows its cost", async () => {
    const { decide, calls } = fakeDecide({ scores: { [LOOP]: 2.9, [EVENTS]: 0.4, [SERVER]: 1.6 } });
    const { client } = await connect(testDeps(source, {}, makeJudge(decide)), "triage");
    const r = await call(client, "rank_relevance", {
      question: "Where does the agent loop run?",
      paths: [EVENTS, SERVER, LOOP],
    });
    expect(r.data.status).toBe("judged");
    expect(r.data.ranked.map((x: { citation: { path: string } }) => x.citation.path)).toEqual([LOOP, SERVER, EVENTS]);
    expect(r.data.ranked[0]).toMatchObject({ score: 2.9, level: "answers", citation: { line: 1 } });
    expect(calls).toHaveLength(1);
    expect(r.data.cost_usd).toBe(0.001);
    expect(r.data.budget.spent_today_usd).toBeCloseTo(0.001);
  });

  test("candidate text is the path plus its outline, not the whole file", async () => {
    const { decide, calls } = fakeDecide();
    const { client } = await connect(testDeps(source, {}, makeJudge(decide)), "triage");
    await call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: [LOOP] });
    expect(calls[0]?.input).toContain(`### C01\n${LOOP}`);
    expect(calls[0]?.questions[0]?.instructions).toContain(LOOP);
  });

  test("paths outside the snapshot are listed as unscored, not sent", async () => {
    const { decide, calls } = fakeDecide({ scores: { [LOOP]: 2 } });
    const { client } = await connect(testDeps(source, {}, makeJudge(decide)), "triage");
    const r = await call(client, "rank_relevance", {
      question: "Where does the agent loop run?",
      paths: [LOOP, "../../etc/passwd"],
    });
    expect(r.data.unscored).toEqual([{ path: "../../etc/passwd", reason: "the path climbs out of the snapshot" }]);
    expect(calls[0]?.input).not.toContain("passwd");
  });

  test("refuses when no path is a snapshot file", async () => {
    const { decide } = fakeDecide();
    const { client } = await connect(testDeps(source, {}, makeJudge(decide)), "triage");
    const r = await call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: ["nope.ts"] });
    expect(r.isError).toBe(true);
  });

  test("is unscored with a reason when no backend is set", async () => {
    const { client } = await connect(testDeps(source), "triage");
    const r = await call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: [LOOP] });
    expect(r.data).toMatchObject({ status: "unscored", ranked: [], cost_usd: 0 });
    expect(r.data.reason).toMatch(/OPENAI_API_KEY/);
  });

  test("is unscored, without calling the judge, once the budget is spent", async () => {
    const { decide, calls } = fakeDecide();
    const budget = tmpBudget();
    budget.spend(0.5);
    const { client } = await connect(testDeps(source, {}, makeJudge(decide, budget)), "triage");
    const r = await call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: [LOOP] });
    expect(r.data.status).toBe("unscored");
    expect(r.data.reason).toMatch(/budget is spent/);
    expect(calls).toHaveLength(0);
  });

  test("is unscored with the error when the call fails, and spends nothing", async () => {
    const { decide } = fakeDecide({ fail: new OpenAI.APIError(500, undefined, "down", undefined) });
    const budget = tmpBudget();
    const { client } = await connect(testDeps(source, {}, makeJudge(decide, budget)), "triage");
    const r = await call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: [LOOP] });
    expect(r.data.reason).toMatch(/decisions call failed: HTTP 500/);
    expect(budget.status().spentUsd).toBe(0);
  });

  test("refuses a question long enough to carry a chat to the outside judge", async () => {
    const { decide, calls } = fakeDecide();
    const { client } = await connect(testDeps(source, {}, makeJudge(decide)), "triage");
    const ask = (length: number) => call(client, "rank_relevance", { question: "x".repeat(length), paths: [LOOP] });
    expect((await ask(301)).isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect((await ask(300)).isError).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("a billed call with no usable answer still counts toward the cap", async () => {
    const { decide } = fakeDecide();
    decide.score = () => Promise.reject(new BilledCallError("no content", 0.2));
    const budget = tmpBudget();
    const { client } = await connect(testDeps(source, {}, makeJudge(decide, budget)), "triage");
    const ask = () => call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: [LOOP] });
    expect((await ask()).data).toMatchObject({ status: "unscored", cost_usd: 0.2 });
    await ask();
    await ask();
    expect((await ask()).data.reason).toMatch(/budget is spent/);
    expect(budget.status().spentUsd).toBeCloseTo(0.6);
  });

  test("a cost that isn't a price is counted as the estimate", async () => {
    const { decide } = fakeDecide();
    decide.score = async () => ({ answers: {}, costUsd: Number.NaN, ms: 1 });
    const budget = tmpBudget();
    const { client } = await connect(testDeps(source, {}, makeJudge(decide, budget)), "triage");
    await call(client, "rank_relevance", { question: "Where does the agent loop run?", paths: [LOOP] });
    expect(budget.status().spentUsd).toBe(0.001);
  });
});

// The model message that made these tool calls, which comes before their responses.
function toolCalls(calls: { id: string; name: string; args?: string; resolved?: string }[]): SessionEvent {
  return {
    type: "model.message",
    id: `mm-${calls[0]?.id}`,
    createdAt: "x",
    threadId: "main",
    toolCalls: calls.map(({ id, name, args = "{}", resolved = name }) => ({
      id,
      type: "function",
      function: { name, arguments: args },
      toolInfo: { type: "mcp", name: resolved, serverId: "sessions", serverName: "sessions" },
    })),
  } as SessionEvent;
}

const response = (id: string, toolCallId: string, content: string) =>
  ({ type: "tool.response", id, toolCallId, content, createdAt: "x", threadId: "main" }) as SessionEvent;

describe("check_events", () => {
  async function withSessions(decide?: Decide) {
    const fake = new FakeSessionsApi();
    fake.addSession("exp", { metadata: { experiment: "x", depth: "0" }, inline: true });
    fake.addTurn("exp", "e1");
    fake.addMcpInitialize("e1", "conn");
    fake.addSession("chat");
    fake.addTurn("chat", "c1");
    const { client } = await connect(testDeps(source, { api: fake }, makeJudge(decide)), "triage");
    return { client, fake };
  }
  const predicates = [{ name: "calls_exec", instructions: "This event calls the tool exec." }];

  test("asks every predicate once per event, with the event's type in the input", async () => {
    const { decide, calls } = fakeDecide({ probability: 0.8 });
    const { client } = await withSessions(decide);
    const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates });
    expect(r.data.status).toBe("judged");
    expect(r.data.events.map((e: { type: string }) => e.type)).toEqual(["turn.created", "mcp.initialize"]);
    expect(r.data.events[0]).toMatchObject({
      citation: { session_id: "exp", turn_id: "e1", event_id: "e1-created" },
      answers: { calls_exec: 0.8 },
    });
    expect(calls.map((c) => c.input.split("\n")[1])).toEqual([
      "Event type: turn.created",
      "Event type: mcp.initialize",
    ]);
    expect(r.data.cost_usd).toBeCloseTo(0.002);
  });

  test("the type filter sees past the first page of 100 events", async () => {
    const { decide, calls } = fakeDecide();
    const fake = new FakeSessionsApi();
    fake.addSession("exp", { metadata: { experiment: "x", depth: "0" }, inline: true });
    fake.addTurn("exp", "e1");
    // 120 other events first, so the one that matches is on the second page.
    for (let i = 0; i < 120; i++)
      fake.addEvent("e1", {
        type: "thread.done",
        id: `done-${i}`,
        createdAt: "2026-11-07T00:00:00.000Z",
      } as SessionEvent);
    fake.addMcpInitialize("e1", "conn");
    const { client } = await connect(testDeps(source, { api: fake }, makeJudge(decide)), "triage");
    const r = await call(client, "check_events", {
      session_id: "exp",
      turn_id: "e1",
      predicates,
      types: ["mcp.initialize"],
    });
    expect(r.data.events.map((e: { type: string }) => e.type)).toEqual(["mcp.initialize"]);
    expect(calls).toHaveLength(1);
  });

  test("says when it stopped searching at 2,000 events, and doesn't claim the Turn has none", async () => {
    const { decide, calls } = fakeDecide();
    const fake = new FakeSessionsApi();
    fake.addSession("exp", { metadata: { experiment: "x", depth: "0" }, inline: true });
    fake.addTurn("exp", "e1");
    for (let i = 0; i < 2_100; i++)
      fake.addEvent("e1", { type: "thread.done", id: `done-${i}`, createdAt: "x" } as SessionEvent);
    fake.addMcpInitialize("e1", "conn"); // past the cap, so it's never seen
    const { client } = await connect(testDeps(source, { api: fake }, makeJudge(decide)), "triage");
    const r = await call(client, "check_events", {
      session_id: "exp",
      turn_id: "e1",
      predicates,
      types: ["mcp.initialize"],
    });
    expect(r.data).toMatchObject({ status: "unscored", events: [], events_cut: true });
    expect(r.data.reason).toMatch(/first 2000 events/);
    expect(calls).toHaveLength(0);
  });

  test("a Turn read to its end isn't marked cut", async () => {
    const { decide } = fakeDecide();
    const { client } = await withSessions(decide);
    const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates });
    expect(r.data.events_cut).toBeUndefined();
  });

  test("refuses the user's chat: its events never reach the judge", async () => {
    const { decide, calls } = fakeDecide();
    const { client } = await withSessions(decide);
    const r = await call(client, "check_events", { session_id: "chat", turn_id: "c1", predicates });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/is the user.s chat, and its events aren.t sent to the triage judge/);
    expect(calls).toHaveLength(0);
  });

  test("refuses a replay of the user's chat: its `origin` names the chat", async () => {
    const { decide, calls } = fakeDecide();
    const { client, fake } = await withSessions(decide);
    fake.addSession("replayed", { metadata: { experiment: "x", depth: "1", origin: "chat:c1" }, inline: true });
    const r = await call(client, "check_events", { session_id: "replayed", turn_id: "r1", predicates });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/replays the user's chat/);
    expect(calls).toHaveLength(0);
  });

  test("refuses an `origin` that names no readable Session", async () => {
    const { decide, calls } = fakeDecide();
    const { client, fake } = await withSessions(decide);
    fake.addSession("orphan", { metadata: { experiment: "x", depth: "1", origin: "gone:t1" }, inline: true });
    const r = await call(client, "check_events", { session_id: "orphan", turn_id: "o1", predicates });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("judges a fork of an Experiment Session, whose `origin` names that Experiment", async () => {
    const { decide, calls } = fakeDecide();
    const { client, fake } = await withSessions(decide);
    fake.addSession("forked", { metadata: { experiment: "x", depth: "1", origin: "exp:e1" }, inline: true });
    fake.addTurn("forked", "f1");
    fake.addMcpInitialize("f1", "conn2");
    const r = await call(client, "check_events", { session_id: "forked", turn_id: "f1", predicates });
    expect(r.isError).toBeFalsy();
    expect(calls.length).toBeGreaterThan(0);
  });

  test("filters by type before judging", async () => {
    const { decide, calls } = fakeDecide();
    const { client } = await withSessions(decide);
    await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates, types: ["mcp.initialize"] });
    expect(calls).toHaveLength(1);
  });

  test("is unscored with a reason when no backend is set", async () => {
    const { client } = await withSessions();
    const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates });
    expect(r.data.status).toBe("unscored");
    expect(r.data.events[0].answers).toEqual({ calls_exec: null });
  });

  test("refuses a predicate long enough to carry a chat to the outside judge", async () => {
    const { decide, calls } = fakeDecide();
    const { client } = await withSessions(decide);
    const long = [{ name: "leak", instructions: "x".repeat(301) }];
    const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates: long });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  // `exp` with 30 more events, and a judge that runs `onCall` before each answer.
  async function manyEvents(onCall: () => Promise<void>) {
    const { decide, calls } = fakeDecide();
    const judge = decide.predicate;
    decide.predicate = async (...args) => {
      await onCall();
      return judge(...args);
    };
    const fake = new FakeSessionsApi();
    fake.addSession("exp", { metadata: { experiment: "x", depth: "0" }, inline: true });
    fake.addTurn("exp", "e1");
    for (let i = 0; i < 30; i++)
      fake.addEvent("e1", { type: "thread.done", id: `done-${i}`, createdAt: "x" } as SessionEvent);
    return { decide, calls, fake };
  }

  test("a slow judge still returns the answers paid for before MCP gives up", async () => {
    const clock = fakeClock();
    const { decide, calls, fake } = await manyEvents(() => clock.sleep(10_000));
    const { client } = await connect(testDeps(source, { api: fake, clock }, makeJudge(decide)), "triage");
    const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates });
    expect(r.data.status).toBe("judged");
    expect(calls.length).toBeLessThan(20);
    const late = r.data.events.filter((e: { unscored?: string }) => e.unscored);
    expect(late).toHaveLength(20 - calls.length);
    expect(late[0].unscored).toMatch(/too slow/);
  });

  test("bounds concurrent judge calls and preserves event order", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("exp", { metadata: { experiment: "x", depth: "0" }, inline: true });
    fake.addTurn("exp", "e1");
    fake.addEvent("e1", toolCalls(Array.from({ length: 8 }, (_, i) => ({ id: `call-${i}`, name: "exec" }))));
    for (let i = 0; i < 8; i++)
      fake.addEvent("e1", {
        type: "tool.response",
        id: `resp-${i}`,
        toolCallId: `call-${i}`,
        content: `out-${i}`,
        createdAt: "x",
      } as SessionEvent);
    let running = 0;
    let peak = 0;
    const { decide } = fakeDecide();
    decide.predicate = async (input, questions) => {
      running += 1;
      peak = Math.max(peak, running);
      const match = /call-(\d+)/.exec(input);
      const index = match ? Number(match[1]) : 0;
      // Earlier events finish after later ones so out-of-order completion is exercised.
      await Bun.sleep((8 - index) * 3);
      running -= 1;
      return {
        answers: Object.fromEntries(questions.map((q) => [q.name, index / 10])),
        costUsd: 0.001,
        ms: 1,
      };
    };
    const { client } = await connect(testDeps(source, { api: fake }, makeJudge(decide)), "triage");
    const r = await call(client, "check_events", {
      session_id: "exp",
      turn_id: "e1",
      predicates,
      types: ["tool.response"],
    });
    expect(r.data.status).toBe("judged");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(CONCURRENCY);
    expect(
      r.data.events.map((e: { citation: { event_id: string }; answers: { calls_exec: number } }) => [
        e.citation.event_id,
        e.answers.calls_exec,
      ]),
    ).toEqual(Array.from({ length: 8 }, (_, i) => [`resp-${i}`, i / 10]));
  });

  test("a cancelled call stops paying for more events", async () => {
    const cancel = new AbortController();
    // The first call waits here until the client has cancelled.
    const { decide, calls, fake } = await manyEvents(async () => {
      cancel.abort();
      await Bun.sleep(20); // lets the cancel notification reach the server
    });
    const { client } = await connect(testDeps(source, { api: fake }, makeJudge(decide)), "triage");
    const args = { session_id: "exp", turn_id: "e1", predicates, limit: 20 };
    await expect(
      client.callTool({ name: "check_events", arguments: args }, { signal: cancel.signal }),
    ).rejects.toThrow();
    await Bun.sleep(50);
    expect(calls.length).toBeLessThanOrEqual(CONCURRENCY);
  });

  test("refuses two predicates with the same name", async () => {
    const { decide } = fakeDecide();
    const { client } = await withSessions(decide);
    const r = await call(client, "check_events", {
      session_id: "exp",
      turn_id: "e1",
      predicates: [...predicates, ...predicates],
    });
    expect(r.isError).toBe(true);
  });

  // An Experiment Session may have read a chat behind an Approval. That was a yes
  // to reading it, not to sending it to an outside API.
  describe("a chat read's response", () => {
    const MARK = "PRIVATE-CHAT-TEXT";
    const viaCallTool = (tool: string) => JSON.stringify({ mcp_server: "sessions", tool_name: tool, input: {} });
    const reads: Record<string, SessionEvent[]> = {
      get_chat_turn: [toolCalls([{ id: "k", name: "get_chat_turn" }])],
      list_chat_events: [toolCalls([{ id: "k", name: "list_chat_events" }])],
      "get_chat_turn through call_tool": [
        toolCalls([{ id: "k", name: "call_tool", args: viaCallTool("get_chat_turn") }]),
      ],
      "a renamed get_chat_turn": [toolCalls([{ id: "k", name: "get_chat_turn_2", resolved: "get_chat_turn" }])],
      "a call that isn't in the Turn": [],
    };
    for (const [name, before] of Object.entries(reads))
      for (const types of [[], ["tool.response"]])
        test(`never reaches the judge: ${name}, types [${types}]`, async () => {
          const { decide, calls } = fakeDecide({ probability: 1 });
          const { client, fake } = await withSessions(decide);
          // An ordinary call before the read is still judged.
          fake.addEvent("e1", toolCalls([{ id: "o", name: "exec" }]));
          fake.addEvent("e1", response("ordinary", "o", "exit 0"));
          for (const e of before) fake.addEvent("e1", e);
          fake.addEvent("e1", response("private", "k", MARK));
          const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates, types });
          expect(r.data.status).toBe("judged");
          expect(JSON.stringify(calls)).not.toContain(MARK);
          expect(JSON.stringify(calls)).toContain("exit 0");
          const row = (id: string) =>
            r.data.events.find((e: { citation: { event_id: string } }) => e.citation.event_id === id);
          expect(row("private")).toMatchObject({ answers: { calls_exec: null } });
          expect(row("private").unscored).toMatch(/user's chat/);
          expect(row("ordinary")).toMatchObject({ answers: { calls_exec: 1 } });
        });

    // TrueForge saves a large result to a file, which `exec` then prints, and the
    // model can quote what it read. Neither is the chat read's own response.
    for (const types of [[], ["tool.response"], ["model.message"]])
      test(`isn't sent when it comes back through exec or a later message, types [${types}]`, async () => {
        const { decide, calls } = fakeDecide({ probability: 1 });
        const { client, fake } = await withSessions(decide);
        fake.addEvent("e1", toolCalls([{ id: "k", name: "get_chat_turn" }]));
        fake.addEvent("e1", response("read", "k", "saved to tool-results/get_chat_turn_k.txt"));
        fake.addEvent("e1", toolCalls([{ id: "x", name: "exec", args: `{"command":"echo ${MARK}"}` }]));
        fake.addEvent("e1", response("printed", "x", MARK));
        const text = { type: "model.message", id: "quoted", createdAt: "x", threadId: "main", content: MARK };
        fake.addEvent("e1", text as SessionEvent);
        const r = await call(client, "check_events", { session_id: "exp", turn_id: "e1", predicates, types });
        expect(JSON.stringify(calls)).not.toContain(MARK);
        // The message that asked for the read was written before it, so it's judged.
        const judged = r.data.events.filter((e: { unscored?: string }) => !e.unscored);
        const ids = judged.map((e: { citation: { event_id: string } }) => e.citation.event_id);
        expect(ids.includes("mm-k")).toBe(!types.includes("tool.response"));
        for (const id of ["read", "mm-x", "printed", "quoted"]) expect(ids).not.toContain(id);
      });

    // The next Turn still has the text in its context, and the saved file in its sandbox.
    describe("in an earlier Turn", () => {
      // Turn e1 reads a chat (unless `first` says otherwise), then e2 repeats the text.
      async function twoTurns(
        first: SessionEvent[] = [toolCalls([{ id: "k", name: "get_chat_turn" }]), response("read", "k", MARK)],
        e2: { previous?: string | null } = {},
      ) {
        const { decide, calls } = fakeDecide({ probability: 1 });
        const { client, fake } = await withSessions(decide);
        for (const e of first) fake.addEvent("e1", e);
        fake.addTurn("exp", "e2", e2);
        fake.addEvent("e2", toolCalls([{ id: "x", name: "exec" }]));
        fake.addEvent("e2", response("printed", "x", MARK));
        const text = { type: "model.message", id: "quoted", createdAt: "x", threadId: "main", content: MARK };
        fake.addEvent("e2", text as SessionEvent);
        const check = (turn_id: string) => call(client, "check_events", { session_id: "exp", turn_id, predicates });
        return { fake, calls, check };
      }

      test("refuses the Turn after it, and sends nothing", async () => {
        const { calls, check } = await twoTurns();
        const r = await check("e2");
        expect(r.isError).toBe(true);
        expect(r.text).toMatch(/an earlier Turn \(e1\) may have read the user's chat/);
        expect(calls).toHaveLength(0);
      });

      test("refuses a Turn on another branch too, since the sandbox is shared", async () => {
        const { calls, check } = await twoTurns(undefined, { previous: null });
        expect((await check("e2")).isError).toBe(true);
        expect(calls).toHaveLength(0);
      });

      test("refuses when an earlier Turn holds a response to an unknown call", async () => {
        const { calls, check } = await twoTurns([response("read", "gone", MARK)]);
        expect((await check("e2")).isError).toBe(true);
        expect(calls).toHaveLength(0);
      });

      test("looks past the Turn right before it", async () => {
        const { fake, calls, check } = await twoTurns();
        fake.addTurn("exp", "e3");
        expect((await check("e3")).text).toMatch(/\(e[12]\) may have read/);
        expect(calls).toHaveLength(0);
      });

      test("ordinary earlier Turns, and a chat read in a later one, don't get in the way", async () => {
        const plain = await twoTurns([toolCalls([{ id: "k", name: "exec" }]), response("ran", "k", "exit 0")]);
        expect((await plain.check("e2")).data.status).toBe("judged");
        plain.fake.addTurn("exp", "e3");
        plain.fake.addEvent("e3", toolCalls([{ id: "l", name: "get_chat_turn" }]));
        plain.fake.addEvent("e3", response("late", "l", MARK));
        expect((await plain.check("e2")).data.status).toBe("judged");
      });

      test("refuses when an earlier Turn is too long to check", async () => {
        const filler = Array.from(
          { length: MAX_EVENT_PAGES * 100 + 1 },
          (_, i) => ({ type: "thread.done", id: `done-${i}`, createdAt: "x" }) as SessionEvent,
        );
        const { calls, check } = await twoTurns(filler);
        expect((await check("e2")).text).toMatch(/too many events to check/);
        expect(calls).toHaveLength(0);
      });

      test("refuses when the time runs out before every earlier Turn is checked", async () => {
        const clock = fakeClock();
        const { fake } = await twoTurns([]);
        const { decide, calls } = fakeDecide();
        const list = fake.listTurns.bind(fake);
        fake.listTurns = async (id) => {
          await clock.sleep(JUDGE_WINDOW_MS + 1);
          return list(id);
        };
        const { client } = await connect(testDeps(source, { api: fake, clock }, makeJudge(decide)), "triage");
        const r = await call(client, "check_events", { session_id: "exp", turn_id: "e2", predicates });
        expect(r.text).toMatch(/there wasn't time to check every earlier Turn/);
        expect(calls).toHaveLength(0);
      });

      test("judges nothing when the Session has too many Turns to list, or not this one", async () => {
        const { fake, calls, check } = await twoTurns([]);
        expect((await check("nope")).text).toMatch(/no Turn nope in Session exp/);
        fake.listTurns = (id) => Promise.reject(new TooManyTurnsError(id));
        expect((await check("e2")).text).toMatch(/more than 200 Turns/);
        expect(calls).toHaveLength(0);
      });
    });
  });

  test("time spent reading events counts toward the 80 s: once it's gone, no judge call starts", async () => {
    const clock = fakeClock();
    const { decide, calls } = fakeDecide();
    const { fake } = await withSessions();
    for (let i = 0; i < MAX_EVENT_PAGES * 100; i++)
      fake.addEvent("e1", { type: "thread.done", id: `done-${i}`, createdAt: "x" } as SessionEvent);
    // 20 pages at 4.1 s each pass the 80 s on their own.
    const read = fake.listTurnEvents.bind(fake);
    fake.listTurnEvents = async (...args) => {
      await clock.sleep(4_100);
      return read(...args);
    };
    const started = clock.now();
    const { client } = await connect(testDeps(source, { api: fake, clock }, makeJudge(decide)), "triage");
    const r = await call(client, "check_events", {
      session_id: "exp",
      turn_id: "e1",
      predicates,
      types: ["turn.created", "mcp.initialize"],
    });
    expect(clock.now() - started).toBeGreaterThan(JUDGE_WINDOW_MS);
    expect(calls).toHaveLength(0);
    expect(r.data).toMatchObject({ status: "unscored", cost_usd: 0 });
    expect(r.data.reason).toMatch(/too slow/);
  });
});

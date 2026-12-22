// The trace panel's pure logic, against hand-written cases and payloads recorded from
// a live TrueForge (`bun run --filter @forge-lab/mcp fixtures:record`).

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serialization } from "@truefoundry/trueforge-sdk";
import { type SessionEvent, traceRows } from "./event-rows";
import { sessionIdFromPath } from "./session-url";
import {
  eventsPollMs,
  isLive,
  needsPreviousTurn,
  nextReadMs,
  POLL_MS,
  pendingActions,
  type TurnState,
  turnPhase,
  waitingText,
} from "./turn-view";

type Recorded = {
  turns: Record<string, { state: TurnState }>;
  events: Record<string, SessionEvent[]>;
};

const DIR = join(import.meta.dir, "../../../mcp/fixtures-results");
// File names are ISO timestamps, so the last one sorted is the newest recording.
const newest = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .at(-1);
if (!newest) throw new Error(`no fixtures in ${DIR}`);
const recorded = JSON.parse(readFileSync(join(DIR, newest), "utf8")) as Recorded;

// Looks a recording up by key and fails loudly, since indexing gives `T | undefined`.
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}

const CREATED_AT = "2026-11-08T10:00:00.000Z";

// A Turn that waited on an Approval before TrueForge 0.185: `done`, with the
// request in `requiredActions`, and answered by the Turn after it. Written by
// hand from the 0.184 recordings, since new recordings pause instead.
const LEGACY_WAIT = {
  status: "done",
  completedAt: CREATED_AT,
  requiredActions: [{ type: "tool.approval_required", id: "r1" }],
} as unknown as TurnState;

function modelMessage(id: string, inputTokens: number, threadId = "main"): SessionEvent {
  return {
    type: "model.message",
    id,
    createdAt: CREATED_AT,
    threadId,
    usage: { inputTokens, outputTokens: 10, inputTokensBreakdown: {} },
  } as SessionEvent;
}

// A paused Turn as TrueForge 0.185+ stores it: the state says only `paused`, and
// the request and its answer are events on the Turn. Hand-written from the SDK
// 0.188.0 types; the recorded fixtures cover a real pause, these the steps around it.
const approvalRequired = {
  type: "tool.approval_required",
  id: "p2",
  createdAt: CREATED_AT,
  threadId: "main",
  toolCalls: [{ id: "c1", sourceEventId: "p1" }],
} as SessionEvent;
const pausedUpdate = {
  type: "turn.update",
  id: "p3",
  createdAt: CREATED_AT,
  threadId: null,
  state: { status: "paused" },
} as SessionEvent;
const approvalAnswer = {
  type: "user.tool_approval",
  id: "p4",
  createdAt: CREATED_AT,
  threadId: "main",
  toolCallId: "c1",
  approval: { status: "allow" },
} as SessionEvent;
const resumedUpdate = {
  type: "turn.update",
  id: "p5",
  createdAt: CREATED_AT,
  threadId: null,
  state: { status: "running" },
} as SessionEvent;

describe("turnPhase", () => {
  test("a paused Turn is waiting", () => {
    expect(turnPhase({ status: "paused" } as TurnState)).toBe("waiting");
  });

  test("the recorded Approval wait (TrueForge 0.188) is paused, waiting on its one request", () => {
    const { state } = must(recorded.turns.pending, "pending Turn");
    expect(state.status).toBe("paused");
    expect(turnPhase(state)).toBe("waiting");
    expect(pendingActions(must(recorded.events.pending, "pending events"))).toHaveLength(1);
  });

  test("a 0.184 Approval wait (`done` with requiredActions) reads as done", () => {
    // On 0.185+ the migration made every unanswered one `paused`, so a `done` one was answered.
    expect(turnPhase(LEGACY_WAIT)).toBe("done");
  });

  test("a status the SDK doesn't know isn't reported as finished", () => {
    expect(turnPhase({ status: "brand-new" } as unknown as TurnState)).toBe("unknown");
  });
});

describe("what a paused Turn waits on comes from its events", () => {
  test("the request is open until its answer lands in the same Turn", () => {
    expect(pendingActions([approvalRequired, pausedUpdate]).map((a) => a.toolCallId)).toEqual(["c1"]);
    expect(pendingActions([approvalRequired, pausedUpdate, approvalAnswer, resumedUpdate])).toEqual([]);
  });

  test("only a Turn from before 0.185 that answered an Approval needs its parent's events", () => {
    expect(needsPreviousTurn([{ type: "user.message" }])).toBe(false);
    expect(needsPreviousTurn(undefined)).toBe(false);
    expect(needsPreviousTurn([{ type: "user.tool_approval" }])).toBe(true);
  });
});

function toolCall(id: string, name: string, args: string) {
  return { id, type: "function", function: { name, arguments: args }, toolInfo: { type: "truefoundry-system", name } };
}

function callingModel(id: string, calls: ReturnType<typeof toolCall>[]): SessionEvent {
  return { type: "model.message", id, createdAt: CREATED_AT, threadId: "main", toolCalls: calls } as SessionEvent;
}

describe("tool names", () => {
  const FORK_ARGS = '{"mcp_server":"sessions","tool_name":"fork_turn","input":{}}';

  test("a deferred call shows the tool it runs, not just the call_tool meta-tool", () => {
    const events = [
      callingModel("m1", [toolCall("c1", "call_tool", FORK_ARGS)]),
      {
        type: "tool.approval_required",
        id: "a1",
        createdAt: CREATED_AT,
        threadId: "main",
        toolCalls: [{ id: "c1", sourceEventId: "m1" }],
      } as SessionEvent,
    ];
    const rows = traceRows(events);
    expect(rows[0]?.label).toBe("Model calls fork_turn via call_tool");
    expect(rows[1]?.label).toBe("Approval needed: fork_turn via call_tool");
  });

  test.each(["not json", "null", "[]", '{"tool_name":7}', '{"other":"x"}'])(
    "model-written call_tool arguments that don't parse fall back to the plain name: %s",
    (args) => {
      const [row] = traceRows([callingModel("m1", [toolCall("c1", "call_tool", args)])]);
      expect(row?.label).toBe("Model calls call_tool");
    },
  );

  test("a 0.184 answer in a new Turn is named from the previous Turn's events", () => {
    const previous = [callingModel("m1", [toolCall("c1", "call_tool", FORK_ARGS)])];
    const events = [
      {
        type: "turn.created",
        id: "e1",
        createdAt: CREATED_AT,
        turnId: "t2",
        previousTurnId: "t1",
        threadId: null,
        state: { status: "running" },
        input: [{ type: "user.tool_approval", threadId: "main", toolCallId: "c1", approval: { status: "allow" } }],
      } as SessionEvent,
      {
        type: "tool.response",
        id: "e2",
        createdAt: CREATED_AT,
        threadId: "main",
        toolCallId: "c1",
        content: "{}",
      } as SessionEvent,
    ];
    const rows = traceRows(events, previous);
    expect(rows.map((row) => row.id)).toEqual(["e1", "e2"]); // the previous Turn adds names, not rows
    expect(rows[0]?.detail).toBe("fork_turn via call_tool: allowed");
    expect(rows[1]?.label).toBe("Tool response: fork_turn via call_tool");
  });
});

describe("which Turns get polled", () => {
  test("a running Turn is polled", () => {
    const state = { status: "running" } as TurnState;
    expect(isLive(state)).toBe(true);
    expect(eventsPollMs(state)).toBe(1500);
  });

  test("a paused Turn is polled: its answer and the rest of its run land in it", () => {
    const state = { status: "paused" } as TurnState;
    expect(isLive(state)).toBe(true);
    expect(eventsPollMs(state)).toBe(1500);
  });

  test("a finished Turn isn't polled, a 0.184 Approval wait included", () => {
    expect(isLive(LEGACY_WAIT)).toBe(false);
    expect(eventsPollMs(LEGACY_WAIT)).toBeNull();
  });

  test("the recorded paused Turn is polled", () => {
    expect(isLive(must(recorded.turns.pending, "pending Turn").state)).toBe(true);
  });

  test.each(["error", "cancelled"])("a %s Turn isn't polled", (status) => {
    expect(eventsPollMs({ status } as TurnState)).toBeNull();
  });
});

describe("traceRows", () => {
  test("an Approval pause names the tool, even though the event only carries its call id", () => {
    const rows = traceRows(must(recorded.events.pending, "pending events"));
    const pause = rows.find((row) => row.label.startsWith("Approval needed"));
    expect(pause?.kind).toBe("approval");
    expect(pause?.label).toBe("Approval needed: source_status");
  });

  test("a model call lists its tools, and tool responses are named from it", () => {
    const rows = traceRows(must(recorded.events["iteration-limit"], "iteration-limit events"));
    expect(rows.some((row) => row.kind === "model" && row.label.startsWith("Model calls source_status"))).toBe(true);
    expect(rows.some((row) => row.kind === "tool" && row.label === "Tool response: source_status")).toBe(true);
  });

  test("every recorded event becomes a row, in order", () => {
    for (const events of Object.values(recorded.events)) {
      const rows = traceRows(events);
      expect(rows.map((row) => row.id)).toEqual(events.map((event) => event.id));
    }
  });

  test("a pause, its answer and the resume are rows of the same Turn", () => {
    const events = [callingModel("p1", [toolCall("c1", "fork_turn", "{}")]), approvalRequired, pausedUpdate];
    const rows = traceRows([...events, approvalAnswer, resumedUpdate]);
    expect(rows.map((row) => row.label)).toEqual([
      "Model calls fork_turn",
      "Approval needed: fork_turn",
      "Turn paused",
      "Approval: fork_turn",
      "Turn resumed",
    ]);
    expect(rows[1]?.detail).toBe("the Turn pauses here");
    expect(rows[3]?.detail).toBe("allowed");
  });

  test("an answered question and an Approval policy show as approval rows", () => {
    const rows = traceRows([
      callingModel("q1", [toolCall("c9", "ask_user_question", "{}")]),
      {
        type: "user.tool_response",
        id: "q2",
        createdAt: CREATED_AT,
        threadId: "main",
        toolCallId: "c9",
        content: "yes",
      },
      {
        type: "user.tool_approval_policy",
        id: "q3",
        createdAt: CREATED_AT,
        policies: [{ serverName: "sessions", name: "get_chat_turn", policy: { type: "allow_session" } }],
      },
    ] as SessionEvent[]);
    expect(rows.slice(1).map((row) => [row.kind, row.label])).toEqual([
      ["approval", "Answer given: ask_user_question"],
      ["approval", "Approval policy: sessions/get_chat_turn"],
    ]);
  });

  test("a 0.184 Turn that carries an Approval answer shows the decision", () => {
    const created = {
      type: "turn.created",
      id: "e1",
      createdAt: CREATED_AT,
      turnId: "t2",
      previousTurnId: "t1",
      threadId: null,
      state: { status: "running" },
      input: [
        { type: "user.tool_approval", threadId: "main", toolCallId: "call-12345678", approval: { status: "allow" } },
        {
          type: "user.tool_approval",
          threadId: "main",
          toolCallId: "call-87654321",
          approval: { status: "deny", reason: "not now" },
        },
      ],
    } as SessionEvent;
    const [row] = traceRows([created]);
    expect(row?.kind).toBe("approval");
    expect(row?.detail).toBe("12345678: allowed; 87654321: denied: not now");
  });

  test("Subagent events are highlighted and name their thread", () => {
    const events = [
      {
        type: "thread.created",
        id: "e1",
        createdAt: CREATED_AT,
        threadId: "sub-1",
        title: "Trace SSE",
        parent: {},
        agentInfo: {},
      },
      {
        type: "thread.done",
        id: "e2",
        createdAt: CREATED_AT,
        threadId: "sub-1",
        title: "Trace SSE",
        state: { status: "done" },
      },
    ] as unknown as SessionEvent[];
    expect(traceRows(events).map(({ kind, label, thread }) => ({ kind, label, thread }))).toEqual([
      { kind: "subagent", label: "Subagent started: Trace SSE", thread: "sub-1" },
      { kind: "subagent", label: "Subagent done: Trace SSE", thread: "sub-1" },
    ]);
  });

  test("an event type the panel doesn't know still shows, by its type", () => {
    const [row] = traceRows([{ type: "something.new", id: "e1", createdAt: CREATED_AT } as unknown as SessionEvent]);
    expect(row).toMatchObject({ kind: "other", label: "something.new" });
  });
});

// Experiment 5's persisted events, as TrueForge 0.184.2 sent them (snake_case), turned
// into SDK objects by the SDK's own serializer, with the options its client uses.
const COMPACTION_RECORD = join(import.meta.dir, "../../../experiments/forced-compaction-results/glm-5-3-flash");
const compactionRun = JSON.parse(readFileSync(join(COMPACTION_RECORD, "observed.json"), "utf8")) as {
  observed: Record<"a" | "b", { persisted: unknown[] }[]>;
};
const PARSE_OPTIONS = {
  unrecognizedObjectKeys: "passthrough",
  allowUnrecognizedUnionMembers: true,
  allowUnrecognizedEnumValues: true,
  skipValidation: true,
} as const;
function persistedTurn(key: "a" | "b"): SessionEvent[] {
  const turn = must(compactionRun.observed[key][0], `forced-compaction Turn ${key}`);
  return turn.persisted.map((raw) => serialization.SessionEvent.parseOrThrow(raw, PARSE_OPTIONS));
}

function compaction(type: "started" | "finished", id: string, createdAt: string, threadId = "main"): SessionEvent {
  // `as const` keeps the literal type "context_threshold_exceeded", not just `string`.
  const trigger = { type: "context_threshold_exceeded" as const, contextTokens: 64_500, thresholdTokens: 64_000 };
  return type === "started"
    ? { type: "thread.context_compaction_started", id, createdAt, threadId, trigger }
    : {
        type: "thread.context_compaction_finished",
        id,
        createdAt,
        threadId,
        trigger,
        usage: { inputTokens: 60_000, outputTokens: 2_000, totalTokens: 62_000 },
        durationMs: 9_400,
      };
}

function modelAt(id: string, createdAt: string, inputTokens: number, threadId = "main"): SessionEvent {
  return { ...modelMessage(id, inputTokens, threadId), createdAt } as SessionEvent;
}

describe("compaction", () => {
  test("a recorded mid-Turn compaction shows before the call it came before, not after it", () => {
    const rows = traceRows(persistedTurn("a"));
    expect(rows.map(({ kind, label }) => `${kind}: ${label}`)).toEqual([
      "turn: Turn started",
      "other: mcp.initialize",
      "model: Model calls read_file",
      "tool: Tool response: read_file",
      "context: Compaction started",
      "context: Context compacted",
      "model: Model replies",
      "turn: Turn done",
    ]);
    expect(rows[4]?.detail).toBe("10,342 tokens of context, threshold 9,000");
    expect(rows[5]?.detail).toBe("summarizer 6,661 tokens in, 3,001 out, 12.1 s");
  });

  test("a recorded compaction at the start of a Turn shows before its first call", () => {
    const rows = traceRows(persistedTurn("b"));
    expect(rows.map((row) => row.kind)).toEqual(["turn", "context", "context", "model", "turn"]);
  });

  test("the events list really does sort it after that call (why the panel moves it)", () => {
    const listed = persistedTurn("a").map((event) => event.type);
    expect(listed.indexOf("thread.context_compaction_started")).toBeGreaterThan(listed.lastIndexOf("model.message"));
  });

  test("a compaction still running, with its call not persisted yet, stays where it is", () => {
    const events = [
      modelAt("m1", "2026-11-08T10:00:05.000Z", 63_000),
      compaction("started", "c1", "2026-11-08T10:00:06.000Z"),
    ];
    expect(traceRows(events).map((row) => row.id)).toEqual(["m1", "c1"]);
  });

  test("a call that finished before the compaction started isn't moved past", () => {
    const events = [
      modelAt("m1", "2026-11-08T10:00:05.000Z", 63_000),
      compaction("started", "c1", "2026-11-08T10:00:06.000Z"),
      compaction("finished", "c2", "2026-11-08T10:00:15.000Z"),
    ];
    expect(traceRows(events).map((row) => row.id)).toEqual(["m1", "c1", "c2"]);
  });

  test("a Subagent's compaction names its thread and only moves before that thread's call", () => {
    const events = [
      modelAt("sub-m", "2026-11-08T10:00:20.000Z", 5_000, "sub-1"),
      modelAt("main-m", "2026-11-08T10:00:30.000Z", 7_000),
      compaction("started", "c1", "2026-11-08T10:00:06.000Z", "sub-1"),
      compaction("finished", "c2", "2026-11-08T10:00:15.000Z", "sub-1"),
    ];
    const rows = traceRows(events);
    expect(rows.map((row) => row.id)).toEqual(["c1", "c2", "sub-m", "main-m"]);
    expect(rows[0]?.thread).toBe("sub-1");
    expect(rows[1]?.detail).toBe("summarizer 60,000 tokens in, 2,000 out, 9.4 s");
  });

  test("a fall in input tokens alone is no longer reported as compaction", () => {
    const rows = traceRows([modelMessage("a", 64_000), modelMessage("b", 4_000)]);
    expect(rows.some((row) => row.kind === "context")).toBe(false);
  });
});

describe("sessionIdFromPath", () => {
  test("reads the Session id from the SDK's route", () => {
    expect(sessionIdFromPath("/sessions/01m6ra7cpk853g5rqq1h6gafvv")).toBe("01m6ra7cpk853g5rqq1h6gafvv");
    expect(sessionIdFromPath("/sessions/01m6ra7cpk853g5rqq1h6gafvv/")).toBe("01m6ra7cpk853g5rqq1h6gafvv");
  });

  test.each(["/", "/sessions", "/sessions/", "/sessions/a/b", "/sessions/..%2Fagents", "/agents/x"])(
    "%s has no open Session",
    (path) => {
      expect(sessionIdFromPath(path)).toBeNull();
    },
  );
});

describe("nextReadMs", () => {
  test("a Turn that ended is read until one read succeeds; a live one keeps being read", () => {
    expect(nextReadMs(null, false)).toBeNull();
    expect(nextReadMs(null, true)).toBe(POLL_MS);
    expect(nextReadMs(500, false)).toBe(500);
    expect(nextReadMs(500, true)).toBe(500);
  });
});

describe("waitingText", () => {
  test("counts the open requests", () => {
    expect(waitingText([approvalRequired])).toStartWith("Paused, waiting on 1 action.");
  });

  // Events read before the pause hold no request, which isn't the same as an answered one.
  test("doesn't say answered before a request has been seen", () => {
    expect(waitingText(null)).toStartWith("Paused, waiting on the user.");
    expect(waitingText([modelMessage("m1", 5)])).toStartWith("Paused, waiting on the user.");
  });
});

describe("why something ended", () => {
  const row = (event: unknown) => traceRows([event as SessionEvent])[0];

  test("a cancelled Turn says who or what cut it", () => {
    const state = { status: "cancelled", reason: "server-execution-timeout", completedAt: CREATED_AT };
    expect(row({ type: "turn.done", id: "d1", createdAt: CREATED_AT, state })).toMatchObject({
      label: "Turn cancelled",
      detail: "server-execution-timeout",
    });
  });

  test("a failed Subagent shows its error", () => {
    const state = { status: "error", error: "iteration limit" };
    const done = { type: "thread.done", id: "t1", createdAt: CREATED_AT, threadId: "sub", title: "Look", state };
    expect(row(done)).toMatchObject({ label: "Subagent error: Look", detail: "iteration limit" });
  });
});

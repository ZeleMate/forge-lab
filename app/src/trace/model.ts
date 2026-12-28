// The trace panel's pure view model: reads the open Session from a URL, decides how
// a Turn should be polled, and turns a Turn plus its persisted events into the values
// and rows the UI draws. Zero DOM or React imports, so everything is tested in-process.

import { fromSdk, type OpenAction, openActions } from "@forge-lab/lib/open-actions";
import { calledTool } from "@forge-lab/lib/tool-calls";
import type { TrueForgeApi } from "@truefoundry/trueforge-sdk";

export type Turn = TrueForgeApi.Turn;
export type TurnState = TrueForgeApi.TurnState;
export type TurnPhase = "running" | "waiting" | "done" | "error" | "cancelled" | "unknown";
export type SessionEvent = TrueForgeApi.SessionEvent;
export type RowKind = "turn" | "model" | "tool" | "approval" | "subagent" | "context" | "other";

export type TraceRow = {
  id: string;
  createdAt: string;
  kind: RowKind;
  label: string;
  detail?: string;
  threadLabel?: string; // set only for a Subagent's thread (shortened); the root thread is `main`
};

export type TurnPolling = {
  eventsPollMs: number | null;
  previousTurnId: string | null;
};

export type TurnView = {
  phase: TurnPhase;
  idLabel: string;
  previousIdLabel: string | null;
  waitingNote: string | null;
  errorMessage: string | null;
  rows: TraceRow[] | null;
};

// How often the panel re-reads anything that can still change.
export const POLL_MS = 1500;

const MAIN_THREAD = "main";

const shortId = (id: string) => id.slice(-8);
const tokens = (n: number) => `${n.toLocaleString("en-US")} tokens`;

// The SDK's router keeps the open Session in the URL and has no change callback, so
// the path is the only way a host page can learn which Session is open.
// `?.[1]` reads the capture group only if the regex matched; `??` turns a miss into null.
export function sessionIdFromPath(pathname: string): string | null {
  return pathname.match(/^\/sessions\/([\w-]+)\/?$/)?.[1] ?? null;
}

// ---------- Turn state and polling ----------

// Can this Turn's persisted events still change? A paused Turn's can: the
// answer lands in it as an event, and the same Turn runs on.
function isLive(state: TurnState): boolean {
  return state.status === "running" || state.status === "paused";
}

// Only a Turn from before 0.185 can start with an Approval answer, and that
// answer's tool call is named in the Turn before it. Every newer Turn starts
// with user messages, so it needs nothing from its parent.
function needsPreviousTurn(input: readonly { type: string }[] | undefined): boolean {
  return (input ?? []).some((item) => item.type !== "user.message");
}

// `Pick<Turn, ...>` narrows the parameter to just the fields this function reads,
// so callers and tests don't have to build an entire SDK Turn.
export function turnPolling(turn: Pick<Turn, "state" | "input" | "previousTurnId">): TurnPolling {
  return {
    eventsPollMs: isLive(turn.state) ? POLL_MS : null,
    previousTurnId: needsPreviousTurn(turn.input) ? turn.previousTurnId : null,
  };
}

function turnPhase(state: TurnState): TurnPhase {
  // A `switch` on a discriminant narrows `state` to one member of the union per case.
  switch (state.status) {
    case "running":
      return "running";
    case "paused":
      return "waiting";
    // A `done` Turn from before 0.185 may still list `requiredActions`: its answer
    // was the next Turn. The 0.185 migration made each one nobody answered
    // `paused`, so any left `done` was answered.
    case "done":
      return "done";
    case "error":
      return "error";
    case "cancelled":
      return "cancelled";
    default:
      return "unknown"; // the SDK lets a status it doesn't know through
  }
}

// What a `paused` Turn waits on. Since TrueForge 0.185 a Turn waiting on an
// Approval, an answer or an MCP sign-in pauses, and its state carries nothing
// else: the requests and their answers are events on the Turn itself.
function pendingActions(events: readonly SessionEvent[]): OpenAction[] {
  return openActions(events.map((e) => fromSdk(e)));
}

// What the panel says about a paused Turn. `events` is null while they aren't read
// (the Turn is folded, or the first read is still under way).
function waitingText(events: readonly SessionEvent[] | null): string {
  const pending = events ? pendingActions(events).length : 0;
  // Answered but not yet picked up: TrueForge resumes the Turn a moment after the
  // answer lands, and until then it still reads `paused`. Only a request that's
  // there can have been answered; older events may not show it yet.
  if (pending === 0 && events?.some((e) => e.type.endsWith("_required"))) return "Answered, resuming this Turn.";
  const what = pending === 0 ? "the user" : `${pending} ${pending === 1 ? "action" : "actions"}`;
  return `Paused, waiting on ${what}. The answer resumes this same Turn.`;
}

// ---------- Event rows ----------

// A deferred tool runs through the `call_tool` meta-tool; the row names both.
function toolLabel({ function: { name, arguments: args } }: TrueForgeApi.ToolCall): string {
  const tool = calledTool(name, args);
  return tool === name ? name : `${tool} via ${name}`;
}

// Tool call ids only say which call they answer; the name lives on the model.message.
function toolNames(events: readonly SessionEvent[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "model.message") continue;
    for (const call of event.toolCalls ?? []) names.set(call.id, toolLabel(call));
  }
  return names;
}

function decisionText(approval: TrueForgeApi.ApprovalDecision): string {
  return approval.status === "allow" ? "allowed" : `denied${approval.reason ? `: ${approval.reason}` : ""}`;
}

function turnCreatedRows(event: TrueForgeApi.TurnCreatedEvent, names: Map<string, string>): TraceRow[] {
  const base = { id: event.id, createdAt: event.createdAt };
  const answers = (event.input ?? []).flatMap((item) => {
    if (item.type !== "user.tool_approval") return [];
    const name = names.get(item.toolCallId) ?? shortId(item.toolCallId);
    return [`${name}: ${decisionText(item.approval)}`];
  });
  // Before 0.185 a Turn could carry an Approval answer: it was the resume half of
  // an Approval pause. Those Turns are still in older Sessions.
  if (answers.length > 0)
    return [{ ...base, kind: "approval", label: "Approval answered", detail: answers.join("; ") }];
  const inputs = (event.input ?? []).map((item) => item.type).join(", ");
  return [{ ...base, kind: "turn", label: "Turn started", ...(inputs ? { detail: inputs } : {}) }];
}

// Why a Turn was cut short, when it was, then what it used.
function turnDoneDetail({ state }: TrueForgeApi.TurnDoneEvent): string | undefined {
  const total = state.metrics?.totalTokens;
  const parts = [
    // Spreading `[x]` adds one item and spreading `[]` adds none.
    ...(state.status === "cancelled" ? [state.reason] : []),
    ...(total === undefined ? [] : [tokens(total)]),
  ];
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function rowsFor(event: SessionEvent, names: Map<string, string>): TraceRow[] {
  const base = { id: event.id, createdAt: event.createdAt };
  // `threadId` is on most events but not all, so `in` checks before reading it.
  const threadId = "threadId" in event ? event.threadId : null;
  const thread = threadId && threadId !== MAIN_THREAD ? { threadLabel: shortId(threadId) } : {};
  const nameOf = (id: string) => names.get(id) ?? shortId(id);

  switch (event.type) {
    case "turn.created":
      return turnCreatedRows(event, names);
    // Since 0.185 a Turn that waits on the user pauses and later runs on: the
    // same Turn, so the pause and the resume are rows inside it.
    case "turn.update":
      return [
        {
          ...base,
          kind: "turn",
          label: event.state.status === "paused" ? "Turn paused" : "Turn resumed",
          ...(event.state.status === "paused" ? { detail: "waiting on the user" } : {}),
        },
      ];
    case "turn.done": {
      const detail = turnDoneDetail(event);
      return [{ ...base, kind: "turn", label: `Turn ${event.state.status}`, ...(detail ? { detail } : {}) }];
    }
    case "model.message": {
      const calls = (event.toolCalls ?? []).map(toolLabel);
      const detail = event.usage ? `${tokens(event.usage.inputTokens)} in, ${event.usage.outputTokens} out` : undefined;
      return [
        {
          ...base,
          ...thread,
          kind: "model",
          label: calls.length > 0 ? `Model calls ${calls.join(", ")}` : "Model replies",
          ...(detail ? { detail } : {}),
        },
      ];
    }
    case "tool.response":
      return [{ ...base, ...thread, kind: "tool", label: `Tool response: ${nameOf(event.toolCallId)}` }];
    case "tool.approval_required": {
      const calls = event.toolCalls.map((call) => nameOf(call.id)).join(", ");
      return [
        { ...base, ...thread, kind: "approval", label: `Approval needed: ${calls}`, detail: "the Turn pauses here" },
      ];
    }
    case "user.tool_approval":
      return [
        {
          ...base,
          ...thread,
          kind: "approval",
          label: `Approval: ${nameOf(event.toolCallId)}`,
          detail: decisionText(event.approval),
        },
      ];
    case "tool.response_required": {
      const calls = event.toolCalls.map((call) => nameOf(call.id)).join(", ");
      return [{ ...base, ...thread, kind: "approval", label: `Answer needed: ${calls}` }];
    }
    case "user.tool_response":
      return [{ ...base, ...thread, kind: "approval", label: `Answer given: ${nameOf(event.toolCallId)}` }];
    case "user.tool_approval_policy": {
      const tools = event.policies.map((p) => `${p.serverName}/${p.name}`).join(", ");
      return [{ ...base, kind: "approval", label: `Approval policy: ${tools}`, detail: "allowed for the Session" }];
    }
    case "mcp.auth_required":
      return [{ ...base, ...thread, kind: "approval", label: "MCP sign-in needed" }];
    case "user.mcp_auth_continue":
      return [{ ...base, kind: "approval", label: "MCP sign-in done" }];
    case "thread.context_compaction_started": {
      const { contextTokens, thresholdTokens } = event.trigger;
      return [
        {
          ...base,
          ...thread,
          kind: "context",
          label: "Compaction started",
          detail: `${tokens(contextTokens)} of context, threshold ${thresholdTokens.toLocaleString("en-US")}`,
        },
      ];
    }
    case "thread.context_compaction_finished": {
      const { inputTokens, outputTokens } = event.usage;
      const seconds = (event.durationMs / 1000).toFixed(1);
      return [
        {
          ...base,
          ...thread,
          kind: "context",
          label: "Context compacted",
          detail: `summarizer ${tokens(inputTokens)} in, ${outputTokens.toLocaleString("en-US")} out, ${seconds} s`,
        },
      ];
    }
    case "thread.created":
      return [
        {
          ...base,
          kind: "subagent",
          label: `Subagent started: ${event.title}`,
          threadLabel: shortId(event.threadId),
        },
      ];
    case "thread.done":
      return [
        {
          ...base,
          kind: "subagent",
          label: `Subagent ${event.state.status}: ${event.title}`,
          ...(event.state.status === "error" ? { detail: event.state.error } : {}),
          threadLabel: shortId(event.threadId),
        },
      ];
    default:
      return [{ ...base, ...thread, kind: "other", label: event.type }];
  }
}

type CompactionEvent =
  TrueForgeApi.ThreadContextCompactionStartedEvent | TrueForgeApi.ThreadContextCompactionFinishedEvent;

// `event is CompactionEvent` makes this a type predicate: where it returns true, the
// compiler narrows `event`, so its `threadId` can be read without a check.
const isCompaction = (event: SessionEvent): event is CompactionEvent =>
  event.type === "thread.context_compaction_started" || event.type === "thread.context_compaction_finished";

// The events list sorts by id, and a model call's id is taken before the `preLLM` context
// processors run compaction (`AgentThread.ts:1150-1155`), so a compaction lists after the
// call it came before. That call is persisted with the time it finished, though, so it's
// the thread's last listed call if that finished after the compaction started. Move the
// compaction in front of it. A call still running isn't listed yet, so nothing moves.
function placeCompactions(events: readonly SessionEvent[]): SessionEvent[] {
  const placed: SessionEvent[] = [];
  for (const event of events) {
    if (!isCompaction(event)) {
      placed.push(event);
      continue;
    }
    // `findLastIndex` scans from the end, so it finds the thread's latest call so far.
    const call = placed.findLastIndex((other) => other.type === "model.message" && other.threadId === event.threadId);
    const callEvent = placed[call];
    // ISO 8601 timestamps, so `Date.parse` compares them as instants.
    if (callEvent && Date.parse(callEvent.createdAt) > Date.parse(event.createdAt)) placed.splice(call, 0, event);
    else placed.push(event);
  }
  return placed;
}

// `previousTurn` only supplies names, for Turns from before 0.185: there an Approval's
// answer and the tool's response landed in a new Turn, while the call that names
// them was in the Turn before it. Since 0.185 they're all in the same Turn.
function buildTraceRows(events: readonly SessionEvent[], previousTurn: readonly SessionEvent[]): TraceRow[] {
  const names = toolNames([...previousTurn, ...events]);
  return placeCompactions(events).flatMap((event) => rowsFor(event, names));
}

// Everything `TurnBlock` needs to render one Turn. Pass `events: null` while the Turn
// is folded or its first read is still under way.
export function presentTurn(
  turn: Pick<Turn, "id" | "state" | "previousTurnId">,
  events: readonly SessionEvent[] | null,
  previousEvents: readonly SessionEvent[] = [],
): TurnView {
  const phase = turnPhase(turn.state);
  return {
    phase,
    idLabel: shortId(turn.id),
    previousIdLabel: turn.previousTurnId ? shortId(turn.previousTurnId) : null,
    waitingNote: phase === "waiting" ? waitingText(events) : null,
    errorMessage: turn.state.status === "error" ? turn.state.message : null,
    rows: events ? buildTraceRows(events, previousEvents) : null,
  };
}

// Flattens one Turn's persisted events into rows a learner can scan. Pure, so it's
// tested against payloads recorded from a live TrueForge (mcp/fixtures-results).

import type { TrueForgeApi } from "@truefoundry/trueforge-sdk";

export type SessionEvent = TrueForgeApi.SessionEvent;
export type RowKind = "turn" | "model" | "tool" | "approval" | "subagent" | "context" | "other";

export type TraceRow = {
  id: string;
  createdAt: string;
  kind: RowKind;
  label: string;
  detail?: string;
  thread?: string; // set only for a Subagent's thread; the root thread is `main`
};

const MAIN_THREAD = "main";
const CALL_TOOL = "call_tool";

export const shortId = (id: string) => id.slice(-8);
const tokens = (n: number) => `${n.toLocaleString("en-US")} tokens`;

// A deferred tool runs through the `call_tool` meta-tool, so its real name is inside the
// arguments. The model wrote those, so they're checked before use, never assumed.
function deferredToolName(argumentsJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (typeof parsed !== "object" || parsed === null || !("tool_name" in parsed)) return undefined;
    return typeof parsed.tool_name === "string" ? parsed.tool_name : undefined;
  } catch {
    return undefined;
  }
}

function toolLabel(call: TrueForgeApi.ToolCall): string {
  const { name, arguments: args } = call.function;
  const deferred = name === CALL_TOOL ? deferredToolName(args) : undefined;
  return deferred ? `${deferred} via ${CALL_TOOL}` : name;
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
  const thread = threadId && threadId !== MAIN_THREAD ? { thread: threadId } : {};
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
      return [{ ...base, kind: "subagent", label: `Subagent started: ${event.title}`, thread: event.threadId }];
    case "thread.done":
      return [
        {
          ...base,
          kind: "subagent",
          label: `Subagent ${event.state.status}: ${event.title}`,
          ...(event.state.status === "error" ? { detail: event.state.error } : {}),
          thread: event.threadId,
        },
      ];
    default:
      return [{ ...base, ...thread, kind: "other", label: event.type }];
  }
}

type CompactionEvent =
  | TrueForgeApi.ThreadContextCompactionStartedEvent
  | TrueForgeApi.ThreadContextCompactionFinishedEvent;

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
export function traceRows(events: readonly SessionEvent[], previousTurn: readonly SessionEvent[] = []): TraceRow[] {
  const names = toolNames([...previousTurn, ...events]);
  return placeCompactions(events).flatMap((event) => rowsFor(event, names));
}

// What a paused Turn is waiting on. Since TrueForge 0.185 a Turn that needs the
// user (an Approval, an `ask_user_question` answer, an MCP sign-in) pauses, and
// its state is only `{ status: "paused", metrics? }`: what it waits on lives in
// its events. The answers arrive as events on the same Turn (`POST
// /sessions/{id}/turns/{turn_id}/events`), and the Turn resumes once every
// request is answered. So the open requests are a fold over the Turn's events:
// each request opens, and its answer (or the tool's response) closes it.
// `import { openActions } from "@forge-lab/lib/open-actions"`.
//
// The SDK camelCases the events and the wire is snake_case, so the fold reads a
// small common shape. `fromSdk` and `fromWire` map each into it.

export type ActionKind = "approval" | "answer" | "mcp_auth";

// One request the Turn is still waiting on. An MCP sign-in has no tool call.
export type OpenAction = { kind: ActionKind; toolCallId?: string; threadId?: string; eventId?: string };

// The fields the fold reads, whatever the casing it came in.
export type ActionEvent = {
  type: string;
  id?: string;
  threadId?: string | null;
  toolCallId?: string; // on an answer and on a tool response
  toolCallIds?: readonly string[]; // on a request
};

// `Record<string, ActionKind>` maps each request type to the kind it opens.
const REQUESTS: Record<string, ActionKind> = {
  "tool.approval_required": "approval",
  "tool.response_required": "answer",
  "mcp.auth_required": "mcp_auth",
};
// The user events that answer one tool call (core/events/schema.ts).
const ANSWERS: Record<string, ActionKind> = {
  "user.tool_approval": "approval",
  "user.tool_response": "answer",
};

// The requests still open after `events`, oldest first. A tool call's own
// `tool.response` closes it too: TrueForge answers a denied call itself, and it
// closes calls nobody answered when a Turn is cancelled.
export function openActions(events: readonly ActionEvent[]): OpenAction[] {
  const open: OpenAction[] = [];
  const close = (match: (a: OpenAction) => boolean) => {
    // Backwards, so removing an item doesn't skip the next one.
    for (let i = open.length - 1; i >= 0; i--) if (match(open[i] as OpenAction)) open.splice(i, 1);
  };
  for (const e of events) {
    const requested = REQUESTS[e.type];
    if (requested === "mcp_auth") {
      open.push({ kind: requested, ...(e.id ? { eventId: e.id } : {}) });
    } else if (requested) {
      for (const toolCallId of e.toolCallIds ?? [])
        open.push({
          kind: requested,
          toolCallId,
          ...(e.threadId ? { threadId: e.threadId } : {}),
          ...(e.id ? { eventId: e.id } : {}),
        });
    } else if (ANSWERS[e.type] || e.type === "tool.response") {
      close((a) => a.toolCallId !== undefined && a.toolCallId === e.toolCallId);
    } else if (e.type === "user.mcp_auth_continue") {
      close((a) => a.kind === "mcp_auth");
    }
  }
  return open;
}

// ---------- the two casings ----------

type Calls = readonly { id: string }[] | undefined;
const ids = (calls: Calls) => (calls ?? []).map((c) => c.id);

// An event as the SDK types it (camelCase). Structural, so this package needs no SDK.
export type SdkActionEvent = {
  type: string;
  id?: string;
  threadId?: string | null;
  toolCallId?: string;
  toolCalls?: readonly { id: string }[];
};

export function fromSdk(e: SdkActionEvent): ActionEvent {
  return { type: e.type, id: e.id, threadId: e.threadId, toolCallId: e.toolCallId, toolCallIds: ids(e.toolCalls) };
}

// An event as the REST API sends it (snake_case), read defensively: wire
// fields are untyped JSON, so a field of the wrong type reads as missing.
export function fromWire(e: { type: string; [key: string]: unknown }): ActionEvent {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const calls = Array.isArray(e.tool_calls)
    ? e.tool_calls.flatMap((c: unknown) =>
        typeof c === "object" && c !== null && "id" in c && typeof c.id === "string" ? [c.id] : [],
      )
    : [];
  return {
    type: e.type,
    id: str(e.id),
    threadId: str(e.thread_id),
    toolCallId: str(e.tool_call_id),
    toolCallIds: calls,
  };
}

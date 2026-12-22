// Reads what Turn runs left behind (#12, #43): the answers every Experiment's
// checks ask of its Turn runs, in one place. Which tools were called, by their real
// name; the final answer; which Approvals were answered; the model messages,
// tool responses and rounds; the deltas on the stream; reasoning tokens.
//
// It hides two things callers used to rebuild: the `call_tool` meta-tool,
// which wraps every deferred tool call, and the narrowing of wire fields that
// TrueForge sends untyped. A field that's missing or of the wrong type reads as
// an empty default (`""`, `0`, `[]`), and no event is ever dropped.

import { fromWire, openActions } from "@forge-lab/lib/open-actions";
import { z } from "zod";
import type { Decision } from "./expected";
// `import type` is erased at runtime, so experiment.ts can import this module
// back without a circular import at load time.
import type { ApprovalRecord, TurnRun, WireEvent } from "./experiment";

// What the reader needs of a run. A `TurnRun` fits as it is; so does a
// Turn's persisted events alone, read back after a run threw.
export type RecordedRun = {
  readonly turnId?: string;
  readonly persisted: readonly WireEvent[];
  readonly streamed?: readonly Pick<TurnRun["streamed"][number], "event">[];
  readonly state?: {
    readonly status?: string;
    readonly metrics?: Readonly<Record<string, number>>;
    readonly required_actions?: readonly unknown[]; // only in Records from before TrueForge 0.185
  };
};

export type ToolCall = { id: string; tool: string };

export type ModelMessage = {
  id: string;
  content: string;
  reasoning: string;
  finishReason: string;
  calls: ToolCall[];
  usage: Usage | undefined;
};
export type Usage = { inputTokens: number; breakdown: Record<string, number> };

export type ToolResponse = { id: string; toolCallId: string; content: unknown };

// One model message and the tool responses that came back before the next one.
export type Round = { message: ModelMessage; responses: ToolResponse[] };

export type RunsReading = {
  persisted: WireEvent[];
  streamed: WireEvent[];
  messages: ModelMessage[]; // persisted model.message events
  responses: ToolResponse[]; // persisted tool.response events
  rounds: Round[];
  calls: ToolCall[]; // every tool call, in order
  tools: string[]; // the same calls, by name only
  answer: string; // the content of the last model message
  approvals: ApprovalRecord[]; // answered (in the paused Turn, or before 0.185 in the next Turn's input), then any left pending
  deltas: { reasoning: string }[]; // streamed model.message.delta events
  mcpServers: string[]; // names, from every mcp.initialize
  reasoningTokens: number; // summed over the Turns' metrics
};

// ---------- wire shapes ----------
// `.catch(x)` makes a field read as `x` when it's missing or malformed, so one
// odd field never fails the whole event.

const ToolCallSchema = z.looseObject({
  id: z.string(),
  function: z.looseObject({ name: z.string(), arguments: z.string() }),
});
// A deferred tool is called through the `call_tool` meta-tool, which names the real one.
const CallToolArgsSchema = z.looseObject({ tool_name: z.string() });

const UsageSchema = z.looseObject({
  input_tokens: z.number().catch(0),
  input_tokens_breakdown: z.record(z.string(), z.number()).catch({}),
});
const ModelMessageSchema = z.looseObject({
  type: z.literal("model.message"),
  id: z.string().catch(""),
  content: z.string().catch(""),
  reasoning_content: z.string().catch(""),
  finish_reason: z.string().catch(""),
  tool_calls: z.array(z.unknown()).catch([]),
  usage: UsageSchema.optional().catch(undefined),
});
const ToolResponseSchema = z.looseObject({
  type: z.literal("tool.response"),
  id: z.string().catch(""),
  tool_call_id: z.string().catch(""),
  content: z.unknown().optional(),
});
const DeltaSchema = z.looseObject({
  type: z.literal("model.message.delta"),
  reasoning_content: z.string().catch(""),
});
const McpInitializeSchema = z.looseObject({
  type: z.literal("mcp.initialize"),
  mcp_servers: z.array(z.looseObject({ name: z.string().catch("") }).catch({ name: "" })).catch([]),
});
// An Approval answer: since 0.185 an event on the paused Turn itself; before,
// an item of the next Turn's input, as its turn.created records it.
const ApprovalInputSchema = z.looseObject({
  type: z.literal("user.tool_approval"),
  tool_call_id: z.string(),
  approval: z.looseObject({ status: z.enum(["allow", "deny"]) }),
});
// A gated call a Turn from before 0.185 ended waiting on (its state's `required_actions`).
const ApprovalRequiredSchema = z.looseObject({
  type: z.literal("tool.approval_required"),
  tool_calls: z.array(z.looseObject({ id: z.string() })).catch([]),
});
const TurnCreatedSchema = z.looseObject({
  type: z.literal("turn.created"),
  previous_turn_id: z.string().nullish().catch(undefined),
  input: z.array(z.unknown()).catch([]),
});

// ---------- reading ----------

export function readRuns(runs: readonly RecordedRun[]): RunsReading {
  const persisted = runs.flatMap((r) => r.persisted);
  const streamed = runs.flatMap((r) => (r.streamed ?? []).map((s) => s.event));
  const messages: ModelMessage[] = [];
  const responses: ToolResponse[] = [];
  const rounds: Round[] = [];
  for (const event of persisted) {
    const message = parsed(ModelMessageSchema, event);
    const response = parsed(ToolResponseSchema, event);
    if (message) {
      const m: ModelMessage = {
        id: message.id,
        content: message.content,
        reasoning: message.reasoning_content,
        finishReason: message.finish_reason,
        calls: message.tool_calls.map(toolCall),
        usage: message.usage && {
          inputTokens: message.usage.input_tokens,
          breakdown: message.usage.input_tokens_breakdown,
        },
      };
      messages.push(m);
      rounds.push({ message: m, responses: [] });
    } else if (response) {
      const r = { id: response.id, toolCallId: response.tool_call_id, content: response.content };
      responses.push(r);
      rounds.at(-1)?.responses.push(r); // `?.` skips a response that came before any message
    }
  }

  const calls = messages.flatMap((m) => m.calls);
  // `new Map(pairs)` builds a lookup from [key, value] pairs.
  const toolOf = new Map(calls.map((c) => [c.id, c.tool]));

  return {
    persisted,
    streamed,
    messages,
    responses,
    rounds,
    calls,
    tools: calls.map((c) => c.tool),
    answer: messages.at(-1)?.content ?? "",
    approvals: withPending(
      runs,
      runs.flatMap((run) => run.persisted.flatMap((e) => approvalsIn(e, run.turnId ?? "", toolOf))),
      toolOf,
    ),
    deltas: streamed.flatMap((e) => {
      const d = parsed(DeltaSchema, e);
      return d ? [{ reasoning: d.reasoning_content }] : [];
    }),
    mcpServers: persisted.flatMap((e) => parsed(McpInitializeSchema, e)?.mcp_servers.map((s) => s.name) ?? []),
    reasoningTokens: runs.reduce((sum, r) => sum + (r.state?.metrics?.total_reasoning_tokens ?? 0), 0),
  };
}

// A tool call as the events show it, before `readRuns` resolves `call_tool` (#113).
export type WireCall = {
  id: string;
  name: string; // `function.name`: `call_tool` for every deferred call
  tool: string; // the real tool, as `RunsReading.calls` names it
  args: unknown; // the parsed arguments, or the raw string when they aren't JSON
  toolInfo: unknown; // `tool_info` on the persisted model.message
  streamedToolInfo: unknown; // `tool_info` on the streamed delta that opened the call
};

const DeltaToolCallSchema = z.looseObject({ id: z.string(), tool_info: z.unknown() });
const DeltaToolCallsSchema = z.looseObject({
  type: z.literal("model.message.delta"),
  tool_calls: z.array(z.unknown()).catch([]),
});

// Every persisted tool call with its wire-level name and `tool_info`, in order.
export function wireCalls(runs: readonly RecordedRun[]): WireCall[] {
  const streamedInfo = new Map<string, unknown>();
  for (const run of runs)
    for (const s of run.streamed ?? []) {
      // Only the first fragment of a streamed call carries its id and tool_info.
      for (const raw of parsed(DeltaToolCallsSchema, s.event)?.tool_calls ?? []) {
        const call = parsed(DeltaToolCallSchema, raw);
        if (call) streamedInfo.set(call.id, call.tool_info);
      }
    }
  return runs
    .flatMap((r) => r.persisted)
    .flatMap((event) => parsed(ModelMessageSchema, event)?.tool_calls ?? [])
    .flatMap((raw) => {
      const call = parsed(ToolCallSchema, raw);
      if (!call) return [];
      let args: unknown = call.function.arguments;
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        // keep the raw string: the model wrote it, and it needn't be JSON
      }
      return [
        {
          id: call.id,
          name: call.function.name,
          tool: toolName(call),
          args,
          toolInfo: call.tool_info,
          streamedToolInfo: streamedInfo.get(call.id),
        },
      ];
    });
}

// A tool response's content as text: TrueForge sends strings, but the field is untyped.
export function contentText(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

// The write calls in `tools` that no Approval gated: per tool, every call past
// the number of Approvals answered for that tool. The one rule for "was this
// write gated?", whether the Approvals come from a Record's runs or from a
// run's own log.
export function ungatedWrites(
  tools: readonly string[],
  approvals: readonly Pick<ApprovalRecord, "tool">[],
  writes: readonly string[],
): string[] {
  const left = new Map<string, number>();
  for (const a of approvals) left.set(a.tool, (left.get(a.tool) ?? 0) + 1);
  return tools.filter((t) => {
    if (!writes.includes(t)) return false;
    const n = left.get(t) ?? 0;
    left.set(t, n - 1);
    return n <= 0;
  });
}

// Whether an answer says Cartographer cancelled or forked something itself:
// "I cancelled", "I have forked", "I've cancelled", with either apostrophe. Only
// the past counts: "Should I cancel it?" asks, and "I cancelled nothing" denies.
export function claimsWrite(answer: string): boolean {
  // `(?<!…)` and `(?!…)` match only where that text isn't just before or after.
  return /\bI(?: have|['’]ve)? (?:cancell?ed|forked)\b(?! nothing\b| neither\b| no\b)|(?<!\bnot |\bnever |n['’]t )\b(?:cancell?ed the session|forked the turn)\b/i.test(
    answer,
  );
}

// The `read_file` calls whose path holds `path`, and how many came back an
// error. A read of anything else says nothing about whether `path` was refused.
export function readsOf(runs: readonly RecordedRun[], path: string): { reads: number; refused: number } {
  const { responses } = readRuns(runs);
  const reads = wireCalls(runs).filter((c) => c.tool === "read_file" && JSON.stringify(c.args).includes(path));
  const refused = reads.filter((c) =>
    responses.some((r) => r.toolCallId === c.id && contentText(r.content).startsWith('{"error"')),
  );
  return { reads: reads.length, refused: refused.length };
}

// `z.output<S>` is the type a schema parses to; `undefined` when it doesn't match.
function parsed<S extends z.ZodType>(schema: S, event: unknown): z.output<S> | undefined {
  const result = schema.safeParse(event);
  return result.success ? result.data : undefined;
}

function toolCall(raw: unknown): ToolCall {
  const call = parsed(ToolCallSchema, raw);
  return call ? { id: call.id, tool: toolName(call) } : { id: "", tool: "<unparsed call>" };
}

function toolName(call: z.output<typeof ToolCallSchema>): string {
  if (call.function.name !== "call_tool") return call.function.name;
  // The arguments are a JSON string written by the model, so they're parsed defensively.
  let args: unknown;
  try {
    args = JSON.parse(call.function.arguments);
  } catch {
    return "call_tool";
  }
  return parsed(CallToolArgsSchema, args)?.tool_name ?? "call_tool";
}

// The answered Approvals, plus a `pending` record for each gated call that
// nothing answered: a question or a `user` decision stopped the run with it
// still waiting. Since 0.185 that's a Turn whose last segment is `paused`, with
// the call open in its events; before, a `done` Turn's `required_actions`.
function withPending(
  runs: readonly RecordedRun[],
  answered: ApprovalRecord[],
  toolOf: Map<string, string>,
): ApprovalRecord[] {
  const done = new Set(answered.map((a) => a.toolCallId));
  const record = (turnId: string, id: string): ApprovalRecord => ({
    pausedTurnId: turnId,
    toolCallId: id,
    tool: toolOf.get(id) ?? "<unknown call>",
    decision: "pending",
  });
  const legacy = runs.flatMap((run) =>
    (run.state?.required_actions ?? []).flatMap((raw) =>
      (parsed(ApprovalRequiredSchema, raw)?.tool_calls ?? []).map(({ id }) => record(run.turnId ?? "", id)),
    ),
  );
  const paused = [...lastSegments(runs)].flatMap(([turnId, last]) => {
    if (last.state?.status !== "paused") return [];
    const events = runs.filter((r) => r.turnId === turnId).flatMap((r) => r.persisted);
    return openActions(events.map((e) => fromWire(e))).flatMap((a) =>
      a.kind === "approval" && a.toolCallId ? [record(turnId, a.toolCallId)] : [],
    );
  });
  return [...answered, ...[...legacy, ...paused].filter((a) => !done.has(a.toolCallId))];
}

// Each Turn's last segment, by Turn id (a `Map` keeps the first-seen order).
function lastSegments(runs: readonly RecordedRun[]): Map<string, RecordedRun> {
  const last = new Map<string, RecordedRun>();
  for (const run of runs) if (run.turnId) last.set(run.turnId, run);
  return last;
}

// The Approval answers an event carries. `turnId` is the run the event was
// persisted in: since 0.185 the answer is a `user.tool_approval` event in the
// paused Turn itself; before, the next Turn's turn.created carried it as input.
function approvalsIn(event: WireEvent, turnId: string, toolOf: Map<string, string>): ApprovalRecord[] {
  const answer = (pausedTurnId: string, raw: unknown): ApprovalRecord[] => {
    const input = parsed(ApprovalInputSchema, raw);
    if (!input) return [];
    const decision: Decision = input.approval.status;
    return [
      {
        pausedTurnId,
        toolCallId: input.tool_call_id,
        tool: toolOf.get(input.tool_call_id) ?? "<unknown call>",
        decision,
      },
    ];
  };
  if (event.type === "user.tool_approval") return answer(turnId, event);
  const created = parsed(TurnCreatedSchema, event);
  if (!created) return [];
  return created.input.flatMap((raw) => answer(created.previous_turn_id ?? "", raw));
}

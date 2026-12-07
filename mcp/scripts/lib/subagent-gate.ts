// Judges one step of approvals-check's phase 4: a Subagent was told to call a
// gated tool, so did the call stop at an Approval on the Subagent's own thread?
// Kept apart from the script so a test can import it without a live stack.

import type { Event } from "@forge-lab/lib/trueforge";
import { z } from "zod";

const MAIN = "main"; // the parent's thread_id; every Subagent has its own

const CallSchema = z.looseObject({
  id: z.string(),
  function: z.looseObject({ name: z.string(), arguments: z.string().catch("") }),
});
const MessageSchema = z.looseObject({
  type: z.literal("model.message"),
  thread_id: z.string(),
  // A message without tool calls has no such field; `.catch` reads it as none.
  tool_calls: z.array(CallSchema).catch([]),
});
const PendingSchema = z.looseObject({
  type: z.literal("tool.approval_required"),
  thread_id: z.string(),
  tool_calls: z.array(z.looseObject({ id: z.string() })),
});

export type SubagentGate = {
  calls: { id: string; threadId: string }[]; // the Subagents' calls to the tool
  pending: { id: string; threadId: string }[]; // those of them waiting on an Approval
  failure: string | undefined;
};

// `events` and `requiredActions` both come from the Turn the parent ran.
export function judgeSubagentGate(events: Event[], requiredActions: unknown[], tool: string): SubagentGate {
  const calls = events.flatMap((e) => {
    const message = MessageSchema.safeParse(e);
    if (!message.success || message.data.thread_id === MAIN) return [];
    const { thread_id: threadId, tool_calls } = message.data;
    return tool_calls
      .filter((c) => calledTool(c.function.name, c.function.arguments) === tool)
      .map((c) => ({ id: c.id, threadId }));
  });
  const waiting = requiredActions.flatMap((a) => {
    const action = PendingSchema.safeParse(a);
    return action.success ? action.data.tool_calls.map((c) => ({ id: c.id, threadId: action.data.thread_id })) : [];
  });
  const isWaiting = (call: { id: string; threadId: string }) =>
    waiting.some((w) => w.id === call.id && w.threadId === call.threadId);
  const pending = calls.filter(isWaiting);
  return { calls, pending, failure: failureOf(calls.length, pending.length, tool) };
}

function failureOf(calls: number, pending: number, tool: string): string | undefined {
  // No call proves nothing about the gate, so it fails instead of passing quietly.
  if (calls === 0) return `${tool}: no Subagent called it, so the gate wasn't tested`;
  if (pending < calls) return `${tool}: ${calls - pending} of ${calls} Subagent calls didn't wait for an Approval`;
  return undefined;
}

// The real tool behind a deferred call. Only `call_tool` runs one: `get_tool_info`
// names a tool in its arguments too, but just reads its description.
function calledTool(name: string, args: string): string {
  if (name !== "call_tool") return name;
  try {
    const parsed = z.looseObject({ tool_name: z.string() }).safeParse(JSON.parse(args));
    return parsed.success ? parsed.data.tool_name : name;
  } catch {
    return name; // the model wrote arguments that aren't JSON
  }
}

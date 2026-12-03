// Reads the Subagent threads a run left behind (#116): one entry per
// `thread.created`, with its brief, where its events fall on the stream, how
// it ended, and the tools it called. Experiments 7 and 8 judge batching,
// briefs and blindness from these.
//
// Positions are indexes into the runs' streamed events taken in order (each
// Turn's SSE `id` starts again at 1, so it can't order events across Turns).
// The persisted list is used for content only: it sorts some events after the
// call they preceded (#115).

import { z } from "zod";
import type { RecordedRun } from "./runs";

export type SubThread = {
  threadId: string;
  title: string;
  brief: string; // `agent_info.input`: the whole of what the Subagent is told
  parentToolCallId: string;
  created: number; // stream position of its thread.created
  first: number | undefined; // its first other streamed event
  done: number | undefined; // its thread.done
  status: string; // "done", "error", or "" while it never ended
  output: string; // the final message the parent receives
  tools: string[]; // the tools it called, from its persisted model messages
  breakdowns: Record<string, number>[]; // input_tokens_breakdown of each of its model calls
};

export type ThreadsReading = {
  subs: SubThread[]; // in thread.created order
  // Stream position of the main thread's first event after every Subagent ended.
  mainAfterSubs: number | undefined;
};

const MAIN = "main";

const CreatedSchema = z.looseObject({
  type: z.literal("thread.created"),
  thread_id: z.string(),
  title: z.string().catch(""),
  agent_info: z.looseObject({ input: z.string().catch("") }).catch({ input: "" }),
  parent: z.looseObject({ tool_call_id: z.string().catch("") }).catch({ tool_call_id: "" }),
});
const DoneSchema = z.looseObject({
  type: z.literal("thread.done"),
  thread_id: z.string(),
  state: z
    .looseObject({
      status: z.string().catch(""),
      output: z
        .looseObject({ content: z.string().catch("") })
        .optional()
        .catch(undefined),
    })
    .catch({ status: "" }),
});
const ThreadEventSchema = z.looseObject({ type: z.string(), thread_id: z.string() });
const MessageSchema = z.looseObject({
  type: z.literal("model.message"),
  thread_id: z.string(),
  tool_calls: z
    .array(z.looseObject({ function: z.looseObject({ name: z.string(), arguments: z.string().catch("") }) }))
    .catch([]),
  usage: z
    .looseObject({ input_tokens_breakdown: z.record(z.string(), z.number()).catch({}) })
    .optional()
    .catch(undefined),
});

export function readThreads(runs: readonly RecordedRun[]): ThreadsReading {
  const streamed = runs.flatMap((r) => (r.streamed ?? []).map((s) => s.event));
  const persisted = runs.flatMap((r) => r.persisted);

  const subs: SubThread[] = [];
  // `entries()` yields [index, value] pairs, so the loop knows each event's position.
  for (const [i, event] of streamed.entries()) {
    const created = CreatedSchema.safeParse(event);
    if (created.success)
      subs.push({
        threadId: created.data.thread_id,
        title: created.data.title,
        brief: created.data.agent_info.input,
        parentToolCallId: created.data.parent.tool_call_id,
        created: i,
        first: undefined,
        done: undefined,
        status: "",
        output: "",
        tools: [],
        breakdowns: [],
      });
  }
  const byId = new Map(subs.map((s) => [s.threadId, s]));

  for (const [i, event] of streamed.entries()) {
    const done = DoneSchema.safeParse(event);
    if (done.success) {
      const sub = byId.get(done.data.thread_id);
      if (sub) sub.done = i;
      continue;
    }
    const any = ThreadEventSchema.safeParse(event);
    if (!any.success || any.data.type === "thread.created") continue;
    const sub = byId.get(any.data.thread_id);
    if (sub && sub.first === undefined) sub.first = i;
  }

  // Status, output, tools and usage come from the persisted events, which hold whole messages.
  for (const event of persisted) {
    const done = DoneSchema.safeParse(event);
    if (done.success) {
      const sub = byId.get(done.data.thread_id);
      if (sub) {
        sub.status = done.data.state.status;
        sub.output = done.data.state.output?.content ?? "";
      }
      continue;
    }
    const message = MessageSchema.safeParse(event);
    if (!message.success) continue;
    const sub = byId.get(message.data.thread_id);
    if (!sub) continue;
    sub.tools.push(...message.data.tool_calls.map((c) => calledTool(c.function.name, c.function.arguments)));
    if (message.data.usage) sub.breakdowns.push(message.data.usage.input_tokens_breakdown);
  }

  // Only defined once every Subagent has ended; `-1` from findIndex means the main thread never spoke again.
  const ended = subs.length > 0 && subs.every((s) => s.done !== undefined);
  const lastDone = Math.max(...subs.map((s) => s.done ?? -1));
  const mainAfterSubs = ended
    ? streamed.findIndex((e, i) => i > lastDone && ThreadEventSchema.safeParse(e).data?.thread_id === MAIN)
    : -1;
  return { subs, mainAfterSubs: mainAfterSubs === -1 ? undefined : mainAfterSubs };
}

// The real tool behind a `call_tool` meta-call, as runs.ts names it.
function calledTool(name: string, args: string): string {
  if (name !== "call_tool") return name;
  try {
    const parsed: unknown = JSON.parse(args);
    const tool = z.looseObject({ tool_name: z.string() }).safeParse(parsed);
    return tool.success ? tool.data.tool_name : name;
  } catch {
    return name;
  }
}

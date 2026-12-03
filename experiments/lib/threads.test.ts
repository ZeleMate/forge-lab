import { describe, expect, test } from "bun:test";
import type { WireEvent } from "./experiment";
import { readThreads } from "./threads";

const created = (id: string, call: string, brief = `brief ${id}`): WireEvent => ({
  type: "thread.created",
  thread_id: id,
  title: id,
  agent_info: { type: "dynamic", name: id, input: brief },
  parent: { thread_id: "main", tool_call_id: call },
});
const delta = (thread: string): WireEvent => ({ type: "model.message.delta", thread_id: thread });
const done = (thread: string, content: string): WireEvent => ({
  type: "thread.done",
  thread_id: thread,
  state: { status: "done", output: { content } },
});
const message = (thread: string, tools: string[], breakdown?: Record<string, number>): WireEvent => ({
  type: "model.message",
  thread_id: thread,
  tool_calls: tools.map((name, i) => ({
    id: `${thread}-${i}`,
    function:
      name === "find_references"
        ? { name: "call_tool", arguments: JSON.stringify({ tool_name: name }) }
        : { name, arguments: "{}" },
  })),
  ...(breakdown ? { usage: { input_tokens_breakdown: breakdown } } : {}),
});
const run = (streamed: WireEvent[], persisted: WireEvent[]) => ({
  streamed: streamed.map((event) => ({ event })),
  persisted,
});

describe("readThreads", () => {
  test("places each Subagent on the stream and reads its brief, output and calls", () => {
    const stream = [
      delta("main"), // 0
      created("a", "c1"), // 1
      created("b", "c2"), // 2
      delta("a"), // 3
      delta("b"), // 4
      done("a", "A"), // 5
      done("b", "B"), // 6
      delta("main"), // 7
    ];
    const persisted = [
      message("main", ["create_sub_agent", "create_sub_agent"]),
      message("a", ["search_text", "find_references"], { instructions: 0, skills: 40 }),
      message("b", []),
      done("a", "A"),
      done("b", "B"),
    ];
    const r = readThreads([run(stream, persisted)]);
    expect(r.subs.map((s) => [s.threadId, s.created, s.first, s.done])).toEqual([
      ["a", 1, 3, 5],
      ["b", 2, 4, 6],
    ]);
    expect(r.subs[0]).toMatchObject({
      brief: "brief a",
      parentToolCallId: "c1",
      status: "done",
      output: "A",
      tools: ["search_text", "find_references"],
      breakdowns: [{ instructions: 0, skills: 40 }],
    });
    expect(r.mainAfterSubs).toBe(7);
  });

  test("counts stream positions across Turns and leaves a Subagent that never ended open", () => {
    const r = readThreads([run([delta("main")], []), run([created("a", "c1"), delta("a")], [])]);
    expect(r.subs).toHaveLength(1);
    expect(r.subs[0]).toMatchObject({ created: 1, first: 2, done: undefined, status: "" });
    expect(r.mainAfterSubs).toBeUndefined();
  });

  test("a run with no Subagents reads as none", () => {
    expect(readThreads([run([delta("main")], [message("main", [])])])).toEqual({ subs: [], mainAfterSubs: undefined });
  });
});

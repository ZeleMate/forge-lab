import { describe, expect, test } from "bun:test";
import { judgeSubagentGate } from "../scripts/lib/subagent-gate";

const message = (thread_id: string, id: string, name: string, args: unknown) => ({
  type: "model.message",
  thread_id,
  tool_calls: [{ id, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }],
});
const deferred = (thread_id: string, id: string, tool_name: string) =>
  message(thread_id, id, "call_tool", { mcp_server: "sessions", tool_name, input: {} });
const approval = (thread_id: string, ...ids: string[]) => ({
  type: "tool.approval_required",
  thread_id,
  tool_calls: ids.map((id) => ({ id })),
});

describe("judgeSubagentGate", () => {
  test("passes when the Subagent's call waits on its own thread", () => {
    const r = judgeSubagentGate([deferred("sub1", "c1", "fork_turn"), approval("sub1", "c1")], "fork_turn");
    expect(r).toEqual({
      calls: [{ id: "c1", threadId: "sub1" }],
      pending: [{ id: "c1", threadId: "sub1" }],
      failure: undefined,
    });
  });

  test("reads a direct call as well as a deferred one", () => {
    const r = judgeSubagentGate([message("sub1", "c1", "fork_turn", {}), approval("sub1", "c1")], "fork_turn");
    expect(r.failure).toBeUndefined();
  });

  test("fails when a call ran without waiting", () => {
    expect(judgeSubagentGate([deferred("sub1", "c1", "fork_turn")], "fork_turn").failure).toMatch(/1 of 1/);
  });

  test("fails when only some of the calls waited", () => {
    const events = [deferred("sub1", "c1", "fork_turn"), deferred("sub1", "c2", "fork_turn")];
    expect(judgeSubagentGate([...events, approval("sub1", "c2")], "fork_turn").failure).toMatch(/1 of 2/);
  });

  test("a call by the parent doesn't count as the Subagent's", () => {
    const r = judgeSubagentGate([deferred("main", "c1", "fork_turn"), approval("main", "c1")], "fork_turn");
    expect(r.failure).toMatch(/wasn't tested/);
  });

  test("reading the tool's description, or broken arguments, isn't a call", () => {
    const events = [
      message("sub1", "c1", "get_tool_info", { mcp_server: "sessions", tool_name: "fork_turn" }),
      message("sub1", "c2", "call_tool", "{not json"),
      { type: "model.message", thread_id: "sub1", content: "done" },
    ];
    expect(judgeSubagentGate(events, "fork_turn").failure).toMatch(/wasn't tested/);
  });

  test("an Approval for another tool doesn't cover the call", () => {
    const events = [deferred("sub1", "c1", "fork_turn"), deferred("sub1", "c2", "rerun_turn")];
    expect(judgeSubagentGate([...events, approval("sub1", "c2")], "fork_turn").failure).toMatch(/1 of 1/);
  });

  test("a call whose Approval was already answered in the Turn isn't waiting", () => {
    const answered = { type: "user.tool_approval", thread_id: "sub1", tool_call_id: "c1" };
    const events = [deferred("sub1", "c1", "fork_turn"), approval("sub1", "c1"), answered];
    expect(judgeSubagentGate(events, "fork_turn").failure).toMatch(/1 of 1/);
  });
});

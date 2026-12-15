import { describe, expect, test } from "bun:test";
import { fromSdk, fromWire, openActions } from "./open-actions";

// Shapes from the SDK 0.188.0 event types (ToolApprovalRequiredEvent, UserToolApprovalEvent, ...).
const approvalRequired = (id: string, callIds: string[], threadId = "main") => ({
  type: "tool.approval_required",
  id,
  threadId,
  toolCallIds: callIds,
});

describe("openActions", () => {
  test("a request stays open until its answer arrives", () => {
    const asked = [approvalRequired("e1", ["c1", "c2"])];
    expect(openActions(asked).map((a) => a.toolCallId)).toEqual(["c1", "c2"]);
    const oneAnswered = [...asked, { type: "user.tool_approval", toolCallId: "c1" }];
    expect(openActions(oneAnswered)).toEqual([{ kind: "approval", toolCallId: "c2", threadId: "main", eventId: "e1" }]);
  });

  test("a tool response closes the call too (a denial TrueForge answered itself)", () => {
    expect(openActions([approvalRequired("e1", ["c1"]), { type: "tool.response", toolCallId: "c1" }])).toEqual([]);
  });

  test("a question waits for user.tool_response, not for an approval", () => {
    const asked = [{ type: "tool.response_required", id: "e1", threadId: "sub", toolCallIds: ["q1"] }];
    expect(openActions([...asked, { type: "user.tool_approval", toolCallId: "other" }])).toEqual([
      { kind: "answer", toolCallId: "q1", threadId: "sub", eventId: "e1" },
    ]);
    expect(openActions([...asked, { type: "user.tool_response", toolCallId: "q1" }])).toEqual([]);
  });

  test("an MCP sign-in has no tool call and closes on user.mcp_auth_continue", () => {
    const asked = [{ type: "mcp.auth_required", id: "e1", threadId: null }];
    expect(openActions(asked)).toEqual([{ kind: "mcp_auth", eventId: "e1" }]);
    expect(openActions([...asked, { type: "user.mcp_auth_continue" }])).toEqual([]);
  });

  test("a Turn that asked nothing waits on nothing", () => {
    expect(openActions([{ type: "turn.created" }, { type: "model.message" }, { type: "turn.done" }])).toEqual([]);
  });
});

describe("the two casings read the same", () => {
  test("SDK camelCase", () => {
    const e = fromSdk({ type: "tool.approval_required", id: "e1", threadId: "main", toolCalls: [{ id: "c1" }] });
    expect(openActions([e])).toEqual([{ kind: "approval", toolCallId: "c1", threadId: "main", eventId: "e1" }]);
  });

  test("wire snake_case, with fields of the wrong type read as missing", () => {
    const asked = fromWire({
      type: "tool.approval_required",
      id: "e1",
      thread_id: "main",
      tool_calls: [{ id: "c1" }, 7],
    });
    const answered = fromWire({ type: "user.tool_approval", tool_call_id: "c1" });
    expect(openActions([asked])).toEqual([{ kind: "approval", toolCallId: "c1", threadId: "main", eventId: "e1" }]);
    expect(openActions([asked, answered])).toEqual([]);
  });
});

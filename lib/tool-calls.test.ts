import { expect, test } from "bun:test";
import { calledTool } from "./tool-calls";

test("a direct call is named as it is, whatever its arguments say", () => {
  expect(calledTool("fork_turn", "{}")).toBe("fork_turn");
  expect(calledTool("get_tool_info", '{"tool_name":"fork_turn"}')).toBe("get_tool_info");
});

test("a deferred call is named by the tool in its arguments", () => {
  expect(calledTool("call_tool", '{"mcp_server":"sessions","tool_name":"fork_turn"}')).toBe("fork_turn");
});

test.each(["not json", "null", "[]", '"fork_turn"', "{}", '{"tool_name":7}', '{"tool_name":""}', ""])(
  "arguments that name no tool leave call_tool: %p",
  (args) => {
    expect(calledTool("call_tool", args)).toBe("call_tool");
  },
);

// Which tool a call really ran. TrueForge defers most tools behind the
// `call_tool` meta-tool, so the event names `call_tool` and the real tool is in
// its arguments. `import { calledTool } from "@forge-lab/lib/tool-calls"`.

const CALL_TOOL = "call_tool";

// The real tool behind a call named `name` with the JSON text `args`. The model
// wrote the arguments, so anything that doesn't name a tool leaves `call_tool`.
// Only `call_tool` runs another tool: `get_tool_info` names one in its arguments
// too, but just reads its description.
export function calledTool(name: string, args: string): string {
  if (name !== CALL_TOOL) return name;
  try {
    const parsed: unknown = JSON.parse(args);
    // `in` narrows `parsed` to an object that has the key, still of unknown type.
    if (typeof parsed !== "object" || parsed === null || !("tool_name" in parsed)) return name;
    return typeof parsed.tool_name === "string" && parsed.tool_name !== "" ? parsed.tool_name : name;
  } catch {
    return name; // not JSON
  }
}

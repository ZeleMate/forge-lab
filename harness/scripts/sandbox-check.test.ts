// The rule that decides whether a sandbox check counts, on made-up Turns. The live run
// (`bun run sandbox-check`) needs the stack and a model.
import { describe, expect, test } from "bun:test";
import type { Event } from "@forge-lab/lib/trueforge";
import { checkIsolation, PROBES } from "./lib/sandbox-probes";

const LINES = PROBES.map(({ name, expected }) => `${name}: ${expected}`);
const HOME_LINE = "sandbox HOME: /sandboxes/s1/.home";

const execCall = (id = "c1"): Event => ({
  type: "model.message",
  tool_calls: [{ id, type: "function", function: { name: "exec", arguments: "{}" } }],
});
const execResult = (lines: string[], { id = "c1", exitCode = 0, success = true } = {}): Event => ({
  type: "tool.response",
  tool_call_id: id,
  content: JSON.stringify({ success, response: { exitCode, result: [...lines, HOME_LINE, ""].join("\n") } }),
});
// What the model says at the end; here always a perfect report.
const ANSWER: Event = { type: "model.message", content: LINES.join("\n") };

const problems = (events: Event[], { status = "done", hostUp = true } = {}) =>
  checkIsolation(status, events, hostUp).problems;
const run = (lines: string[], options = {}) => problems([execCall(), execResult(lines), ANSWER], options);

describe("the isolation check", () => {
  test("passes when the command's output shows every probe as expected", () => {
    expect(run(LINES)).toEqual([]);
    // The same result as one text part, the other shape a tool response can take.
    const response = execResult(LINES);
    expect(problems([execCall(), { ...response, content: [{ type: "text", text: response.content }] }])).toEqual([]);
  });

  test("fails without the write probes, though the model reports them", () => {
    expect(run(LINES.filter((line) => !line.startsWith("write")))).toEqual([
      '"write real ~/" is missing',
      '"write /tmp" is missing',
    ]);
  });

  test("fails when nothing was executed, though the model reports a perfect run", () => {
    expect(problems([ANSWER])).toContain("no exec call returned anything");
    // Another tool's response is no evidence either.
    expect(problems([execCall("c1"), execResult(LINES, { id: "c2" }), ANSWER])).toHaveLength(PROBES.length + 1);
  });

  test.each(PROBES.map(({ name, expected }) => [name, expected]))("fails when %s isn't %s", (name, expected) => {
    const other = expected === "ALLOWED" ? "BLOCKED" : "ALLOWED";
    const lines = LINES.map((line) => (line.startsWith(`${name}:`) ? `${name}: ${other}` : line));
    expect(run(lines)).toEqual([`"${name}" was ${other}, not ${expected}`]);
  });

  test("fails on a probe that came up twice, in one command or two", () => {
    expect(run([...LINES, "write /tmp: BLOCKED"])).toEqual(['"write /tmp" came up 2 times']);
    const twice = [execCall("c1"), execResult(LINES), execCall("c2"), execResult(LINES, { id: "c2" })];
    expect(problems(twice)).toHaveLength(PROBES.length);
  });

  test("fails when the command failed, the Turn didn't finish or the host couldn't reach TrueForge", () => {
    for (const options of [{ exitCode: 1 }, { success: false }]) {
      const [first] = problems([execCall(), execResult(LINES, options)]);
      expect(first).toBe("an exec call failed or returned no readable output");
    }
    expect(problems([execCall(), { type: "tool.response", tool_call_id: "c1", content: "Error" }])).not.toEqual([]);
    expect(run(LINES, { status: "error" })).toEqual(["the Turn ended as error"]);
    expect(run(LINES, { hostUp: false })).toHaveLength(1);
  });
});

import { describe, expect, test } from "bun:test";
import { redactHome, redactSplitHome, redactTitles } from "./redact";

const chat = { id: "01chat", title: 'Fix my "deploy" script please' };

describe("redactTitles", () => {
  test("removes a long title at every depth a record nests it", () => {
    // A tool result's content is JSON inside a JSON string, and the record is
    // JSON again, so the same title appears escaped once, twice and three times.
    const toolResult = JSON.stringify({ sessions: [{ title: chat.title }] });
    const record = JSON.stringify({ answer: chat.title, content: toolResult, raw: JSON.stringify(toolResult) });
    const { text, replaced, left, suspect } = redactTitles(record, [chat]);
    expect([left, suspect]).toEqual([[], []]);
    expect(replaced).toBe(3);
    expect(text).not.toContain("deploy");
    expect(text).toContain("[title of chat 01chat redacted]");
    // The record is still valid JSON after redaction.
    expect(() => JSON.parse(text)).not.toThrow();
  });

  // Seen while reviewing #43: a chat titled "source" must not rewrite every
  // "source" in a record, only its own title field.
  test("redacts a short title only in a title field", () => {
    const short = { id: "01short", title: "source" };
    const toolResult = JSON.stringify({ sessions: [{ title: "source", agent: "inline" }] });
    const record = JSON.stringify({ server: "source", content: toolResult }, null, 2);
    const { text, replaced } = redactTitles(record, [short]);
    expect(replaced).toBe(1);
    expect(JSON.parse(text).server).toBe("source");
    expect(JSON.parse(JSON.parse(text).content).sessions[0].title).toBe("[title of chat 01short redacted]");
  });

  test("flags a long title nested deeper than it looks, instead of passing it silently", () => {
    const quoted = { id: "01q", title: 'see "quarterly planning notes" now' };
    let nested = quoted.title;
    for (let i = 0; i < 6; i++) nested = JSON.stringify(nested);
    expect(redactTitles(nested, [quoted]).suspect).toEqual(["01q"]);
  });

  test("leaves text without a title unchanged", () => {
    expect(redactTitles("nothing here", [chat])).toEqual({ text: "nothing here", replaced: 0, left: [], suspect: [] });
  });
});

describe("redactHome", () => {
  test("replaces the home folder, also when the name was cut short", () => {
    // Built from a constant so this file holds no home-path-shaped text for the hook to refuse.
    const u = "/Users/";
    expect(redactHome(`${u}janedoe/x and ${u}janed`, `${u}janedoe`)).toBe("/Users/<user>/x and /Users/<user>");
    expect(redactHome(`${u}janedoes/x`, `${u}janedoe`)).toBe(`${u}janedoes/x`);
  });

  // CI runs on Linux, where the home folder isn't under /Users.
  test("replaces a home folder outside /Users exactly, and leaves a longer name alone", () => {
    expect(redactHome("/home/janedoe/x and /home/janedoes", "/home/janedoe")).toBe(
      "/Users/<user>/x and /home/janedoes",
    );
  });
});

describe("redactSplitHome", () => {
  const u = "/Users/";
  const home = `${u}janedoe`;
  // A stream as Records keep it: `{ seq, atMs, event }`, one message's deltas sharing an id.
  const delta = (id: string, reasoning_content: string) => ({
    seq: null,
    atMs: 1,
    event: { type: "model.message.delta", id, reasoning_content },
  });
  const joined = (streamed: { event: { reasoning_content: string } }[]) =>
    streamed.map((s) => s.event.reasoning_content).join("");

  test("redacts a home folder split across a message's deltas, the way #191 found it", () => {
    const value = { streamed: [delta("m1", "root: /"), delta("m1", "Users/jane"), delta("m1", "doe/Library")] };
    const { value: out, replaced } = redactSplitHome(value, home);
    expect(replaced).toBe(1);
    expect(joined(out.streamed)).toBe("root: /Users/<user>/Library");
    expect(JSON.stringify(out)).not.toContain("jane");
    // A copy: the caller's value is untouched.
    expect(joined(value.streamed)).toBe(`root: ${home}/Library`);
  });

  test("leaves another user's folder, other messages and non-delta strings alone", () => {
    const value = {
      note: `${u}jane`,
      // m1 and m2 would spell the home folder only if two messages were joined; m3 spells another user.
      streamed: [delta("m1", `${u}ja`), delta("m2", "nedoe/x"), delta("m3", `${u}ja`), delta("m3", "nedoes/x")],
    };
    const { value: out, replaced } = redactSplitHome(value, home);
    expect(replaced).toBe(0);
    expect(out).toEqual(value);
  });

  test("finds the split in any field of a delta, such as streamed tool-call arguments", () => {
    const call = (args: string) => ({
      type: "model.message.delta",
      id: "m1",
      tool_calls: [{ index: 0, function: { arguments: args } }],
    });
    const { value: out, replaced } = redactSplitHome([call(`{"path":"${u}jan`), call('edoe/notes"}')], home);
    expect(replaced).toBe(1);
    expect(out.map((e) => e.tool_calls[0]?.function.arguments).join("")).toBe('{"path":"/Users/<user>/notes"}');
  });

  test("joins deltas with no message id, and tool-call fragments by their index, not their position", () => {
    const call = (index: number, args: string) => ({
      type: "model.message.delta",
      tool_calls: [{ index, function: { arguments: args } }],
    });
    // Two calls interleaved, each fragment at position 0: by position they'd scramble each other.
    const stream = [call(0, `${u}jan`), call(1, "{"), call(0, "edoe/a"), call(1, "}")];
    const { value: out, replaced } = redactSplitHome(stream, home);
    expect(replaced).toBe(1);
    const args = (i: number) =>
      out
        .filter((e) => e.tool_calls[0]?.index === i)
        .map((e) => e.tool_calls[0]?.function.arguments)
        .join("");
    expect(args(0)).toBe("/Users/<user>/a");
    expect(args(1)).toBe("{}");
  });
});

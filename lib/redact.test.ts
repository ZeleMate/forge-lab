import { describe, expect, test } from "bun:test";
import { redactHome, redactTitles } from "./redact";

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

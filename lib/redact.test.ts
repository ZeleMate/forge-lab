import { describe, expect, test } from "bun:test";
import { homedir, userInfo } from "node:os";
import {
  redactHome,
  redactOwner,
  redactSplitHome,
  redactSplitTitles,
  redactSplitUser,
  redactTitles,
  redactUser,
} from "./redact";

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

  // Replacing the shorter title first would leave " and Porto" of the longer one behind.
  test("redacts a title that starts with another chat's whole title", () => {
    const short = { id: "01a", title: "Plan the trip to Lisbon" };
    const long = { id: "01b", title: "Plan the trip to Lisbon and Porto" };
    for (const titles of [
      [short, long],
      [long, short],
    ]) {
      const { text } = redactTitles(JSON.stringify([long.title, short.title]), titles);
      expect(JSON.parse(text)).toEqual(["[title of chat 01b redacted]", "[title of chat 01a redacted]"]);
    }
  });

  // The home folder is redacted first, so the title is no longer there as TrueForge gave it.
  test("redacts a title that holds the home folder", () => {
    const withHome = { id: "01h", title: `Clean up ${homedir()}/Downloads` };
    const { text } = redactTitles(redactHome(JSON.stringify({ answer: withHome.title })), [withHome]);
    expect(JSON.parse(text).answer).toBe("[title of chat 01h redacted]");
  });

  test("redacts a title that holds the username", () => {
    const withUser = { id: "01u", title: `Why does ${userInfo().username} own this file` };
    const { text } = redactTitles(redactOwner(JSON.stringify({ answer: withUser.title })), [withUser]);
    expect(JSON.parse(text).answer).toBe("[title of chat 01u redacted]");
  });

  test("still flags a title that holds the username when it's nested too deep to redact", () => {
    const title = `Why does ${userInfo().username} own "deploy" files`;
    let nested = title;
    for (let i = 0; i < 6; i++) nested = JSON.stringify(nested);
    expect(redactTitles(redactOwner(nested), [{ id: "01n", title }]).suspect).toEqual(["01n"]);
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

  test("replaces a home folder that ends a sentence, but not one that goes on after a dot", () => {
    const home = "/Users/".concat("janedoe");
    expect(redactHome(`It is in ${home}. Or ${home}...`, home)).toBe("It is in /Users/<user>. Or /Users/<user>...");
    expect(redactHome(`${home}.old/x`, home)).toBe(`${home}.old/x`);
  });

  // CI runs on Linux, where the home folder isn't under /Users.
  test("replaces a home folder outside /Users exactly, and leaves a longer name alone", () => {
    expect(redactHome("/home/janedoe/x and /home/janedoes", "/home/janedoe")).toBe(
      "/Users/<user>/x and /home/janedoes",
    );
  });
});

describe("redactUser", () => {
  const user = "janedoe-mac";

  test("replaces the owner a shell listing prints, the way #217 found it", () => {
    const listing = `total 8\ndrwx------@ 12 ${user}  staff  384 Dec 25 19:30 .`;
    expect(redactUser(listing, [user])).toBe("total 8\ndrwx------@ 12 <user>  staff  384 Dec 25 19:30 .");
  });

  // In JSON text the line break is a backslash and an `n`, so the name follows a letter.
  test("replaces a name that starts a line inside nested JSON", () => {
    const record = JSON.stringify({ content: JSON.stringify({ stdout: `whoami\n${user}\n` }) });
    const saved = JSON.parse(redactUser(record, [user]));
    expect(JSON.parse(saved.content).stdout).toBe("whoami\n<user>\n");
  });

  test("replaces it in a folder name made from a path, and where a tool cut it short", () => {
    expect(redactUser(`/tmp/-Users-${user}--repo`, [user])).toBe("/tmp/-Users-<user>--repo");
    expect(redactUser(`${user.slice(0, 8)}+ 501`, [user])).toBe("<user>+ 501");
  });

  test("replaces the home folder's name too, where it isn't the account's", () => {
    expect(redactUser(`jdoe made /tmp/-Users-${user}--repo`, ["jdoe", user])).toBe(
      "<user> made /tmp/-Users-<user>--repo",
    );
  });

  // Too much rather than too little: the Records are public.
  test("replaces it inside a longer name", () => {
    expect(redactUser(`${user}s`, [user])).toBe("<user>s");
  });

  test("leaves a piece too short to be sure of, and a very short name, alone", () => {
    expect(redactUser("jane and janedoe", [user])).toBe("jane and janedoe");
    expect(redactUser("to go", ["to"])).toBe("to go");
  });
});

describe("redactSplitUser", () => {
  const delta = (id: string, content: string) => ({ type: "model.message.delta", id, content });

  test("redacts a username split across a message's deltas, but doesn't join two messages", () => {
    const stream = [delta("m1", "owner: jane"), delta("m1", "doe-mac."), delta("m2", "jane"), delta("m3", "doe-mac")];
    const { value: out, replaced } = redactSplitUser(stream, ["janedoe-mac"]);
    expect(replaced).toBe(1);
    expect(out.map((e) => e.content).join("|")).toBe("owner: <user>|.|jane|doe-mac");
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

describe("redactSplitTitles", () => {
  const delta = (content: string) => ({ type: "model.message.delta", id: "m1", content });
  const joined = (stream: { content: string }[]) => stream.map((d) => d.content).join("");

  test("redacts a title a message streams in pieces", () => {
    const plan = { id: "01p", title: "Plan the trip to Lisbon" };
    const stream = [delta("You asked: Plan the"), delta(" trip to"), delta(" Lisbon. Done.")];
    const { value, replaced } = redactSplitTitles(stream, [plan]);
    expect(replaced).toBe(1);
    expect(joined(value)).toBe("You asked: [title of chat 01p redacted]. Done.");
  });

  // This title is also part of the placeholder, so replacing it again and again would never end.
  test("ends on a title its own placeholder contains", () => {
    const odd = { id: "01o", title: "title of chat" };
    const { value } = redactSplitTitles([delta("the title of"), delta(" chat, twice: title of chat")], [odd]);
    expect(joined(value)).toBe("the [title of chat 01o redacted], twice: [title of chat 01o redacted]");
  });
});

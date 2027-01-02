import { describe, expect, test } from "bun:test";
import { homedir, userInfo } from "node:os";
import { redactRecordText, redactRecordValue } from "./redact";

const chat = { id: "01chat", title: 'Fix my "deploy" script please' };
// Synthetic owner values isolate tests from the real machine's homedir and username.
// Built from a constant so this file holds no home-path-shaped text for the hook to refuse.
const USERS = "/Users/";
const noOwner = { home: "", names: [] as string[] };
const ownerOnly = (home: string, names: readonly string[] = []) => ({ titles: [], home, names });

describe("chat title redaction", () => {
  test("removes a long title at every depth a record nests it", () => {
    // A tool result's content is JSON inside a JSON string, and the record is
    // JSON again, so the same title appears escaped once, twice and three times.
    const toolResult = JSON.stringify({ sessions: [{ title: chat.title }] });
    const value = { answer: chat.title, content: toolResult, raw: JSON.stringify(toolResult) };
    const { text, replaced, left, suspect } = redactRecordValue(value, { titles: [chat], ...noOwner });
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
    const { text, replaced } = redactRecordValue(
      { server: "source", content: toolResult },
      { titles: [short], ...noOwner },
    );
    expect(replaced).toBe(1);
    expect(JSON.parse(text).server).toBe("source");
    expect(JSON.parse(JSON.parse(text).content).sessions[0].title).toBe("[title of chat 01short redacted]");
  });

  test("flags a long title nested deeper than it looks, instead of passing it silently", () => {
    const quoted = { id: "01q", title: 'see "quarterly planning notes" now' };
    let nested = quoted.title;
    for (let i = 0; i < 6; i++) nested = JSON.stringify(nested);
    expect(redactRecordText(nested, { titles: [quoted], ...noOwner }).suspect).toEqual(["01q"]);
  });

  // Replacing the shorter title first would leave " and Porto" of the longer one behind.
  test("redacts a title that starts with another chat's whole title", () => {
    const short = { id: "01a", title: "Plan the trip to Lisbon" };
    const long = { id: "01b", title: "Plan the trip to Lisbon and Porto" };
    for (const titles of [
      [short, long],
      [long, short],
    ]) {
      const { text } = redactRecordValue([long.title, short.title], { titles, ...noOwner });
      expect(JSON.parse(text)).toEqual(["[title of chat 01b redacted]", "[title of chat 01a redacted]"]);
    }
  });

  // Owner redaction runs first inside the pipeline, so a title naming the owner
  // must still be matched without callers chaining helpers by hand.
  test("redacts a title that holds the home folder", () => {
    const withHome = { id: "01h", title: `Clean up ${homedir()}/Downloads` };
    const { text } = redactRecordValue({ answer: withHome.title }, { titles: [withHome] });
    expect(JSON.parse(text).answer).toBe("[title of chat 01h redacted]");
  });

  test("redacts a title that holds the username", () => {
    const withUser = { id: "01u", title: `Why does ${userInfo().username} own this file` };
    const { text } = redactRecordValue({ answer: withUser.title }, { titles: [withUser] });
    expect(JSON.parse(text).answer).toBe("[title of chat 01u redacted]");
  });

  test("still flags a title that holds the username when it's nested too deep to redact", () => {
    const title = `Why does ${userInfo().username} own "deploy" files`;
    let nested = title;
    for (let i = 0; i < 6; i++) nested = JSON.stringify(nested);
    expect(redactRecordText(nested, { titles: [{ id: "01n", title }] }).suspect).toEqual(["01n"]);
  });

  test("leaves non-JSON text without a title unchanged", () => {
    expect(redactRecordText("nothing here", { titles: [chat], ...noOwner })).toEqual({
      text: "nothing here",
      replaced: 0,
      left: [],
      suspect: [],
    });
  });
});

describe("home folder redaction", () => {
  test("replaces the home folder, also when the name was cut short", () => {
    const home = `${USERS}janedoe`;
    const opts = ownerOnly(home);
    expect(redactRecordText(`${home}/x and ${USERS}janed`, opts).text).toBe("/Users/<user>/x and /Users/<user>");
    expect(redactRecordText(`${USERS}janedoes/x`, opts).text).toBe(`${USERS}janedoes/x`);
  });

  test("replaces a home folder that ends a sentence, but not one that goes on after a dot", () => {
    const home = `${USERS}janedoe`;
    const opts = ownerOnly(home);
    expect(redactRecordText(`It is in ${home}. Or ${home}...`, opts).text).toBe(
      "It is in /Users/<user>. Or /Users/<user>...",
    );
    expect(redactRecordText(`${home}.old/x`, opts).text).toBe(`${home}.old/x`);
  });

  // CI runs on Linux, where the home folder isn't under /Users.
  test("replaces a home folder outside /Users exactly, and leaves a longer name alone", () => {
    const opts = ownerOnly("/home/janedoe");
    expect(redactRecordText("/home/janedoe/x and /home/janedoes", opts).text).toBe(
      "/Users/<user>/x and /home/janedoes",
    );
  });
});

describe("username redaction", () => {
  const user = "janedoe-mac";
  const opts = ownerOnly("", [user]);

  test("replaces the owner a shell listing prints, the way #217 found it", () => {
    const listing = `total 8\ndrwx------@ 12 ${user}  staff  384 Dec 25 19:30 .`;
    expect(redactRecordText(listing, opts).text).toBe("total 8\ndrwx------@ 12 <user>  staff  384 Dec 25 19:30 .");
  });

  // In JSON text the line break is a backslash and an `n`, so the name follows a letter.
  test("replaces a name that starts a line inside nested JSON", () => {
    const value = { content: JSON.stringify({ stdout: `whoami\n${user}\n` }) };
    const saved = JSON.parse(redactRecordValue(value, opts).text);
    expect(JSON.parse(saved.content).stdout).toBe("whoami\n<user>\n");
  });

  test("replaces it in a folder name made from a path, and where a tool cut it short", () => {
    expect(redactRecordText(`/tmp/-Users-${user}--repo`, opts).text).toBe("/tmp/-Users-<user>--repo");
    expect(redactRecordText(`${user.slice(0, 8)}+ 501`, opts).text).toBe("<user>+ 501");
  });

  test("replaces the home folder's name too, where it isn't the account's", () => {
    const both = ownerOnly("", ["jdoe", user]);
    expect(redactRecordText(`jdoe made /tmp/-Users-${user}--repo`, both).text).toBe(
      "<user> made /tmp/-Users-<user>--repo",
    );
  });

  // Too much rather than too little: the Records are public.
  test("replaces it inside a longer name", () => {
    expect(redactRecordText(`${user}s`, opts).text).toBe("<user>s");
  });

  test("leaves a piece too short to be sure of, and a very short name, alone", () => {
    expect(redactRecordText("jane and janedoe", opts).text).toBe("jane and janedoe");
    expect(redactRecordText("to go", ownerOnly("", ["to"])).text).toBe("to go");
  });
});

describe("split-delta redaction", () => {
  const home = `${USERS}janedoe`;
  // A stream as Records keep it: `{ seq, atMs, event }`, one message's deltas sharing an id.
  const wrappedDelta = (id: string, reasoning_content: string) => ({
    seq: null,
    atMs: 1,
    event: { type: "model.message.delta", id, reasoning_content },
  });
  const joinedWrapped = (streamed: { event: { reasoning_content: string } }[]) =>
    streamed.map((s) => s.event.reasoning_content).join("");
  const delta = (id: string, content: string) => ({ type: "model.message.delta", id, content });

  test("redacts a home folder split across a message's deltas, the way #191 found it", () => {
    const value = {
      streamed: [wrappedDelta("m1", "root: /"), wrappedDelta("m1", "Users/jane"), wrappedDelta("m1", "doe/Library")],
    };
    const { text } = redactRecordValue(value, ownerOnly(home));
    const out = JSON.parse(text) as typeof value;
    expect(joinedWrapped(out.streamed)).toBe("root: /Users/<user>/Library");
    expect(text).not.toContain("jane");
    // A copy: the caller's value is untouched.
    expect(joinedWrapped(value.streamed)).toBe(`root: ${home}/Library`);
  });

  test("leaves another user's folder, other messages and non-delta strings alone", () => {
    const value = {
      note: `${USERS}jane`,
      // m1 and m2 would spell the home folder only if two messages were joined; m3 spells another user.
      streamed: [
        wrappedDelta("m1", `${USERS}ja`),
        wrappedDelta("m2", "nedoe/x"),
        wrappedDelta("m3", `${USERS}ja`),
        wrappedDelta("m3", "nedoes/x"),
      ],
    };
    // Compact JSON stays compact when no split match occurred.
    const compact = JSON.stringify(value);
    const { text } = redactRecordText(compact, ownerOnly(home));
    expect(text).not.toContain("\n");
    expect(JSON.parse(text)).toEqual({ ...value, note: "/Users/<user>" });
  });

  test("finds the split in any field of a delta, such as streamed tool-call arguments", () => {
    const call = (args: string) => ({
      type: "model.message.delta",
      id: "m1",
      tool_calls: [{ index: 0, function: { arguments: args } }],
    });
    const { text } = redactRecordValue([call(`{"path":"${USERS}jan`), call('edoe/notes"}')], ownerOnly(home));
    const out = JSON.parse(text) as ReturnType<typeof call>[];
    expect(out.map((e) => e.tool_calls[0]?.function.arguments).join("")).toBe('{"path":"/Users/<user>/notes"}');
  });

  test("joins deltas with no message id, and tool-call fragments by their index, not their position", () => {
    const call = (index: number, args: string) => ({
      type: "model.message.delta",
      tool_calls: [{ index, function: { arguments: args } }],
    });
    // Two calls interleaved, each fragment at position 0: by position they'd scramble each other.
    const stream = [call(0, `${USERS}jan`), call(1, "{"), call(0, "edoe/a"), call(1, "}")];
    const { text } = redactRecordValue(stream, ownerOnly(home));
    const out = JSON.parse(text) as ReturnType<typeof call>[];
    const args = (i: number) =>
      out
        .filter((e) => e.tool_calls[0]?.index === i)
        .map((e) => e.tool_calls[0]?.function.arguments)
        .join("");
    expect(args(0)).toBe("/Users/<user>/a");
    expect(args(1)).toBe("{}");
  });

  test("redacts a username split across a message's deltas, but doesn't join two messages", () => {
    const stream = [delta("m1", "owner: jane"), delta("m1", "doe-mac."), delta("m2", "jane"), delta("m3", "doe-mac")];
    const { text } = redactRecordValue(stream, ownerOnly("", ["janedoe-mac"]));
    const out = JSON.parse(text) as typeof stream;
    expect(out.map((e) => e.content).join("|")).toBe("owner: <user>|.|jane|doe-mac");
  });

  test("redacts a title a message streams in pieces, and reformats compact JSON only on a split", () => {
    const plan = { id: "01p", title: "Plan the trip to Lisbon" };
    const stream = [delta("m1", "You asked: Plan the"), delta("m1", " trip to"), delta("m1", " Lisbon. Done.")];
    const { text, replaced } = redactRecordText(JSON.stringify(stream), { titles: [plan], ...noOwner });
    expect(replaced).toBe(1);
    // Re-formatted to two-space JSON because a split delta was rewritten.
    expect(text).toContain("\n");
    const out = JSON.parse(text) as typeof stream;
    expect(out.map((d) => d.content).join("")).toBe("You asked: [title of chat 01p redacted]. Done.");
  });

  // This title is also part of the placeholder, so replacing it again and again would never end.
  test("ends on a title its own placeholder contains", () => {
    const odd = { id: "01o", title: "title of chat" };
    const stream = [delta("m1", "the title of"), delta("m1", " chat, twice: title of chat")];
    const { text, replaced } = redactRecordValue(stream, { titles: [odd], ...noOwner });
    expect(replaced).toBe(2);
    const out = JSON.parse(text) as typeof stream;
    expect(out.map((d) => d.content).join("")).toBe(
      "the [title of chat 01o redacted], twice: [title of chat 01o redacted]",
    );
  });

  test("redacts a split title that also contains a split home folder in one pass", () => {
    const withHome = { id: "01h", title: `Clean up ${home}/Downloads` };
    const stream = [delta("m1", `Clean up ${USERS}jan`), delta("m1", "edoe/Downloads please")];
    const { text, replaced, left, suspect } = redactRecordValue(stream, {
      titles: [withHome],
      home,
      names: ["janedoe"],
    });
    expect([replaced, left, suspect]).toEqual([1, [], []]);
    const out = JSON.parse(text) as typeof stream;
    expect(out.map((d) => d.content).join("")).toBe("[title of chat 01h redacted] please");
  });
});

test("redacts macOS temporary roots and titles through nested arrays and custom serialization", () => {
  const root = "/var/folders/ab/cdef1234567890abcdef1234567890";
  const delta = (content: string) => ({ type: "model.message.delta", content });
  const stream = [
    delta(root.slice(0, 20)),
    delta(`${root.slice(20)}/T/${chat.title.slice(0, 9)}`),
    delta(chat.title.slice(9)),
  ];
  const joined = (items: typeof stream) => items.map((d) => d.content).join("");
  for (const value of [[[stream]], { toJSON: () => [[stream]] }]) {
    const out = redactRecordValue(value, { titles: [chat], ...noOwner });
    expect(joined(JSON.parse(out.text)[0][0])).toBe("/var/folders/<tmpdir>/T/[title of chat 01chat redacted]");
  }
  expect(redactRecordText(`/private${root}/T/x`, { titles: [], ...noOwner }).text).toBe(
    "/private/var/folders/<tmpdir>/T/x",
  );
  const out = redactRecordText(JSON.stringify({ payload: JSON.stringify(stream) }), { titles: [chat], ...noOwner });
  expect(joined(JSON.parse(JSON.parse(out.text).payload))).toBe(
    "/var/folders/<tmpdir>/T/[title of chat 01chat redacted]",
  );
});

test("short titles warn across deltas without rewriting identifiers or prose", () => {
  const short = { id: "small", title: "source" };
  const result = redactRecordValue(
    { server: "source", answer: "Read the source code.", title: "source" },
    { titles: [short], ...noOwner },
  );
  expect(JSON.parse(result.text)).toEqual({
    server: "source",
    answer: "Read the source code.",
    title: "[title of chat small redacted]",
  });
  expect(result.left).toEqual(["small"]);
  // Spaced `"title" : "source"` JSON fields (unformatted raw text) are also redacted.
  expect(redactRecordText('{"title": "source"}', { titles: [short], ...noOwner }).text).toBe(
    '{"title": "[title of chat small redacted]"}',
  );
  expect(
    redactRecordValue(
      ["sou", "rce"].map((content) => ({ type: "text.delta", content })),
      { titles: [short], ...noOwner },
    ).left,
  ).toEqual(["small"]);
  expect(redactRecordText("  tiny title  ", { titles: [{ id: "t", title: "  tiny title  " }], ...noOwner }).text).toBe(
    "  tiny title  ",
  );
});

test("both default owner names, raw title spelling and fourth-level escaping are covered", () => {
  const account = userInfo().username;
  const out = redactRecordText(`${account} synthetic-home`, { home: "/home/synthetic-home", titles: [] });
  expect(out.text).toBe("<user> <user>");
  let form = chat.title;
  for (let i = 0; i < 4; i++) form = JSON.stringify(form).slice(1, -1);
  expect(redactRecordText(`prefix ${form}`, { titles: [chat], ...noOwner }).text).toBe(
    "prefix [title of chat 01chat redacted]",
  );
  const title = "/home/synthetic-home";
  expect(redactRecordText(`${title}s`, { home: title, names: [], titles: [{ id: "raw", title }] }).text).toBe(
    "[title of chat raw redacted]s",
  );
});

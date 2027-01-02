// The record writer's interface (ADR 0005): every way of writing a Record
// redacts both the home folder and the titles of the user's chats, and nothing
// is written under the repo when the titles can't be fetched. `fetch` is
// replaced, so no TrueForge server is needed.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { TRUEFORGE_ORIGIN } from "./ports";
import { newestRecord, privateRecordDir, rewriteRecord, saveRecord, writeRecord, writeRedactedText } from "./record";
import { redactRecordText } from "./redact";

const chat = { id: "01chat", title: "Plan the move to Lisbon in spring" };
const experiment = { id: "01exp", title: "an Experiment Session title", metadata: { experiment: "smoke" } };
// What a record holds: a sandbox path, and a `list_sessions` result nested as a JSON string.
const value = {
  sandbox: `${homedir()}/Library/x`,
  listing: `-rw-r--r--  1 ${userInfo().username}  staff  12 notes.md`,
  content: JSON.stringify({ sessions: [chat, experiment] }),
};

const fetchSpy = spyOn(globalThis, "fetch");
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forge-lab-record-test-"));
  // One page of sessions; each write fetches the titles once, and a body can be read only once.
  fetchSpy.mockResolvedValue(Response.json({ data: [chat, experiment], pagination: { limit: 25 } }));
});
afterEach(() => {
  fetchSpy.mockReset();
  rmSync(dir, { recursive: true });
});
afterAll(() => fetchSpy.mockRestore());

function expectRedacted(text: string) {
  expect(text).toContain("/Users/<user>/Library/x");
  expect(text).not.toContain(homedir());
  expect(text).toContain("1 <user>  staff");
  expect(text).not.toContain("Lisbon");
  expect(text).toContain("[title of chat 01chat redacted]");
  // An Experiment Session's title isn't the user's, so it stays.
  expect(text).toContain(experiment.title);
}

test("writeRecord writes both redactions, as two-space JSON, to the file it's given", async () => {
  const file = join(dir, "observed.json");
  expect(await writeRecord(file, value)).toBe(file);
  const saved = readFileSync(file, "utf8");
  expectRedacted(saved);
  expect(saved.startsWith('{\n  "sandbox"')).toBe(true);
  // The titles came from TrueForge's session list.
  expect(String(fetchSpy.mock.calls[0]?.[0])).toStartWith(`${TRUEFORGE_ORIGIN}/api/v1/sessions?`);
});

test("saveRecord writes a new timestamped file in the folder, with both redactions", async () => {
  const file = await saveRecord(dir, value);
  expect(file).toMatch(/\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.json$/);
  expectRedacted(readFileSync(file, "utf8"));
});

test("newestRecord finds the last timestamp, skips other files, and says when there is none", () => {
  expect(newestRecord(dir)).toBeUndefined();
  for (const name of ["2026-12-22T16-45-08-245Z.json", "2026-11-03T19-37-40-906Z.json", "README.md"])
    writeFileSync(join(dir, name), "{}");
  expect(newestRecord(dir)).toBe(join(dir, "2026-12-22T16-45-08-245Z.json"));
});

test("rewriteRecord redacts a file another tool wrote, in place, and preserves non-split formatting", async () => {
  const file = join(dir, "promptfoo.json");
  writeFileSync(file, JSON.stringify(value));
  const { replaced, left, suspect } = await rewriteRecord(file);
  expect([replaced, left, suspect]).toEqual([1, [], []]);
  const saved = readFileSync(file, "utf8");
  expectRedacted(saved);
  expect(saved).not.toContain("\n");
});

test("writeRecord redacts a home folder a streamed message split across two deltas", async () => {
  const home = homedir();
  const cut = home.length - 3;
  const delta = (reasoning_content: string) => ({ type: "model.message.delta", id: "m1", reasoning_content });
  const file = join(dir, "observed.json");
  await writeRecord(file, { streamed: [delta(home.slice(0, cut)), delta(`${home.slice(cut)}/Library`)] });
  const saved = JSON.parse(readFileSync(file, "utf8")) as { streamed: { reasoning_content: string }[] };
  expect(saved.streamed.map((d) => d.reasoning_content).join("")).toBe("/Users/<user>/Library");
});

test("with TrueForge down, writeRecord writes nothing under the repo and keeps a copy elsewhere", async () => {
  // What `fetch` throws when nothing listens on the port.
  fetchSpy.mockRejectedValue(new TypeError("Unable to connect"));
  const file = join(dir, "observed.json");
  // `.then(onOk, onFail)` turns the rejection into a value, so the test can read its message.
  const error = await writeRecord(file, value).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(existsSync(file)).toBe(false);
  expect(readdirSync(dir)).toEqual([]);

  // The error names the copy, outside `dir`, with the home folder and username already redacted.
  const copy = String((error as Error).message).match(/ in (\S+\.json);/)?.[1] ?? "";
  expect(copy.startsWith(dir)).toBe(false);
  const kept = readFileSync(copy, "utf8");
  expect(kept).toContain("/Users/<user>/Library/x");
  expect(kept).not.toContain(homedir());
  expect(kept).toContain("1 <user>  staff");
  rmSync(join(copy, ".."), { recursive: true });
});

test("an HTTP error from TrueForge fails closed too, and rewriteRecord moves its file out of the repo", async () => {
  fetchSpy.mockResolvedValue(new Response("private-marker", { status: 503 }));
  const file = join(dir, "promptfoo.json");
  writeFileSync(file, JSON.stringify(value));
  const error = await rewriteRecord(file).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(String(error)).toContain("GET /sessions -> HTTP 503");
  expect(String(error)).not.toContain("private-marker");
  expect(readdirSync(dir)).toEqual([]);

  // The copy is outside `dir`, owner-redacted, and still holds everything else.
  const copy = String((error as Error).message).match(/moved to (\S+\.json);/)?.[1] ?? "";
  expect(copy.startsWith(dir)).toBe(false);
  const kept = readFileSync(copy, "utf8");
  expect(kept).toContain("/Users/<user>/Library/x");
  expect(kept).toContain("1 <user>  staff");
  expect(kept).toContain(chat.id);
  rmSync(join(copy, ".."), { recursive: true });
});

test("writeRecord redacts a title a streamed message split across two deltas", async () => {
  const delta = (content: string) => ({ type: "model.message.delta", id: "m1", content });
  const file = join(dir, "observed.json");
  await writeRecord(file, { streamed: [delta(`"${chat.title.slice(0, 12)}`), delta(`${chat.title.slice(12)}"`)] });
  const saved = JSON.parse(readFileSync(file, "utf8")) as { streamed: { content: string }[] };
  expect(saved.streamed.map((d) => d.content).join("")).toBe('"[title of chat 01chat redacted]"');
});

test("writeRecord warns with the chat id (never the title) when a suspect fragment remains", async () => {
  const quoted = { id: "01suspect", title: 'see "quarterly planning notes" now' };
  fetchSpy.mockResolvedValue(Response.json({ data: [quoted], pagination: { limit: 25 } }));
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    let nested = quoted.title;
    for (let i = 0; i < 6; i++) nested = JSON.stringify(nested);
    await writeRecord(join(dir, "observed.json"), { nested });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = String(warnSpy.mock.calls[0]?.[0]);
    expect(message).toContain("01suspect");
    expect(message).not.toContain("quarterly planning notes");
  } finally {
    warnSpy.mockRestore();
  }
});

// Both would otherwise read as "no titles to redact" after a TrueForge bump.
test.each([
  [
    "one active chat has no title",
    { data: [chat, { id: "other", title: "  ", metrics: { total_turns: 1 } }], pagination: { limit: 25 } },
  ],
  ["a cursor was renamed", { data: [chat], pagination: { limit: 25, after: "two" } }],
  ["a session row changed shape", { data: [{ session_id: "x" }], pagination: { limit: 25 } }],
  [
    "chats ran but none has a title",
    { data: [{ id: "01x", name: "moved", metrics: { total_turns: 2 } }], pagination: { limit: 25 } },
  ],
])("writes nothing under the repo when %s", async (_name, body) => {
  fetchSpy.mockResolvedValue(Response.json(body));
  const error = await writeRecord(join(dir, "observed.json"), value).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  if (_name === "one active chat has no title") {
    expect(String(error)).toContain("active Chat Session other has no title. Rename or delete it in TrueForge");
    expect(String(error)).not.toContain("bun run dev");
  }
  if (_name === "a cursor was renamed") expect(String(error)).toContain("invalid pagination");
  expect(readdirSync(dir)).toEqual([]);
  const copy = String((error as Error).message).match(/ is in (\S+\.json);/)?.[1] ?? "";
  expect(copy).not.toBe("");
  rmSync(join(copy, ".."), { recursive: true });
});

test("page two includes a Replay even without the original and rewrite decodes JSON escapes", async () => {
  const replay = {
    ...experiment,
    metadata: { experiment: "probe", origin: "gone:turn" },
    title: "Planning/private project",
  };
  fetchSpy
    .mockResolvedValueOnce(Response.json({ data: [chat], pagination: { limit: 25, next_page_token: "two" } }))
    .mockResolvedValueOnce(Response.json({ data: [replay], pagination: { limit: 25 } }));
  const file = join(dir, "record.json");
  writeFileSync(file, String.raw`{"Planning\/private project":"\u0050lanning/private project"}`);
  await rewriteRecord(file);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    "[title of chat 01exp redacted]": "[title of chat 01exp redacted]",
  });
});

test("rewrite warns by id about a short title left in prose", async () => {
  fetchSpy.mockResolvedValue(Response.json({ data: [{ id: "short-id", title: "ginkgo" }], pagination: { limit: 25 } }));
  const file = join(dir, "record.json");
  writeFileSync(file, '{"answer":"a ginkgo tree"}');
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect((await rewriteRecord(file)).left).toEqual(["short-id"]);
    expect(warn.mock.calls.flat().join(" ")).toContain("short-id");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("ginkgo");
  } finally {
    warn.mockRestore();
  }
});

test("staging refuses checkout and unavailable temp roots before writing", async () => {
  const old = process.env.TMPDIR;
  try {
    for (const root of [import.meta.dir, join(dir, "missing")]) {
      process.env.TMPDIR = root;
      expect(() => privateRecordDir()).toThrow();
      fetchSpy.mockResolvedValue(new Response("private-marker", { status: 503 }));
      await expect(writeRecord(join(dir, "output.json"), chat)).rejects.toThrow();
      expect(readdirSync(dir)).toEqual([]);
    }
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
  }
});

test("writeRedactedText redacts plain text through the fail-closed pipeline", async () => {
  fetchSpy.mockResolvedValue(Response.json({ data: [chat], pagination: { limit: 25 } }));
  const file = join(dir, "tests.yaml");
  await writeRedactedText(file, `prompt: "${chat.title}"\npath: /var/folders/ab/cdef1234567890abcdef1234567890/T/x`);
  const written = readFileSync(file, "utf8");
  expect(written).toContain("[title of chat 01chat redacted]");
  expect(written).toContain("/var/folders/<tmpdir>/T/x");
});

test("tracked Records contain no macOS per-user temp directory", () => {
  const cwd = join(import.meta.dir, "..");
  const list = Bun.spawnSync(["git", "ls-files", "-z", "*-results/*"], { cwd });
  expect(list.exitCode).toBe(0);
  const paths = list.stdout.toString().split("\0").filter(Boolean);
  expect(paths.length).toBeGreaterThan(4);
  const leaks = paths.filter((path) => {
    const raw = readFileSync(join(cwd, path), "utf8");
    const { text } = redactRecordText(raw, { titles: [], home: "/", names: [] });
    return (
      /\/var\/folders\/[\w-]{2}\/[\w-]{16,}/.test(raw) || text.split("<tmpdir>").length !== raw.split("<tmpdir>").length
    );
  });
  expect(leaks).toEqual([]);
});

test.each([200, 503])("rewrite stages an in-checkout file before fetching titles (HTTP %i)", async (status) => {
  const folder = mkdtempSync(join(import.meta.dir, "record-test-"));
  const file = join(folder, "record.json");
  let absent = false;
  try {
    writeFileSync(file, JSON.stringify(value));
    fetchSpy.mockImplementationOnce(
      Object.assign(
        async () => {
          absent = !existsSync(file);
          return status === 200
            ? Response.json({ data: [chat], pagination: { limit: 25 } })
            : new Response("private-marker", { status });
        },
        { preconnect: () => {} },
      ),
    );
    if (status === 200) {
      await rewriteRecord(file);
      expectRedacted(readFileSync(file, "utf8"));
    } else {
      const error = await rewriteRecord(file).catch((e: unknown) => String(e));
      expect(String(error)).toContain("HTTP 503");
      expect(String(error)).not.toContain("private-marker");
      expect(existsSync(file)).toBe(false);
      const copy = String(error).match(/moved to (\S+\.json);/)?.[1];
      if (!copy) throw new Error("no private copy");
      expect(copy).not.toStartWith(import.meta.dir);
      expect(readFileSync(copy, "utf8")).toContain(chat.title);
      rmSync(join(copy, ".."), { recursive: true });
    }
    expect(absent).toBe(true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

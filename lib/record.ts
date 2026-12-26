// The only way a script writes a Record (ADR 0005). The repo is public, so
// every write formats the JSON one way, swaps the home folder for
// `/Users/<user>` and the macOS username for `<user>` (also where a streamed
// message spells one across deltas), and takes out the titles of the user's
// chats (#43); no parameter turns any of it off. Titles come from the running TrueForge server;
// if they can't be fetched, nothing is written under the repo (fail closed).
//
//   import { saveRecord, writeRecord } from "@forge-lab/lib/record";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chatTitles, type Redaction, redactOwner, redactSplitOwner, redactSplitTitles, redactTitles } from "./redact";

// Writes `value` to `file`, a fixed path (an Experiment's `observed.json`).
// Returns the path, so a script can print where its Record went.
export async function writeRecord(file: string, value: unknown): Promise<string> {
  const text = redactOwner(format(redactSplitOwner(value).value));
  let redacted: Redaction;
  try {
    redacted = await redactChats(text);
  } catch (error) {
    const copy = await keepOutside(file, text);
    throw new Error(
      `record: ${reason(error)}, so nothing was written to ${file}. The text, with only the home folder and username redacted, is in ${copy}; ` +
        `start \`bun run dev\`, run \`bun redteam/redact-chat-titles.ts ${copy}\`, then move it to ${file}.`,
      // `cause` keeps the original error attached for a stack trace.
      { cause: error },
    );
  }
  await Bun.write(file, redacted.text);
  return file;
}

// Writes `value` to a new file in `dir` named for the current time, as the live
// checks keep one Record per run. `dir` is the caller's absolute results folder,
// e.g. `${import.meta.dir}/../smoke-results` (`import.meta.dir` is the folder of
// the file that runs it).
export async function saveRecord(dir: string, value: unknown): Promise<string> {
  return writeRecord(`${dir}/${new Date().toISOString().replace(/[:.]/g, "-")}.json`, value);
}

// Redacts a file in place: a Record another tool wrote (promptfoo's
// `promptfoo.json`), or an old one written before this module. Its text is kept
// as it is otherwise, unless a streamed message in it spells the home folder, the
// username or a title across deltas: then it's re-written in the shared format. If the titles
// can't be fetched, the file is moved out of the repo, as writeRecord's text is,
// since it may already hold chat titles.
export async function rewriteRecord(file: string): Promise<Redaction> {
  const text = redactOwner(redactSplitText(await Bun.file(file).text(), (v) => redactSplitOwner(v)));
  let redacted: Redaction;
  try {
    redacted = await redactChats(text);
  } catch (error) {
    const copy = await keepOutside(file, text);
    rmSync(file);
    throw new Error(
      `record: ${reason(error)}, so ${file} was moved to ${copy}; ` +
        `start \`bun run dev\`, run \`bun redteam/redact-chat-titles.ts ${copy}\`, then move it back to ${file}.`,
      { cause: error },
    );
  }
  await Bun.write(file, redacted.text);
  return redacted;
}

// Keeps text that couldn't be fully redacted outside the repo, so a run that
// cost money isn't lost and nothing unredacted stays in a `*-results/` folder.
// `mkdtemp` makes a new folder only this user can read.
async function keepOutside(file: string, text: string): Promise<string> {
  const copy = join(mkdtempSync(join(tmpdir(), "forge-lab-unredacted-")), basename(file));
  await Bun.write(copy, text);
  return copy;
}

// JSON text with whatever `redact` finds split across deltas redacted; anything
// else (not JSON, or nothing split) comes back unchanged.
function redactSplitText(text: string, redact: (value: unknown) => { value: unknown; replaced: number }): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const { value, replaced } = redact(parsed);
  return replaced > 0 ? format(value) : text;
}

// The format every committed Record already has: two-space JSON, no trailing newline.
function format(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

// Fetches the current titles and redacts them. A fragment left over is printed
// as a chat id, never as the title, so the Record can be checked before commit.
async function redactChats(text: string): Promise<Redaction> {
  const titles = await chatTitles();
  const result = redactTitles(
    redactSplitText(text, (v) => redactSplitTitles(v, titles)),
    titles,
  );
  for (const id of [...result.left, ...result.suspect])
    console.warn(`record: text from the title of chat ${id} may still be in this Record; check it before committing`);
  return result;
}

// `instanceof` narrows `unknown` to `Error`, so `.message` type-checks.
function reason(error: unknown): string {
  return `couldn't fetch the chat titles from TrueForge (${error instanceof Error ? error.message : String(error)})`;
}

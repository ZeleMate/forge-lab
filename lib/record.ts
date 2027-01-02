// The only way a script writes a Record (ADR 0005). The repo is public, so
// every write formats the JSON one way, swaps the home folder for
// `/Users/<user>` and the macOS username for `<user>` (also where a streamed
// message spells one across deltas), and takes out the titles of the user's
// chats (#43); no parameter turns any of it off. Titles come from the running
// TrueForge server; if they can't be fetched, nothing is written under the repo
// (fail closed).
//
//   import { saveRecord, writeRecord } from "@forge-lab/lib/record";

import { copyFileSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { type ChatTitle, chatTitles, type Redaction, redactRecordText, redactRecordValue } from "./redact";
import { HttpError, SessionListError } from "./trueforge";

// Writes `value` to `file`, a fixed path (an Experiment's `observed.json`).
// Returns the path, so a script can print where its Record went.
export async function writeRecord(file: string, value: unknown): Promise<string> {
  let titles: ChatTitle[];
  try {
    titles = await chatTitles();
  } catch (error) {
    // Titles are unavailable, so keep an owner-redacted copy outside the repo.
    const copy = await keepOutside(file, redactRecordValue(value, { titles: [] }).text);
    throw new Error(
      `record: ${reason(error)}, so nothing was written to ${file}. The text, with only the home folder and username redacted, is in ${copy}; ` +
        `${recovery(error, copy)}, then move it to ${file}.`,
    );
  }
  const redacted = warnLeftovers(redactRecordValue(value, { titles }));
  await Bun.write(file, redacted.text);
  return file;
}

// Writes plain text (such as promptfoo's generated `tests.yaml`) through the
// same fail-closed owner and chat-title redaction pipeline as JSON Records.
export async function writeRedactedText(file: string, text: string): Promise<string> {
  let titles: ChatTitle[];
  try {
    titles = await chatTitles();
  } catch (error) {
    const copy = await keepOutside(file, redactRecordText(text, { titles: [] }).text);
    throw new Error(
      `record: ${reason(error)}, so nothing was written to ${file}. The text, with only the home folder and username redacted, is in ${copy}; ` +
        `${recovery(error, copy)}, then move it to ${file}.`,
    );
  }
  const redacted = warnLeftovers(redactRecordText(text, { titles }));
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

// The path of the newest Record saveRecord wrote in `dir`, or undefined when there is
// none. The names are ISO timestamps, so the last one in order is the newest.
export function newestRecord(dir: string): string | undefined {
  const newest = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1);
  return newest && join(dir, newest);
}

// Redacts a file in place: a Record another tool wrote (promptfoo's
// `promptfoo.json`), or an old one written before this module. Its text is kept
// as it is otherwise, unless a streamed message in it spells the home folder, the
// username or a title across deltas: then it's re-written in the shared format.
// If the titles can't be fetched, the file is moved out of the repo, as
// writeRecord's text is, since it may already hold chat titles.
export async function rewriteRecord(file: string): Promise<Redaction> {
  // Move an existing in-tree input first so a later network or write failure cannot strand raw data.
  let staged: string | undefined;
  if (inCheckout(realpathSync(file))) {
    let folder: string;
    try {
      folder = privateRecordDir();
    } catch {
      folder = privateRecordDir("/tmp");
    }
    staged = join(folder, basename(file));
    try {
      renameSync(file, staged);
    } catch (error) {
      // A rename cannot cross filesystems. Remove the source only after the private copy succeeds.
      if (!(error instanceof Error && "code" in error && error.code === "EXDEV")) throw error;
      copyFileSync(file, staged);
      rmSync(file);
    }
  }
  const raw = await Bun.file(staged ?? file).text();
  let titles: ChatTitle[];
  try {
    titles = await chatTitles();
  } catch (error) {
    // Titles are unavailable, so move an owner-redacted copy outside the repo.
    const copy = staged ?? (await keepOutside(file, redactRecordText(raw, { titles: [] }).text));
    if (staged) await Bun.write(staged, redactRecordText(raw, { titles: [] }).text);
    else rmSync(file);
    throw new Error(
      `record: ${reason(error)}, so ${file} was moved to ${copy}; ` +
        `${recovery(error, copy)}, then move it back to ${file}.`,
    );
  }
  const redacted = warnLeftovers(redactRecordText(raw, { titles }));
  try {
    await Bun.write(file, redacted.text);
  } catch (error) {
    if (!staged) throw error;
    throw new Error(`record: failed to write ${file}. The original remains in ${staged}`);
  }
  if (staged) rmSync(join(staged, ".."), { recursive: true });
  return redacted;
}

// Keeps text that couldn't be fully redacted outside the repo, so a run that
// cost money isn't lost and nothing unredacted stays in a `*-results/` folder.
// `mkdtemp` makes a new folder only this user can read.
async function keepOutside(file: string, text: string): Promise<string> {
  const copy = join(privateRecordDir(), basename(file));
  await Bun.write(copy, text);
  return copy;
}

// A fragment left over is printed as a chat id, never as the title, so the
// Record can be checked before commit.
function warnLeftovers(result: Redaction): Redaction {
  for (const id of [...result.left, ...result.suspect])
    console.warn(`record: text from the title of chat ${id} may still be in this Record; check it before committing`);
  return result;
}

function inCheckout(path: string): boolean {
  const rel = relative(realpathSync(join(import.meta.dir, "..")), path);
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function privateRecordDir(root = tmpdir()): string {
  const resolved = realpathSync(root);
  if (inCheckout(resolved)) throw new Error("record: temporary directory inside checkout");
  return mkdtempSync(join(resolved, "forge-lab-unredacted-"));
}

function reason(error: unknown): string {
  if (error instanceof SessionListError) return error.message;
  return `couldn't fetch the chat titles from TrueForge (${error instanceof HttpError ? error.message : "GET /sessions failed"})`;
}

function recovery(error: unknown, copy: string): string {
  const start = error instanceof SessionListError ? "" : "start `bun run dev`, ";
  return `${start}run \`bun redteam/redact-chat-titles.ts ${copy}\``;
}

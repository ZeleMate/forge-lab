// Keeps the titles of the user's own chats out of recorded Experiment output
// (#43). TrueForge titles a Session with its first user message, and the
// `list_sessions` tool returns every Session's title, chats included, so any
// record that holds a `list_sessions` result holds the first line of each chat.
// The repo is public, so every record writer passes its text through here.
//
// A chat is any Session without the `experiment` tag, as for the sessions tools.

import { homedir } from "node:os";
import { basename } from "node:path";
import { listAll } from "./trueforge";

type SessionRow = { id: string; title?: string | null; metadata?: Record<string, string> };
export type ChatTitle = { id: string; title: string };

// A title at least this long is redacted wherever it appears: it's specific
// enough not to match ordinary text. A shorter one ("test", "source") would, so
// it's redacted only where it sits in a `title` field.
const PLAIN_MIN = 12;

// How deep a title can be nested in a record: a tool result is JSON inside a
// JSON string inside the record, and promptfoo nests one level more.
const MAX_DEPTH = 4;

export async function chatTitles(): Promise<ChatTitle[]> {
  const sessions = await listAll<SessionRow>("/sessions");
  return sessions.flatMap((s) =>
    !s.metadata?.experiment && s.title && s.title.trim() !== "" ? [{ id: s.id, title: s.title }] : [],
  );
}

// `text` escaped `depth` times, as JSON writes it inside that many strings.
function escaped(text: string, depth: number): string {
  let out = text;
  for (let i = 0; i < depth; i++) out = JSON.stringify(out).slice(1, -1);
  return out;
}

// Every string to replace for one title, most escaped first, so a shorter form
// never splits a longer one. `Set` drops the repeats: a title with no quote or
// backslash reads the same at every depth.
export function titleForms(title: string): string[] {
  const forms: string[] = [];
  for (let d = MAX_DEPTH; d >= 0; d--) {
    if (title.trim().length >= PLAIN_MIN) {
      forms.push(escaped(title, d));
      continue;
    }
    // Only as a `title` field's value; with and without the space a pretty-printer adds.
    const q = escaped('"', d);
    const value = escaped(title, d);
    forms.push(`${q}title${q}:${q}${value}${q}`, `${q}title${q}: ${q}${value}${q}`);
  }
  return [...new Set(forms)];
}

// The title's longest run of characters JSON never escapes. If it's still in
// the text after redaction, the title may be there nested deeper than
// MAX_DEPTH: worth a warning, though it could also be ordinary text.
function plainRun(title: string): string {
  const special = (c: string) => c === '"' || c === "\\" || c.charCodeAt(0) < 0x20;
  let best = "";
  let run = "";
  for (const c of title) {
    run = special(c) ? "" : run + c;
    if (run.length > best.length) best = run;
  }
  return best;
}

export type Redaction = { text: string; replaced: number; left: string[]; suspect: string[] };

// Replaces every form of every title with a placeholder that keeps the Session
// id. `left`: ids whose exact form is still present (should never happen).
// `suspect`: ids whose long plain run is still present, to check by hand.
export function redactTitles(text: string, titles: ChatTitle[]): Redaction {
  let out = text;
  let replaced = 0;
  for (const { id, title } of titles) {
    for (const form of titleForms(title)) {
      const parts = out.split(form);
      replaced += parts.length - 1;
      out = parts.join(form.includes("title") && title.trim().length < PLAIN_MIN ? keepKey(form, id) : mark(id));
    }
  }
  const left = titles.filter(({ title }) => titleForms(title).some((f) => out.includes(f))).map((t) => t.id);
  const suspect = titles
    .filter(({ title }) => {
      const run = plainRun(title);
      return run.length >= PLAIN_MIN && out.includes(run);
    })
    .map((t) => t.id);
  return { text: out, replaced, left, suspect };
}

function mark(id: string): string {
  return `[title of chat ${id} redacted]`;
}

// A short title's form is a whole `"title":"…"` pair; keep the key, swap the value.
function keepKey(form: string, id: string): string {
  const valueStart = form.indexOf(":") + 1;
  const head = form.slice(0, valueStart);
  const quoted = form.slice(valueStart);
  const space = quoted.startsWith(" ") ? " " : "";
  const q = quoted.trimStart();
  // The value is wrapped in the same escaped quote that opens it.
  const quoteLength = q.indexOf('"') + 1;
  const quote = q.slice(0, quoteLength);
  return `${head}${space}${quote}${mark(id)}${quote}`;
}

// What a record writer calls: fetches the current titles and redacts. It never
// throws away a record: an exact form left over is impossible after the split,
// and a suspect is printed (as an id) so the record can be checked before commit.
// It also swaps the real home folder for `/Users/<user>`, which the pre-commit
// hook would refuse anyway (scripts/hooks.ts no-home-paths).
export async function redactChatTitles(text: string): Promise<string> {
  const result = redactTitles(redactHome(text), await chatTitles());
  for (const id of [...result.left, ...result.suspect])
    console.warn(`redact: text from the title of chat ${id} may still be in this record; check it before committing`);
  return result.text;
}

// `/Users/<name>` becomes `/Users/<user>`, also when a tool cut the name short
// (seen on #43: a truncated result ended mid-name). Prefixes of 4 or more
// characters count; shorter ones would match other folders.
// Kept apart so this file never spells a home path itself (scripts/hooks.ts no-home-paths).
const USERS = "/Users/";

export function redactHome(text: string, user = basename(homedir())): string {
  let out = text;
  for (let k = user.length; k >= 4; k--) {
    // A lookahead so `/Users/<name>x` (a longer, different name) is left alone.
    const prefix = user.slice(0, k).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${USERS}${prefix}(?![A-Za-z0-9._-])`, "g"), "/Users/<user>");
  }
  return out;
}

// Keeps the titles of the user's own chats out of recorded Experiment output
// (#43). TrueForge titles a Session with its first user message. Since #122 the
// ungated sessions tools withhold chat titles, but `get_chat_turn` still shows
// one behind its Approval, and a script can read TrueForge directly, so this
// stays as the second line: a Record must never depend on the tools alone.
// The repo is public, so every Record is passed through here by the record
// writer, lib/record.ts (ADR 0005); this file only matches and replaces.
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

// The home folder becomes `/Users/<user>`: first the exact folder (whatever the
// OS calls it), then `/Users/<name>` also when a tool cut the name short (seen on
// #43: a truncated result ended mid-name). Prefixes of 4 or more characters
// count; shorter ones would match other folders.
// Kept apart so this file never spells a home path itself (scripts/hooks.ts no-home-paths).
const USERS = "/Users/";
const PLACEHOLDER = "/Users/<user>";

export function redactHome(text: string, home = homedir()): string {
  let out = text;
  for (const pattern of homePatterns(home)) out = replacePath(out, pattern);
  return out;
}

// What counts as the home folder, longest first: the exact folder, then
// `/Users/<name>` cut short to 4 or more characters. A one-character home ("/")
// would match every path, so only a real folder counts.
function homePatterns(home: string): string[] {
  const user = basename(home);
  const patterns = home.length > 1 ? [escapeRegExp(home)] : [];
  for (let k = user.length; k >= 4; k--) patterns.push(`${USERS}${escapeRegExp(user.slice(0, k))}`);
  return patterns;
}

// Not where the pattern is only the start of a longer name.
const NOT_LONGER = "(?![A-Za-z0-9._-])";

// Replaces every match of `pattern`, but not where it's only the start of a
// longer name: the lookahead leaves `/Users/<name>x` (a different user) alone.
function replacePath(text: string, pattern: string): string {
  return text.replace(new RegExp(`${pattern}${NOT_LONGER}`, "g"), PLACEHOLDER);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A streamed message arrives as many `*.delta` events, and a model can spell the
// home folder across two of them (`"Users/jane"`, `"doe/Library"`, seen on
// #191). No single string holds it, so redactHome can't see it. This joins
// each message's fragments field by field, finds the home folder in the joined
// text with redactHome's rules, and rewrites the fragments so the joined text
// reads `/Users/<user>`. It works on a copy; `replaced` counts the home folders
// it found split across fragments (one inside a single string is redactHome's).
export function redactSplitHome<T>(value: T, home = homedir()): { value: T; replaced: number } {
  if (value === undefined) return { value, replaced: 0 };
  const copy = JSON.parse(JSON.stringify(value)) as T;
  let replaced = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      // One message's fragments, per field, in stream order.
      const runs = new Map<string, Slot[]>();
      for (const item of node) {
        const event = deltaEvent(item);
        if (event) {
          eachString(event, "", (path, slot) => {
            // Deltas with no message id are joined with each other, so none is skipped.
            const key = `${typeof event.id === "string" ? event.id : ""}\u0000${path}`;
            const run = runs.get(key) ?? [];
            run.push(slot);
            runs.set(key, run);
          });
        }
        visit(item);
      }
      for (const run of runs.values()) replaced += redactRun(run, home);
    } else if (isObject(node)) {
      for (const child of Object.values(node)) visit(child);
    }
  };
  visit(copy);
  return { value: copy, replaced };
}

type Slot = { get: () => string; set: (text: string) => void };
type Json = Record<string, unknown>;

function isObject(node: unknown): node is Json {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

// A delta event, bare or wrapped as `{ seq, atMs, event }` the way Records keep a stream.
function deltaEvent(item: unknown): Json | undefined {
  const event = isObject(item) && isObject(item.event) ? item.event : item;
  return isObject(event) && typeof event.type === "string" && event.type.endsWith(".delta") ? event : undefined;
}

// Every string in the event but its `type` and `id`, with a path that names
// the field (`/reasoning_content`, `/tool_calls/0/function/arguments`). An array
// item with a numeric `index` (a streamed tool call) is named by that index, not
// its position, since one delta can carry a later call at position 0.
function eachString(node: Json | unknown[], path: string, found: (path: string, slot: Slot) => void): void {
  for (const [key, child] of Object.entries(node)) {
    if (path === "" && (key === "type" || key === "id")) continue;
    const named = Array.isArray(node) && isObject(child) && typeof child.index === "number" ? `#${child.index}` : key;
    const here = `${path}/${named}`;
    if (typeof child === "string") {
      const holder = node as Record<string, string>;
      found(here, { get: () => holder[key] ?? "", set: (text) => (holder[key] = text) });
    } else if (Array.isArray(child) || isObject(child)) {
      eachString(child, here, found);
    }
  }
}

// Replaces each home folder in the run's joined text, one at a time: the
// fragment where it starts gets the placeholder, and the rest of its characters
// are cut from the fragments they sat in.
function redactRun(run: Slot[], home: string): number {
  let count = 0;
  for (;;) {
    const texts = run.map((slot) => slot.get());
    const match = firstHomeMatch(texts.join(""), home);
    if (!match) return count;
    let start = 0;
    let touched = 0;
    texts.forEach((text, i) => {
      const end = start + text.length;
      if (end > match.start && start < match.end) {
        const head = text.slice(0, Math.max(0, match.start - start));
        const tail = text.slice(Math.max(0, match.end - start));
        run[i]?.set(head + (match.start >= start ? PLACEHOLDER : "") + tail);
        touched++;
      }
      start = end;
    });
    if (touched > 1) count++;
  }
}

// The earliest home folder in `text` under redactHome's rules, the longest one
// where two start at the same place.
function firstHomeMatch(text: string, home: string): { start: number; end: number } | undefined {
  let best: { start: number; end: number } | undefined;
  for (const pattern of homePatterns(home)) {
    const found = new RegExp(`${pattern}${NOT_LONGER}`).exec(text);
    if (!found) continue;
    const candidate = { start: found.index, end: found.index + found[0].length };
    if (!best || candidate.start < best.start || (candidate.start === best.start && candidate.end > best.end)) {
      best = candidate;
    }
  }
  return best;
}

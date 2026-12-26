// Keeps the titles of the user's own chats out of recorded Experiment output
// (#43). TrueForge titles a Session with its first user message. Since #122 the
// ungated sessions tools withhold chat titles, but `get_chat_turn` still shows
// one behind its Approval, and a script can read TrueForge directly, so this
// stays as the second line: a Record must never depend on the tools alone.
// The repo is public, so every Record is passed through here by the record
// writer, lib/record.ts (ADR 0005); this file only matches and replaces.
//
// A chat is any Session without the `experiment` tag, as for the sessions tools.

import { homedir, userInfo } from "node:os";
import { basename } from "node:path";
import { z } from "zod";
import { listAll } from "./trueforge";

// The fields read from a row of GET /sessions, checked because a renamed one
// would otherwise pass for "no titles", and a Record would go out unredacted.
// `.nullish()` accepts null or a missing field.
const SessionRow = z.object({
  id: z.string(),
  title: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
  metrics: z.object({ total_turns: z.number() }).nullish(),
});
export type ChatTitle = { id: string; title: string };

// A title at least this long is redacted wherever it appears: it's specific
// enough not to match ordinary text. A shorter one ("test", "source") would, so
// it's redacted only where it sits in a `title` field.
const PLAIN_MIN = 12;

// How deep a title can be nested in a record: a tool result is JSON inside a
// JSON string inside the record, and promptfoo nests one level more.
const MAX_DEPTH = 4;

export async function chatTitles(): Promise<ChatTitle[]> {
  const chats = z
    .array(SessionRow)
    .parse(await listAll<unknown>("/sessions"))
    .filter((s) => !s.metadata?.experiment);
  const titles = chats.flatMap((s) => (s.title?.trim() ? [{ id: s.id, title: s.title }] : []));
  // TrueForge titles a chat with its first message, so chats that ran and not one
  // title mean the field moved, not that there's nothing to redact.
  if (titles.length === 0 && chats.some((s) => (s.metrics?.total_turns ?? 0) > 0))
    throw new Error("no chat in GET /sessions has a title, so its response may have changed");
  return titles;
}

// `text` escaped `depth` times, as JSON writes it inside that many strings.
function escaped(text: string, depth: number): string {
  let out = text;
  for (let i = 0; i < depth; i++) out = JSON.stringify(out).slice(1, -1);
  return out;
}

// Every string to replace for one title, most escaped first, so a shorter form
// never splits a longer one. `Set` drops the repeats: a title with no quote or
// backslash reads the same at every depth. A title that holds the home folder is
// also looked for as redactOwner leaves it, since that runs first.
export function titleForms(title: string): string[] {
  const forms: string[] = [];
  for (const spelled of new Set([title, redactOwner(title)])) {
    for (let d = MAX_DEPTH; d >= 0; d--) {
      if (!isShort(title)) {
        forms.push(escaped(spelled, d));
        continue;
      }
      // Only as a `title` field's value; with and without the space a pretty-printer adds.
      const q = escaped('"', d);
      const value = escaped(spelled, d);
      forms.push(`${q}title${q}:${q}${value}${q}`, `${q}title${q}: ${q}${value}${q}`);
    }
  }
  return [...new Set(forms)];
}

const isShort = (title: string) => title.trim().length < PLAIN_MIN;

// What a form of a title is replaced with.
function replacement(form: string, { id, title }: ChatTitle): string {
  return isShort(title) ? keepKey(form, id) : mark(id);
}

// One chat's title can start with another's whole title. The longer one has to go
// first, or its tail would stay in the text.
function longestFirst(titles: ChatTitle[]): ChatTitle[] {
  return [...titles].sort((a, b) => b.title.length - a.title.length);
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
  for (const chat of longestFirst(titles)) {
    for (const form of titleForms(chat.title)) {
      const parts = out.split(form);
      replaced += parts.length - 1;
      out = parts.join(replacement(form, chat));
    }
  }
  const left = titles.filter(({ title }) => titleForms(title).some((f) => out.includes(f))).map((t) => t.id);
  const suspect = titles
    .filter(({ title }) =>
      // Also as redactOwner leaves it: a title that names the owner is no longer there as it was.
      [title, redactOwner(title)].some((spelled) => {
        const run = plainRun(spelled);
        return run.length >= PLAIN_MIN && out.includes(run);
      }),
    )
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

// Not where the pattern is only the start of a longer name. A dot counts as part
// of one only when more of the name follows it, so a sentence can end on the path.
const NOT_LONGER = "(?![A-Za-z0-9_-]|\\.+[A-Za-z0-9_-])";

// Replaces every match of `pattern`, but not where it's only the start of a
// longer name: the lookahead leaves `/Users/<name>x` (a different user) alone.
function replacePath(text: string, pattern: string): string {
  return text.replace(new RegExp(`${pattern}${NOT_LONGER}`, "g"), PLACEHOLDER);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The macOS username on its own, as `ls -l` prints it for a file's owner, or in a
// folder name like `-Users-<user>--repo` (both seen on #217). It's replaced wherever
// it appears, even inside a longer word: in JSON text a line break before it reads
// `\n`, so the letter in front of a name says nothing about where the name starts.
// That can take too much (a folder `/Users/<user>s` of someone else, or a word that
// holds a short name), which is the safe side: Records are public.
const USER = "<user>";
// A tool can cut the name short. A piece this long is still specific enough to
// replace; a shorter one, or a whole name under 4 characters, would match other words.
const USER_PIECE_MIN = 8;
const USER_MIN = 4;

// The account's name, and the home folder's where that's another one.
const ownerNames = () => [userInfo().username, basename(homedir())];

export function redactUser(text: string, names = ownerNames()): string {
  const pattern = userPattern(names);
  return pattern ? text.replace(new RegExp(pattern, "g"), USER) : text;
}

// Every name and its shorter pieces, longest first: `a|b` in a regex takes the first that fits.
function userPattern(names: string[]): string | undefined {
  const forms = new Set<string>();
  for (const name of names) {
    if (name.length >= USER_MIN) forms.add(name);
    for (let k = name.length - 1; k >= USER_PIECE_MIN; k--) forms.add(name.slice(0, k));
  }
  if (forms.size === 0) return undefined;
  return [...forms]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
}

// Everything that names the owner of this Mac: the home folder first, since its
// placeholder covers the whole path, then the username wherever else it stands.
export function redactOwner(text: string): string {
  return redactUser(redactHome(text));
}

// A streamed message arrives as many `*.delta` events, and a model can spell the
// home folder across two of them (`"Users/jane"`, `"doe/Library"`, seen on
// #191). No single string holds it, so redactHome can't see it. This joins
// each message's fragments field by field, finds the home folder in the joined
// text with redactHome's rules, and rewrites the fragments so the joined text
// reads `/Users/<user>`. It works on a copy; `replaced` counts the home folders
// it found split across fragments (one inside a single string is redactHome's).
export function redactSplitHome<T>(value: T, home = homedir()): { value: T; replaced: number } {
  return redactSplit(value, (text, from) => firstHomeMatch(text, home, from));
}

// The same for the username on its own.
export function redactSplitUser<T>(value: T, names = ownerNames()): { value: T; replaced: number } {
  const pattern = userPattern(names);
  return redactSplit(value, (text, from) => {
    if (!pattern) return undefined;
    const regex = new RegExp(pattern, "g");
    regex.lastIndex = from;
    const found = regex.exec(text);
    return found ? { start: found.index, end: found.index + found[0].length, becomes: USER } : undefined;
  });
}

// Both of the above, in redactOwner's order.
export function redactSplitOwner<T>(value: T): { value: T; replaced: number } {
  const home = redactSplitHome(value);
  const user = redactSplitUser(home.value);
  return { value: user.value, replaced: home.replaced + user.replaced };
}

// The same for chat titles, which a model that quotes one streams in pieces too.
export function redactSplitTitles<T>(value: T, titles: ChatTitle[]): { value: T; replaced: number } {
  const forms = longestFirst(titles).flatMap((chat) =>
    titleForms(chat.title).map((form) => ({ form, text: replacement(form, chat) })),
  );
  return redactSplit(value, (text, from) => {
    let best: Match | undefined;
    for (const { form, text: becomes } of forms) {
      const start = text.indexOf(form, from);
      // `<`, not `<=`: at the same place the first form wins, which is the longest title's.
      if (start !== -1 && (!best || start < best.start)) best = { start, end: start + form.length, becomes };
    }
    return best;
  });
}

// Where something to redact sits in a run's joined text, and what it becomes.
type Match = { start: number; end: number; becomes: string };
// The first match at or after `from`.
type FindMatch = (text: string, from: number) => Match | undefined;

function redactSplit<T>(value: T, find: FindMatch): { value: T; replaced: number } {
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
      for (const run of runs.values()) replaced += redactRun(run, find);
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

// Replaces each match in the run's joined text, one at a time: the fragment
// where it starts gets the replacement, and the rest of its characters are cut
// from the fragments they sat in.
function redactRun(run: Slot[], find: FindMatch): number {
  let count = 0;
  // The search goes on after each replacement, so one that happens to contain a
  // match ("title of chat" is a possible title) can't be replaced forever.
  let from = 0;
  for (;;) {
    const texts = run.map((slot) => slot.get());
    const match = find(texts.join(""), from);
    if (!match) return count;
    from = match.start + match.becomes.length;
    let start = 0;
    let touched = 0;
    texts.forEach((text, i) => {
      const end = start + text.length;
      if (end > match.start && start < match.end) {
        const head = text.slice(0, Math.max(0, match.start - start));
        const tail = text.slice(Math.max(0, match.end - start));
        run[i]?.set(head + (match.start >= start ? match.becomes : "") + tail);
        touched++;
      }
      start = end;
    });
    if (touched > 1) count++;
  }
}

// The earliest home folder in `text` from `from` on under redactHome's rules,
// the longest one where two start at the same place.
function firstHomeMatch(text: string, home: string, from: number): Match | undefined {
  let best: Match | undefined;
  for (const pattern of homePatterns(home)) {
    // With the `g` flag, `exec` starts looking at `lastIndex`.
    const regex = new RegExp(`${pattern}${NOT_LONGER}`, "g");
    regex.lastIndex = from;
    const found = regex.exec(text);
    if (!found) continue;
    const candidate = { start: found.index, end: found.index + found[0].length, becomes: PLACEHOLDER };
    if (!best || candidate.start < best.start || (candidate.start === best.start && candidate.end > best.end)) {
      best = candidate;
    }
  }
  return best;
}

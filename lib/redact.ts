// Keeps the user's home folder, macOS username and Chat Session titles out of
// recorded output (#43, #217). TrueForge titles a Session with its first user
// message. Since #122 the ungated sessions tools withhold chat titles, but
// `get_chat_turn` still shows one behind its Approval, and a script can read
// TrueForge directly, so this stays as the second line: a Record must never
// depend on the tools alone.
//
// Internal to `@forge-lab/lib` (not in `package.json` `exports`): only
// `lib/record.ts` calls this module (ADR 0005), through one ordered pipeline
// (home folder -> macOS username -> chat titles) so callers cannot drop or
// reorder a stage.
//
// A chat is any Session without the `experiment` tag, as for the sessions tools.

import { homedir, userInfo } from "node:os";
import { basename } from "node:path";
import { z } from "zod";
import { listAll, SessionListError } from "./trueforge";

// The fields read from a row of GET /sessions, checked because a renamed one
// would otherwise pass for "no titles", and a Record would go out unredacted.
// `.nullish()` accepts null or a missing field.
const SessionRow = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  title: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
  metrics: z.object({ total_turns: z.number() }).nullish(),
});
export type ChatTitle = { id: string; title: string };

// Internal options for the unified pipeline; `lib/record.ts` never exposes
// `home` or `names`, which exist only so tests can pass synthetic owner values.
// `readonly` prevents accidental mutation of caller-owned arrays.
export type RedactOptions = {
  titles: readonly ChatTitle[];
  home?: string;
  names?: readonly string[];
};

export type Redaction = { text: string; replaced: number; left: string[]; suspect: string[] };

// A title at least this long is redacted wherever it appears: it's specific
// enough not to match ordinary text. A shorter one ("test", "source") would, so
// it's redacted only where it sits in a `title` field.
const PLAIN_MIN = 12;

// How deep a title can be nested in a record: a tool result is JSON inside a
// JSON string inside the record, and promptfoo nests one level more.
const MAX_DEPTH = 4;

// The home folder becomes `/Users/<user>`: first the exact folder (whatever the
// OS calls it), then `/Users/<name>` also when a tool cut the name short (seen on
// #43: a truncated result ended mid-name). Prefixes of 4 or more characters
// count; shorter ones would match other folders.
// Kept apart so this file never spells a home path itself (scripts/hooks.ts no-home-paths).
const USERS = "/Users/";
const PLACEHOLDER = "/Users/<user>";

// Not where the pattern is only the start of a longer name. A dot counts as part
// of one only when more of the name follows it, so a sentence can end on the path.
const NOT_LONGER = "(?![A-Za-z0-9_-]|\\.+[A-Za-z0-9_-])";

// The macOS username on its own, as `ls -l` prints it for a file's owner, or in a
// folder name like `-Users-<user>--repo` (both seen on #217). It's replaced wherever
// it appears, even inside a longer word: in JSON text a line break before it reads
// `\n`, so the letter in front of a name says nothing about where the name starts.
// That can take too much (a folder `/Users/<user>s` of someone else, or a word that
// holds a short name), which is the safe side: Records are public.
const TEMP_ROOT = /\/var\/folders\/[a-zA-Z0-9_-]{2}\/[a-zA-Z0-9_-]{16,}/g;
const TEMP_MARK = "/var/folders/<tmpdir>";
const USER = "<user>";
// A tool can cut the name short. A piece this long is still specific enough to
// replace; a shorter one, or a whole name under 4 characters, would match other words.
const USER_PIECE_MIN = 8;
const USER_MIN = 4;

export async function chatTitles(): Promise<ChatTitle[]> {
  const chats = z
    .array(SessionRow)
    .parse(await listAll<unknown>("/sessions"))
    .filter((s) => !s.metadata?.experiment || s.metadata.origin !== undefined);
  const titles = chats.flatMap((s) => (s.title?.trim() ? [{ id: s.id, title: s.title }] : []));
  const missing = chats.find((s) => !s.title?.trim() && (s.metrics?.total_turns ?? 0) > 0);
  if (missing)
    throw new SessionListError(
      `GET /sessions: active Chat Session ${missing.id} has no title. Rename or delete it in TrueForge`,
    );
  return titles;
}

// Serialize once before walking so arrays and custom toJSON results have the same wire shape.
export function redactRecordValue(value: unknown, opts: RedactOptions): Redaction {
  return redactRecordText(format(value), opts);
}

// JSON.parse already validated the input, so an escape always consumes the next character.
function replaceJsonStringTokens(input: string, replace: (token: string) => string): string {
  const chunks: string[] = [];
  let from = 0;
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== '"') continue;
    const start = i;
    i++;
    while (i < input.length && input[i] !== '"') {
      i += input[i] === "\\" ? 2 : 1;
    }
    const token = input.slice(start, i + 1);
    const next = replace(token);
    if (next !== token) {
      chunks.push(input.slice(from, start), next);
      from = i + 1;
    }
  }
  chunks.push(input.slice(from));
  return chunks.join("");
}

export function redactRecordText(text: string, opts: RedactOptions): Redaction {
  const ctx = compileRedaction(opts);
  let splitTitles = 0;
  // Decode JSON string tokens (keys included) without changing the enclosing file's whitespace.
  // Nested tool results may themselves be serialized streams, so visit each complete JSON layer.
  function normalize(input: string, depth: number): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      return input;
    }
    if (typeof parsed === "object" && parsed !== null) {
      const stats = redactSplitInPlace(parsed, ctx);
      if (stats.splitReplaced) {
        input = depth === 0 ? format(parsed) : JSON.stringify(parsed);
        splitTitles += stats.titleReplaced;
      }
    }
    return replaceJsonStringTokens(input, (token) => {
      const decoded: string = JSON.parse(token);
      const nested = depth + 1 < MAX_DEPTH && /^\s*[[{"]/.test(decoded) ? normalize(decoded, depth + 1) : decoded;
      return nested !== decoded || /\\(?:u|\/)/.test(token) ? JSON.stringify(nested) : token;
    });
  }
  const result = redactTextPass(normalize(text, 0), ctx);
  return {
    ...result,
    replaced: splitTitles + result.replaced,
    left: [...new Set([...result.left, ...ctx.splitWarnings])],
  };
}

// The format every committed Record already has: two-space JSON, no trailing newline.
function format(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

type PreparedTitle = { chat: ChatTitle; forms: string[] };
type OwnerMatchers = { homeRegexes: readonly RegExp[]; userRegex: RegExp | undefined };
type CompiledRedaction = OwnerMatchers & {
  splitWarnings: Set<string>;
  markRegex: RegExp | undefined;
  // Original order for `left` and `suspect` reporting; longest-first for replacement.
  prepared: PreparedTitle[];
  ordered: PreparedTitle[];
  findHome: FindMatch | undefined;
  findUser: FindMatch | undefined;
  findTitle: FindMatch | undefined;
};

// Precompiles every pattern once per write so the split pass and text pass
// enforce the exact same owner -> title ordering without repeating work.
function compileRedaction(opts: RedactOptions): CompiledRedaction {
  const home = opts.home ?? homedir();
  const names = opts.names ?? [userInfo().username, basename(home)];

  const homeRegexes = homePatterns(home).map((pattern) => new RegExp(`${pattern}${NOT_LONGER}`, "g"));
  const userSource = userPattern(names);
  const userRegex = userSource ? new RegExp(userSource, "g") : undefined;
  const owner: OwnerMatchers = { homeRegexes, userRegex };

  const prepared = opts.titles.map((chat) => ({ chat, forms: titleForms(chat.title, owner) }));
  // Capturing group keeps matched placeholders at odd indices of `split()`,
  // so title passes never re-match a placeholder written by an earlier pass.
  const markRegex =
    prepared.length > 0
      ? new RegExp(`(${prepared.map(({ chat }) => escapeRegExp(mark(chat.id))).join("|")})`)
      : undefined;
  // One chat's title can start with another's whole title. The longer one has to
  // go first, or its tail would stay in the text.
  const ordered = [...prepared].sort((a, b) => b.chat.title.length - a.chat.title.length);

  const findHome: FindMatch | undefined =
    homeRegexes.length > 0 ? (text, from) => firstHomeMatch(text, homeRegexes, from) : undefined;
  const findUser: FindMatch | undefined = userRegex
    ? (text, from) => {
        userRegex.lastIndex = from;
        const found = userRegex.exec(text);
        return found ? { start: found.index, end: found.index + found[0].length, becomes: USER } : undefined;
      }
    : undefined;

  const titleEntries = ordered.flatMap(({ chat, forms }) =>
    forms.map((form) => ({ form, becomes: replacement(form, chat) })),
  );
  const findTitle: FindMatch | undefined =
    titleEntries.length > 0
      ? (text, from) => {
          let best: Match | undefined;
          for (const { form, becomes } of titleEntries) {
            const start = text.indexOf(form, from);
            // `<`, not `<=`: at the same place the first form wins, which is the longest title's.
            if (start !== -1 && (!best || start < best.start)) best = { start, end: start + form.length, becomes };
          }
          return best;
        }
      : undefined;

  return {
    splitWarnings: new Set(),
    homeRegexes,
    userRegex,
    markRegex,
    prepared,
    ordered,
    findHome,
    findUser,
    findTitle,
  };
}

// Replaces owner identifiers first, then every form of every chat title with a
// placeholder that keeps the Session id. `left`: ids whose exact form is still
// present (should never happen). `suspect`: ids whose long plain run is still
// present, to check by hand.
function redactTextPass(text: string, ctx: CompiledRedaction): Redaction {
  let out = redactOwnerText(text, ctx);
  let replaced = 0;
  for (const { chat, forms } of ctx.ordered) {
    for (const form of forms) {
      const next = replaceOutsideMarks(out, form, replacement(form, chat), ctx.markRegex);
      out = next.text;
      replaced += next.replaced;
    }
  }
  const plainChunks = ctx.markRegex ? out.split(ctx.markRegex).filter((_, i) => i % 2 === 0) : [out];
  const left = ctx.prepared
    .filter(
      ({ chat, forms }) =>
        forms.some((f) => plainChunks.some((chunk) => chunk.includes(f))) ||
        (isShort(chat.title) && plainChunks.some((chunk) => chunk.includes(chat.title.trim()))),
    )
    .map(({ chat }) => chat.id);
  const suspect = ctx.prepared
    .filter(({ chat: { title } }) =>
      // Also as owner redaction leaves it: a title that names the owner is no longer there as it was.
      [title, redactOwnerText(title, ctx)].some((spelled) => {
        const run = plainRun(spelled);
        return run.length >= PLAIN_MIN && plainChunks.some((chunk) => chunk.includes(run));
      }),
    )
    .map(({ chat }) => chat.id);
  return { text: out, replaced, left, suspect };
}

function replaceOutsideMarks(
  text: string,
  form: string,
  to: string,
  markRegex: RegExp | undefined,
): { text: string; replaced: number } {
  if (!markRegex) {
    const parts = text.split(form);
    return { text: parts.join(to), replaced: parts.length - 1 };
  }
  const chunks = text.split(markRegex);
  let replaced = 0;
  for (let i = 0; i < chunks.length; i += 2) {
    const chunk = chunks[i] ?? "";
    const parts = chunk.split(form);
    replaced += parts.length - 1;
    chunks[i] = parts.join(to);
  }
  return { text: chunks.join(""), replaced };
}

// Everything that names the owner of this Mac: the home folder first, since its
// placeholder covers the whole path, then the username wherever else it stands.
function redactOwnerText(text: string, owner: OwnerMatchers): string {
  let out = text.replace(TEMP_ROOT, TEMP_MARK);
  for (const regex of owner.homeRegexes) out = out.replace(regex, PLACEHOLDER);
  return owner.userRegex ? out.replace(owner.userRegex, USER) : out;
}

// `text` escaped `depth` times, as JSON writes it inside that many strings.
function escaped(text: string, depth: number): string {
  let out = text;
  for (let i = 0; i < depth; i++) out = JSON.stringify(out).slice(1, -1);
  return out;
}

// Every string to replace for one title, most escaped first, so a shorter form
// never splits a longer one. `Set` drops the repeats: a title with no quote or
// backslash reads the same at every depth. A title that names the owner is also
// looked for as owner redaction leaves it, since that runs first.
function titleForms(title: string, owner: OwnerMatchers): string[] {
  const forms: string[] = [];
  for (const spelled of new Set([title, redactOwnerText(title, owner)])) {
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

// What counts as the home folder, longest first: the exact folder, then
// `/Users/<name>` cut short to 4 or more characters. A one-character home ("/")
// would match every path, so only a real folder counts.
function homePatterns(home: string): string[] {
  const user = basename(home);
  const patterns = home.length > 1 ? [escapeRegExp(home)] : [];
  for (let k = user.length; k >= 4; k--) patterns.push(`${USERS}${escapeRegExp(user.slice(0, k))}`);
  return patterns;
}

// Every name and its shorter pieces, longest first: `a|b` in a regex takes the first that fits.
function userPattern(names: readonly string[]): string | undefined {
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Where something to redact sits in a run's joined text, and what it becomes.
type Match = { start: number; end: number; becomes: string };
// The first match at or after `from`.
type FindMatch = (text: string, from: number) => Match | undefined;
type Slot = { get: () => string; set: (text: string) => void };
type Json = Record<string, unknown>;
type SplitStats = { splitReplaced: number; titleReplaced: number };

// A streamed message arrives as many `*.delta` events, and a model can spell the
// home folder, username or a chat title across two of them (`"Users/jane"`,
// `"doe/Library"`, seen on #191). No single string holds it, so the text pass
// can't see it. This walks the tree once, joins each message's fragments field
// by field, and runs home -> username -> chat-title redaction on each run.
function redactSplitInPlace(root: unknown, ctx: CompiledRedaction): SplitStats {
  let splitReplaced = 0;
  let titleReplaced = 0;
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
      for (const run of runs.values()) {
        splitReplaced += redactRun(run, (text, from) => {
          TEMP_ROOT.lastIndex = from;
          const hit = TEMP_ROOT.exec(text);
          return hit ? { start: hit.index, end: hit.index + hit[0].length, becomes: TEMP_MARK } : undefined;
        }).split;
        if (ctx.findHome) splitReplaced += redactRun(run, ctx.findHome).split;
        if (ctx.findUser) splitReplaced += redactRun(run, ctx.findUser).split;
        if (ctx.findTitle) {
          const hit = redactRun(run, ctx.findTitle);
          splitReplaced += hit.split;
          titleReplaced += hit.total;
          if (run.length > 1) {
            const joined = run.map((slot) => slot.get()).join("");
            for (const { chat } of ctx.prepared)
              if (isShort(chat.title) && joined.includes(chat.title.trim())) ctx.splitWarnings.add(chat.id);
          }
        }
      }
    } else if (isObject(node)) {
      for (const child of Object.values(node)) visit(child);
    }
  };
  visit(root);
  return { splitReplaced, titleReplaced };
}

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
// from the fragments they sat in. `split` counts matches that spanned fragments;
// `total` counts every match replaced in the run.
function redactRun(run: Slot[], find: FindMatch): { split: number; total: number } {
  let split = 0;
  let total = 0;
  // The search goes on after each replacement, so one that happens to contain a
  // match ("title of chat" is a possible title) can't be replaced forever.
  let from = 0;
  for (;;) {
    const texts = run.map((slot) => slot.get());
    const match = find(texts.join(""), from);
    if (!match) return { split, total };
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
    total++;
    if (touched > 1) split++;
  }
}

// The earliest home folder in `text` from `from` on under the home-path rules,
// the longest one where two start at the same place.
function firstHomeMatch(text: string, regexes: readonly RegExp[], from: number): Match | undefined {
  let best: Match | undefined;
  for (const regex of regexes) {
    // With the `g` flag, `exec` starts looking at `lastIndex`.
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

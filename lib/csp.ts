// Shared HTML/CSP helpers for both the chat app (`app/vite.config.ts`) and TrueForge's
// process guard (`harness/scripts/trueforge-guard.ts`). Both allow inline scripts by
// SHA-256 hash instead of a nonce or `'unsafe-inline'`.
//
// `harness/scripts/trueforge-guard.ts` runs on Node, so this module sticks to `node:*`
// built-ins and erasable TypeScript syntax that Node's built-in type-stripping accepts.

import { createHash } from "node:crypto";

type TagMatch = { start: number; end: number; tag: string };
type ScriptElement = { openTag: string; body: string };

export type PagePolicyOptions = {
  frameAncestors?: string;
  // `Record<string, string>` types a plain object mapping placeholder tokens to runtime values.
  replaceTokens?: Record<string, string>;
};

// Canonical 12-directive baseline CSP shared by `app/index.html` (ADR 0007) and
// TrueForge's own UI (ADR 0010). `as const` freezes the tuple as readonly string literals.
const BASELINE_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self' data: https://fonts.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "frame-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
] as const;

// ASCII-only lowercasing keeps every index 1:1 with `html`: `String.prototype.toLowerCase`
// can expand characters such as `İ` into two UTF-16 code units, shifting later slices.
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

// Finds the closing `>` of an opening HTML tag while ignoring `>` inside quoted attribute values.
function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

// Walks `<tagName ...>` opening tags outside HTML comments, yielding exact byte offsets.
function scanTags(html: string, tagName: string): TagMatch[] {
  const lower = asciiLower(html);
  const needle = `<${asciiLower(tagName)}`;
  const matches: TagMatch[] = [];
  let pos = 0;
  while (pos < html.length) {
    const commentStart = lower.indexOf("<!--", pos);
    const tagStart = lower.indexOf(needle, pos);
    if (tagStart === -1) break;
    if (commentStart !== -1 && commentStart < tagStart) {
      const commentEnd = html.indexOf("-->", commentStart + 4);
      if (commentEnd === -1) break;
      pos = commentEnd + 3;
      continue;
    }
    const afterName = lower[tagStart + needle.length];
    // Require a tag-name boundary (`>`, whitespace, or `/`), not a prefix like `<scripted>`.
    if (
      afterName !== ">" &&
      afterName !== " " &&
      afterName !== "\t" &&
      afterName !== "\n" &&
      afterName !== "\r" &&
      afterName !== "/"
    ) {
      pos = tagStart + needle.length;
      continue;
    }
    const tagEnd = findTagEnd(html, tagStart + needle.length);
    if (tagEnd === -1) break;
    matches.push({ start: tagStart, end: tagEnd, tag: html.slice(tagStart, tagEnd + 1) });
    pos = tagEnd + 1;
  }
  return matches;
}

// Checks whether an opening tag declares `attrName` as an attribute (ignoring quoted values
// so `data-x=" src=1"` or `data-src="..."` is not mistaken for `src`).
function hasAttribute(openTag: string, attrName: string): boolean {
  const target = asciiLower(attrName);
  let i = openTag.indexOf(" ");
  const tab = openTag.indexOf("\t");
  const nl = openTag.indexOf("\n");
  const cr = openTag.indexOf("\r");
  for (const idx of [tab, nl, cr]) {
    if (idx !== -1 && (i === -1 || idx < i)) i = idx;
  }
  if (i === -1) return false;

  const end = openTag.length - 1;
  while (i < end) {
    while (i < end && /[\s/]/.test(openTag[i] ?? "")) i++;
    const nameStart = i;
    while (i < end && !/[\s=/>]/.test(openTag[i] ?? "")) i++;
    const name = asciiLower(openTag.slice(nameStart, i));
    while (i < end && /\s/.test(openTag[i] ?? "")) i++;
    if (openTag[i] === "=") {
      i++;
      while (i < end && /\s/.test(openTag[i] ?? "")) i++;
      const quote = openTag[i];
      if (quote === '"' || quote === "'") {
        i++;
        while (i < end && openTag[i] !== quote) i++;
        if (i < end) i++;
      } else {
        while (i < end && !/[\s>]/.test(openTag[i] ?? "")) i++;
      }
    }
    if (name === target) return true;
  }
  return false;
}

// Scans `<script ...>...</script>` elements outside HTML comments, preserving each
// inline body's exact bytes (the browser hashes what sits between the tags verbatim).
function scriptElements(html: string): ScriptElement[] {
  const lower = asciiLower(html);
  const out: ScriptElement[] = [];
  let minPos = 0;
  for (const { start, end, tag } of scanTags(html, "script")) {
    // Skip any `<script>` substring that appeared inside an earlier script's body.
    if (start < minPos) continue;
    const closeStart = lower.indexOf("</script", end + 1);
    if (closeStart === -1) break;
    const closeEnd = html.indexOf(">", closeStart);
    if (closeEnd === -1) break;
    out.push({ openTag: tag, body: html.slice(end + 1, closeStart) });
    minPos = closeEnd + 1;
  }
  return out;
}

function sha256Hash(body: string): string {
  return `'sha256-${createHash("sha256").update(body).digest("base64")}'`;
}

// Returns unique `'sha256-...'` tokens for every non-empty inline `<script>` (no `src`).
// `Set` deduplicates repeated scripts, and `[...hashes]` spreads it back into an array.
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  for (const { openTag, body } of scriptElements(html)) {
    if (!hasAttribute(openTag, "src") && body.length > 0) hashes.add(sha256Hash(body));
  }
  return [...hashes];
}

// Builds a complete CSP header value from the canonical baseline plus SHA-256 hashes
// of any non-empty inline scripts in `html`. Applies `replaceTokens` first so hashes
// match the rendered page the browser receives, and appends `frame-ancestors` when set.
export function buildPagePolicy(html: string, options?: PagePolicyOptions): string {
  let rendered = html;
  if (options?.replaceTokens) {
    for (const [token, value] of Object.entries(options.replaceTokens)) {
      rendered = rendered.replaceAll(token, value);
    }
  }
  const hashes = inlineScriptHashes(rendered);
  const directives: string[] = BASELINE_DIRECTIVES.map((directive) =>
    directive === "script-src 'self'" && hashes.length > 0 ? `${directive} ${hashes.join(" ")}` : directive,
  );
  const frameAncestors = options?.frameAncestors?.trim();
  if (frameAncestors) directives.push(`frame-ancestors ${frameAncestors}`);
  return directives.join("; ");
}

// Appends `inlineScriptHashes(html)` to the `script-src` directive in the page's CSP
// `<meta>` tag. Unlike a nonce, a hash isn't inherited by dynamic `import()`, so a
// single policy blocks both injected inline scripts and imports from other servers.
export function injectScriptHashes(html: string): string {
  const hashes = inlineScriptHashes(html);
  if (hashes.length === 0) return html;

  for (const { start, end, tag } of scanTags(html, "meta")) {
    if (!/\bhttp-equiv\s*=\s*["']Content-Security-Policy["']/i.test(tag)) continue;
    // The replacer callback receives the regex capture groups; `??` picks whichever
    // quote branch (double or single) matched the `content` attribute.
    const updatedTag = tag.replace(
      /(\bcontent\s*=\s*)(?:"([^"]+)"|'([^']+)')/i,
      (match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
        const quote = doubleQuoted !== undefined ? '"' : "'";
        const content = doubleQuoted ?? singleQuoted ?? "";
        const directives = content
          .split(";")
          .map((part) => part.trim())
          .filter(Boolean);
        const idx = directives.findIndex((d) => d === "script-src" || d.startsWith("script-src "));
        if (idx === -1) return match;
        directives[idx] = `${directives[idx]} ${hashes.join(" ")}`;
        return `${prefix}${quote}${directives.join("; ")}${quote}`;
      },
    );
    if (updatedTag !== tag) return html.slice(0, start) + updatedTag + html.slice(end + 1);
  }
  throw new Error("forge-lab:csp-hashes: could not find script-src in Content-Security-Policy meta tag");
}

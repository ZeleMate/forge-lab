// The Content-Security-Policy TrueForge's own UI gets (port 8790): the chat app's
// policy (app/index.html, ADR 0007), so an answer's Mermaid image or HTML preview
// can't send the chat out from here either. It differs in two places: TrueForge's one
// inline script is allowed by its hash, since its page has no nonce to fill in, and
// `frame-ancestors` keeps other sites from framing the UI to trick a click on Approve.
// The app's second policy isn't needed here: it stops an import() that a script with a
// nonce makes, and a hash isn't passed on to an import.

import { createHash } from "node:crypto";

// TrueForge puts its base path into the page when it starts; without PUBLIC_BASE_URL it's "/".
const BASE_PATH_TOKEN = "%%TRUEFORGE_BASE_PATH%%";

// Scans `<script ...>...</script>` elements without an HTML regex, preserving each
// inline body's exact bytes (the browser hashes what sits between the tags verbatim).
export function scriptElements(html: string): { openTag: string; body: string }[] {
  const lower = html.toLowerCase();
  const out: { openTag: string; body: string }[] = [];
  let pos = 0;
  while (true) {
    const start = lower.indexOf("<script", pos);
    if (start === -1) break;
    const next = lower[start + 7];
    // Must end the tag name (`>` or whitespace), not a prefix like `<scripted>`.
    if (next !== ">" && next !== " " && next !== "\t" && next !== "\n" && next !== "\r" && next !== "/") {
      pos = start + 7;
      continue;
    }
    const openEnd = html.indexOf(">", start);
    if (openEnd === -1) break;
    const closeStart = lower.indexOf("</script", openEnd + 1);
    if (closeStart === -1) break;
    const closeEnd = html.indexOf(">", closeStart);
    if (closeEnd === -1) break;
    out.push({ openTag: html.slice(start, openEnd + 1), body: html.slice(openEnd + 1, closeStart) });
    pos = closeEnd + 1;
  }
  return out;
}

export function pagePolicy(indexHtml: string): string {
  const html = indexHtml.replaceAll(BASE_PATH_TOKEN, "/");
  // A `<script>` with no attributes is an inline one; the browser hashes exactly what's between the tags.
  const hashes = scriptElements(html)
    .filter(({ openTag }) => openTag.toLowerCase() === "<script>")
    .map(({ body }) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
  return [
    "default-src 'self'",
    ["script-src 'self'", ...hashes].join(" "),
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
    "frame-ancestors 'self'",
  ].join("; ");
}

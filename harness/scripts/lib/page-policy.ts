// The Content-Security-Policy TrueForge's own UI gets (port 8790): the chat app's
// policy (app/index.html, ADR 0007), so an answer's Mermaid image or HTML preview
// can't send the chat out from here either. It differs in two places: TrueForge's one
// inline script is allowed by its hash, since its page has no nonce to fill in, and
// `frame-ancestors` keeps other sites from framing the UI to trick a click on Approve.

import { createHash } from "node:crypto";

// TrueForge puts its base path into the page when it starts; without PUBLIC_BASE_URL it's "/".
const BASE_PATH_TOKEN = "%%TRUEFORGE_BASE_PATH%%";

export function pagePolicy(indexHtml: string): string {
  const html = indexHtml.replaceAll(BASE_PATH_TOKEN, "/");
  // A `<script>` with no attributes is an inline one; the browser hashes exactly what's between the tags.
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, code = ""]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`,
  );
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

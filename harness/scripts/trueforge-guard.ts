// Closes TrueForge's API to web pages. TrueForge has no login and checks neither Host
// nor Origin, so a page that rebinds its host name to 127.0.0.1 could read every chat,
// run Turns, or point the model provider at its own server and get the OpenRouter key
// with the next Turn. See docs/decisions/0010-guard-in-front-of-trueforge.md.
//
//   node --import ./scripts/trueforge-guard.ts node_modules/.bin/trueforge
//
// `--import` runs this file before TrueForge, in the same process, so there's no second
// port that skips it. TrueForge's own code stays as published. It runs on Node, which
// strips TypeScript types natively.

import { readFileSync } from "node:fs";
import { type IncomingMessage, Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { buildPagePolicy } from "@forge-lab/lib/csp";
import { foreignRequest } from "@forge-lab/lib/loopback";
import { PORTS } from "@forge-lab/lib/ports";

// Matches TrueForge's own PORT parsing (blank falls back to 8790), failing closed on bad values.
function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return PORTS.trueforge;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`trueforge-guard: invalid PORT ${JSON.stringify(raw)} (expected integer 1-65535)`);
  }
  return port;
}

// Fail fast if PORT is already invalid; re-read per event so `trueforge --port <n>` is guarded too.
parsePort(process.env.PORT);

// TrueForge substitutes `%%TRUEFORGE_BASE_PATH%%` with "/" at runtime (when PUBLIC_BASE_URL
// is unset), and `frame-ancestors 'self'` stops other sites from framing the UI (ADR 0010).
const BASE_PATH_TOKEN = "%%TRUEFORGE_BASE_PATH%%";
const INDEX_HTML = join(import.meta.dirname, "../node_modules/@truefoundry/trueforge/dist/_frontend/index.html");
const POLICY = buildPagePolicy(readFileSync(INDEX_HTML, "utf8"), {
  frameAncestors: "'self'",
  replaceTokens: { [BASE_PATH_TOKEN]: "/" },
});

// Node hands every request to its server as an event, so all of them pass through here.
// Only TrueForge's port is checked: the sandbox's network proxy is an HTTP server in this
// process too, and its requests rightly name other hosts.
const emit = Server.prototype.emit;
Server.prototype.emit = function guardedEmit(this: Server, event: string | symbol, ...args: unknown[]): boolean {
  const pass = () => Reflect.apply(emit, this, [event, ...args]) as boolean;
  if (
    event !== "request" &&
    event !== "checkContinue" &&
    event !== "checkExpectation" &&
    event !== "upgrade" &&
    event !== "connect"
  ) {
    return pass();
  }
  const port = parsePort(process.env.PORT);
  const address = this.address();
  if (typeof address !== "object" || address?.port !== port) return pass();
  // TrueForge's own UI, and the chat app, whose dev server passes the browser's Origin on.
  const pagePorts = [port, PORTS.vite];
  switch (event) {
    case "request":
    case "checkContinue":
    case "checkExpectation": {
      const [req, res] = args as [IncomingMessage, ServerResponse];
      const refused = foreignRequest({ host: req.headers.host, origin: req.headers.origin }, port, pagePorts);
      if (refused) {
        res.writeHead(403, { "content-type": "text/plain", connection: "close" }).end(`Refused: ${refused}\n`);
        return true;
      }
      res.setHeader("Content-Security-Policy", POLICY);
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
      return pass();
    }
    // These carry a bare socket instead of a response, so a refusal just closes it.
    case "upgrade":
    case "connect": {
      const [req, socket] = args as [IncomingMessage, Duplex];
      if (!foreignRequest({ host: req.headers.host, origin: req.headers.origin }, port, pagePorts)) return pass();
      socket.destroy();
      return true;
    }
  }
};

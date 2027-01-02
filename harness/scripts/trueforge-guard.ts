// Closes TrueForge's API to web pages. TrueForge has no login and checks neither Host
// nor Origin, so a page that rebinds its host name to 127.0.0.1 could read every chat,
// run Turns, or point the model provider at its own server and get the OpenRouter key
// with the next Turn. See docs/decisions/0010-guard-in-front-of-trueforge.md.
//
//   node --import ./scripts/trueforge-guard.ts node_modules/.bin/trueforge
//
// It also turns away an Approval that would outlast its call, for the `sessions` tools
// (lib/approval-policy.ts).
//
// `--import` runs this file before TrueForge, in the same process, so there's no second
// port that skips it. TrueForge's own code stays as published. It runs on Node, which
// strips the types itself; hence the `.ts` in the relative import.

import { readFileSync } from "node:fs";
import { type IncomingMessage, Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { foreignRequest } from "@forge-lab/lib/loopback";
import { PORTS } from "@forge-lab/lib/ports";
import { MAX_EVENTS_BYTES, mayPostEvents, refusedEvents } from "./lib/approval-policy.ts";
import { pagePolicy } from "./lib/page-policy.ts";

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

const INDEX_HTML = join(import.meta.dirname, "../node_modules/@truefoundry/trueforge/dist/_frontend/index.html");
const POLICY = pagePolicy(readFileSync(INDEX_HTML, "utf8"));

// The port each server listens on. `address()` is null once `close()` is called, yet a closing
// server still answers on open connections, for up to 30 s in TrueForge's shutdown. A WeakMap
// holds its keys without keeping them alive, so a server that's gone takes its entry along.
const listeningPort = new WeakMap<Server, number>();

function refuse(res: ServerResponse, status: number, reason: string): void {
  res.writeHead(status, { "content-type": "text/plain", connection: "close" }).end(`Refused: ${reason}\n`);
}

// Reads the whole body, then hands the request on with the body back in place, or refuses it.
function checkEvents(req: IncomingMessage, res: ServerResponse, pass: () => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  const onReadable = () => {
    // `read()` returns null when nothing more is buffered for now.
    for (let chunk: Buffer | null = req.read(); chunk !== null; chunk = req.read()) {
      size += chunk.length;
      if (size > MAX_EVENTS_BYTES) {
        req.off("readable", onReadable);
        req.resume(); // throws the rest away, so the client gets to read the answer
        return refuse(res, 413, `the body is over ${MAX_EVENTS_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
    if (!req.complete) return; // more is on its way
    req.off("readable", onReadable);
    const body = Buffer.concat(chunks);
    const refused = refusedEvents(body);
    if (refused) return refuse(res, refused.status, refused.reason);
    // TrueForge's HTTP adapter (@hono/node-server) won't read a stream someone has read
    // from, but takes the bytes from `rawBody`. Any other reader finds them in the stream
    // again: it hasn't ended yet, because "end" comes a tick after the last read.
    Object.assign(req, { rawBody: body });
    req.unshift(body);
    pass();
  };
  req.on("readable", onReadable);
}

// Node hands every request to its server as an event, so all of them pass through here.
// Only TrueForge's port is checked: the sandbox's network proxy is an HTTP server in this
// process too, and its requests rightly name other hosts.
const emit = Server.prototype.emit;
Server.prototype.emit = function guardedEmit(this: Server, event: string | symbol, ...args: unknown[]): boolean {
  const pass = () => Reflect.apply(emit, this, [event, ...args]) as boolean;
  if (event === "listening") {
    const address = this.address();
    if (address !== null && typeof address === "object") listeningPort.set(this, address.port);
    return pass();
  }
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
  if (listeningPort.get(this) !== port) return pass();
  // TrueForge's own UI, and the chat app, whose dev server passes the browser's Origin on.
  const pagePorts = [port, PORTS.vite];
  switch (event) {
    case "request":
    case "checkContinue":
    case "checkExpectation": {
      const [req, res] = args as [IncomingMessage, ServerResponse];
      const refused = foreignRequest({ host: req.headers.host, origin: req.headers.origin }, port, pagePorts);
      if (refused) {
        refuse(res, 403, refused);
        return true;
      }
      res.setHeader("Content-Security-Policy", POLICY);
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
      if (req.method === "POST" && mayPostEvents(req.url ?? "")) {
        checkEvents(req, res, pass);
        return true;
      }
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

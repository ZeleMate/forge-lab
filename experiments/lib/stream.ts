// Reading a Turn's SSE stream on the script's own terms (Experiments 10 and 12):
// stop it part-way, as a client that drops the connection would, or give up
// after a set time on a stream the server keeps open. TrueForge sends each
// event as one SSE message whose `id` is the per-Turn sequence number and whose
// `data` is the event JSON (`turnEventSsePayload`,
// packages/trueforge/src/apis/turns.ts:387@235518c). turns.ts reads every other
// Experiment's streams through this too.

import { ORIGIN } from "@forge-lab/lib/trueforge";

// `seq` is the message's SSE id: null on 0.188's create stream, which sends none.
export type SseEvent = { seq: number | null; atMs: number; data: unknown };

// Why the reading ended: the server closed the stream, the script stopped it on
// an event, or the time ran out first.
export type SseEnd = "closed" | "stopped" | "timeout";

export type SseRead = { events: SseEvent[]; end: SseEnd };

export type SseOptions = {
  // Return true to drop the stream right after this event; later events in the same chunk are ignored.
  stopAfter?: (event: SseEvent) => boolean;
  timeoutMs?: number;
};

export type SseResponse = SseRead & { status: number; body?: string };

export type SseInit = SseOptions & {
  body?: unknown;
  headers?: Record<string, string>;
  // Aborting it fails the call, where `timeoutMs` ends the reading with what it
  // has. It also covers the wait for the response to start.
  signal?: AbortSignal;
  started?: number; // what `atMs` counts from; the request by default
  // Optional runtime seams for tests and turns.ts; default to global fetch and Date.now.
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
};

// One streaming request to TrueForge: the HTTP status, and either the error body
// or the events read. Only for Sessions the Experiment opened itself.
export async function sseRequest(method: "GET" | "POST", path: string, init: SseInit = {}): Promise<SseResponse> {
  const controller = new AbortController();
  const now = init.now ?? (() => Date.now());
  const fetchFn =
    init.fetch ?? ((input: string | URL | Request, reqInit?: RequestInit) => globalThis.fetch(input, reqInit));
  const { signal, started = now() } = init;
  const res = await fetchFn(`${ORIGIN}/api/v1${path}`, {
    method,
    headers: {
      accept: "text/event-stream",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    // `AbortSignal.any` aborts when either does.
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
  });
  if (!res.ok || !res.body)
    return { status: res.status, body: (await res.text()).slice(0, 500), events: [], end: "closed" };
  return { status: res.status, ...(await collectSse(res.body, controller, init, started, now)) };
}

// The `type` of an event read off the stream, or "" when it has none.
export function typeOf(event: SseEvent): string {
  const data = event.data;
  return typeof data === "object" && data !== null && "type" in data && typeof data.type === "string" ? data.type : "";
}

// ---------- SSE wire reader ----------

type SseMessage = {
  id: string | undefined;
  event: string | undefined;
  data: string;
};

// Splits a growing text buffer into complete SSE messages. Returns the messages
// and whatever is left over: a message can arrive split across network chunks,
// so the tail waits for the next chunk.
function parseSse(buffer: string): { messages: SseMessage[]; rest: string } {
  // A trailing \r may be the first half of a \r\n split across chunks, so it
  // waits for the next chunk rather than counting as a line end on its own.
  const held = buffer.endsWith("\r") ? "\r" : "";
  // The SSE format allows \r\n, \r or \n line ends; normalise to \n first.
  const text = (held ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, "\n");
  const blocks = text.split("\n\n");
  const rest = (blocks.pop() ?? "") + held; // the last block has no blank line after it yet
  const messages: SseMessage[] = [];
  for (const block of blocks) {
    let id: string | undefined;
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line === "" || line.startsWith(":")) continue; // a line starting with ":" is a comment (keep-alive)
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      // One optional space after the colon belongs to the syntax, not the value.
      const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length) messages.push({ id, event, data: data.join("\n") });
  }
  return { messages, rest };
}

// Reads a whole SSE response body, calling `onMessage` as each message lands.
// `for await` over an async iterable pulls chunks as the network delivers them.
async function readSse(body: ReadableStream<Uint8Array>, onMessage: (m: SseMessage) => void): Promise<void> {
  // `stream: true` keeps a multi-byte character that spans two chunks intact.
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const { messages, rest } = parseSse(buffer);
    buffer = rest;
    for (const m of messages) onMessage(m);
  }
  // A stream that ends without the final blank line still delivers its last message.
  const { messages } = parseSse(`${buffer + decoder.decode()}\n\n`);
  for (const m of messages) onMessage(m);
}

// Reads `body` until the server closes it, `stopAfter` says so, or `timeoutMs`
// passes. `controller` must be the one whose signal the request used, so
// aborting it closes the connection, not just the reading.
async function collectSse(
  body: ReadableStream<Uint8Array>,
  controller: AbortController,
  options: SseOptions,
  started: number,
  now: () => number,
): Promise<SseRead> {
  const events: SseEvent[] = [];
  let end: SseEnd = "closed";
  // `setTimeout` returns a timer handle; `clearTimeout` in `finally` stops it firing after we're done.
  const timer = options.timeoutMs
    ? setTimeout(() => {
        end = "timeout";
        controller.abort();
      }, options.timeoutMs)
    : undefined;
  try {
    await readSse(body, (m) => {
      if (controller.signal.aborted) return; // past a stop: the rest of the chunk isn't "seen"
      const event = {
        seq: m.id === undefined ? null : Number(m.id),
        atMs: now() - started,
        data: JSON.parse(m.data) as unknown,
      };
      events.push(event);
      if (options.stopAfter?.(event)) {
        end = "stopped";
        controller.abort();
      }
    });
  } catch (error) {
    // Aborting makes the pending read reject; that's our own stop, not a failure.
    // Any other failure aborts the underlying stream so the connection doesn't hang open.
    if (!controller.signal.aborted) {
      controller.abort();
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
  return { events, end };
}

import { describe, expect, test } from "bun:test";
import { sseRequest, typeOf } from "./stream";

// A fake fetch that replies with `chunks` as an SSE stream and either closes or
// stays open until the request's signal aborts, like a server's SSE stream.
function streamFetch(chunks: (string | Uint8Array)[], stayOpen = false) {
  let signal: AbortSignal | null | undefined;
  const encoder = new TextEncoder();
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        if (!stayOpen) c.close();
        // An aborted fetch errors its body; this does the same for the fake one.
        init?.signal?.addEventListener("abort", () =>
          c.error(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
        );
      },
    });
    return new Response(body);
  };
  return { fetch, aborted: () => signal?.aborted ?? false };
}

const msg = (seq: number, type: string) => `id: ${seq}\ndata: ${JSON.stringify({ type })}\n\n`;

describe("sseRequest", () => {
  test("reads to the end when the server closes the stream", async () => {
    const { fetch } = streamFetch([msg(1, "turn.created"), msg(2, "turn.done")]);
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch });
    expect(res.status).toBe(200);
    expect(res.end).toBe("closed");
    expect(res.events.map((e) => [e.seq, typeOf(e)])).toEqual([
      [1, "turn.created"],
      [2, "turn.done"],
    ]);
  });

  test("stops right after the chosen event, ignores the rest of the chunk and aborts the fetch", async () => {
    const { fetch, aborted } = streamFetch([msg(1, "a") + msg(2, "b") + msg(3, "c")], true);
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", {
      fetch,
      stopAfter: (e) => e.seq === 2,
    });
    expect(res.end).toBe("stopped");
    expect(res.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(aborted()).toBe(true);
  });

  // What 0.188's create stream sends. `Number(undefined)` is NaN, which no `??` catches.
  test("reads a message without an id as null", async () => {
    const { fetch } = streamFetch(['data: {"type":"turn.created"}\n\n']);
    const res = await sseRequest("POST", "/sessions/s1/turns", { fetch });
    expect(res.events.map((e) => e.seq)).toEqual([null]);
  });

  test("gives up on a stream that stays open", async () => {
    const { fetch, aborted } = streamFetch([], true);
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch, timeoutMs: 20 });
    expect(res).toEqual({ status: 200, events: [], end: "timeout" });
    expect(aborted()).toBe(true);
  });

  test("aborts the underlying stream and rethrows when stopAfter fails", async () => {
    const { fetch, aborted } = streamFetch([msg(1, "a")], true);
    const reading = sseRequest("GET", "/sessions/s1/turns/t1/subscribe", {
      fetch,
      stopAfter: () => {
        throw new Error("bad event");
      },
    });
    await expect(reading).rejects.toThrow("bad event");
    expect(aborted()).toBe(true);
  });

  test("rejects when the caller's external signal aborts mid-stream", async () => {
    const caller = new AbortController();
    const { fetch } = streamFetch([msg(1, "turn.created")], true);
    const req = sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch, signal: caller.signal });
    setTimeout(() => caller.abort(new Error("caller timed out")), 10);
    await expect(req).rejects.toThrow("caller timed out");
  });

  test("returns the HTTP status and truncated body on non-OK responses", async () => {
    const fetch = async () => new Response("x".repeat(600), { status: 400 });
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch });
    expect(res.status).toBe(400);
    expect(res.body).toHaveLength(500);
    expect(res.events).toEqual([]);
    expect(res.end).toBe("closed");
  });

  test("joins multi-line data, skips comments and accepts \\r\\n", async () => {
    const { fetch } = streamFetch([': keep-alive\r\n\r\nevent: x\r\ndata: {\r\ndata: "a": 1\r\ndata: }\r\n\r\n']);
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch });
    expect(res.events.map((e) => [e.seq, e.data])).toEqual([[null, { a: 1 }]]);
  });

  test("a \\r\\n split between chunks is one line end, not a blank line", async () => {
    const { fetch } = streamFetch(["id: 1\r", '\ndata: {"type":"x"}\r\n\r\n']);
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch });
    // If the trailing \r had flushed the block, id: 1 would have been lost and seq would be null.
    expect(res.events.map((e) => [e.seq, e.data])).toEqual([[1, { type: "x" }]]);
  });

  test("reassembles split messages, multi-byte UTF-8 and a trailing message without a final blank line", async () => {
    const bytes = new TextEncoder().encode('id: 1\ndata: "é"\n\nid: 2\ndata: "z"');
    // Cut inside the two-byte "é" and inside the second message; no trailing \n\n.
    const cuts = [0, 14, 20, bytes.length];
    const chunks: Uint8Array[] = [];
    for (let i = 1; i < cuts.length; i++) chunks.push(bytes.slice(cuts[i - 1], cuts[i]));
    const { fetch } = streamFetch(chunks);
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { fetch });
    expect(res.events.map((e) => [e.seq, e.data])).toEqual([
      [1, "é"],
      [2, "z"],
    ]);
  });
});

import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { collectSse, sseRequest, typeOf } from "./stream";

// A body that sends `chunks` and then either closes or stays open until aborted,
// like a server's SSE stream.
function body(chunks: string[], controller: AbortController, stayOpen = false): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(encoder.encode(chunk));
      if (!stayOpen) c.close();
      // An aborted fetch errors its body; this does the same for the fake one.
      controller.signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
    },
  });
}

const msg = (seq: number, type: string) => `id: ${seq}\ndata: ${JSON.stringify({ type })}\n\n`;

describe("collectSse", () => {
  test("reads to the end when the server closes the stream", async () => {
    const controller = new AbortController();
    const read = await collectSse(body([msg(1, "turn.created"), msg(2, "turn.done")], controller), controller);
    expect(read.end).toBe("closed");
    expect(read.events.map((e) => [e.seq, typeOf(e)])).toEqual([
      [1, "turn.created"],
      [2, "turn.done"],
    ]);
  });

  test("stops right after the chosen event and ignores the rest of the chunk", async () => {
    const controller = new AbortController();
    const read = await collectSse(body([msg(1, "a") + msg(2, "b") + msg(3, "c")], controller, true), controller, {
      stopAfter: (e) => e.seq === 2,
    });
    expect(read.end).toBe("stopped");
    expect(read.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(controller.signal.aborted).toBe(true);
  });

  // What 0.188's create stream sends. `Number(undefined)` is NaN, which no `??` catches.
  test("reads a message without an id as null", async () => {
    const controller = new AbortController();
    const read = await collectSse(body(['data: {"type":"turn.created"}\n\n'], controller), controller);
    expect(read.events.map((e) => e.seq)).toEqual([null]);
  });

  test("gives up on a stream that stays open", async () => {
    const controller = new AbortController();
    const read = await collectSse(body([], controller, true), controller, { timeoutMs: 20 });
    expect(read).toEqual({ events: [], end: "timeout" });
  });

  test("aborts the underlying stream and rethrows when stopAfter fails", async () => {
    const controller = new AbortController();
    const reading = collectSse(body([msg(1, "a")], controller, true), controller, {
      stopAfter: () => {
        throw new Error("bad event");
      },
    });
    await expect(reading).rejects.toThrow("bad event");
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("sseRequest", () => {
  const fetchSpy = spyOn(globalThis, "fetch");
  afterEach(() => fetchSpy.mockReset());
  afterAll(() => fetchSpy.mockRestore());

  const stubFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
    fetchSpy.mockImplementation(Object.assign(fn, { preconnect: () => {} }));

  test("rejects when the caller's external signal aborts mid-stream", async () => {
    const caller = new AbortController();
    stubFetch(async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(msg(1, "turn.created")));
          init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
        },
      });
      return new Response(stream);
    });
    const req = sseRequest("GET", "/sessions/s1/turns/t1/subscribe", { signal: caller.signal });
    setTimeout(() => caller.abort(new Error("caller timed out")), 10);
    await expect(req).rejects.toThrow("caller timed out");
  });

  test("returns the HTTP status and truncated body on non-OK responses", async () => {
    stubFetch(async () => new Response("x".repeat(600), { status: 400 }));
    const res = await sseRequest("GET", "/sessions/s1/turns/t1/subscribe");
    expect(res.status).toBe(400);
    expect(res.body).toHaveLength(500);
    expect(res.events).toEqual([]);
    expect(res.end).toBe("closed");
  });
});

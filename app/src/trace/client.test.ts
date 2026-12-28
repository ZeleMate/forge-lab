// Tests the trace client's pagination, error propagation and abort handling through its
// injectable `fetch` seam, with no `window` global and no monkey-patching `globalThis.fetch`.

import { describe, expect, test } from "bun:test";
import { createTraceClient, type Fetch } from "./client";

const ORIGIN = "http://trace.test";
const CREATED_AT = "2026-11-08T10:00:00.000Z";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Records every requested URL so tests can assert the query parameters the SDK sent.
function stubFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const urls: URL[] = [];
  const fetch: Fetch = async (input, init) => {
    if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    urls.push(url);
    return handler(url, init);
  };
  return { fetch, urls };
}

describe("createTraceClient", () => {
  test("findAgentId walks pages until it finds the named Agent and stops early", async () => {
    const pages: Record<string, unknown> = {
      "": {
        data: [{ id: "ag-1", name: "other" }],
        pagination: { limit: 100, next_page_token: "p2" },
      },
      p2: {
        data: [{ id: "ag-2", name: "cartographer" }],
        pagination: { limit: 100, next_page_token: "p3" },
      },
      p3: {
        data: [{ id: "ag-3", name: "never-fetched" }],
        pagination: { limit: 100 },
      },
    };
    const { fetch, urls } = stubFetch((url) => {
      expect(url.pathname).toBe("/api/v1/agents");
      expect(url.searchParams.get("limit")).toBe("100");
      return jsonResponse(pages[url.searchParams.get("page_token") ?? ""]);
    });

    const client = createTraceClient(ORIGIN, { fetch });
    expect(await client.findAgentId("cartographer")).toBe("ag-2");
    // Stopped on page 2 as soon as the Agent matched; page 3 was never requested.
    expect(urls.map((u) => u.searchParams.get("page_token"))).toEqual([null, "p2"]);
  });

  test("findAgentId returns undefined once every page is exhausted", async () => {
    const { fetch, urls } = stubFetch((url) => {
      const token = url.searchParams.get("page_token");
      return token === null
        ? jsonResponse({ data: [{ id: "ag-1", name: "a" }], pagination: { limit: 100, next_page_token: "p2" } })
        : jsonResponse({ data: [{ id: "ag-2", name: "b" }], pagination: { limit: 100 } });
    });

    const client = createTraceClient(ORIGIN, { fetch });
    expect(await client.findAgentId("cartographer")).toBeUndefined();
    expect(urls).toHaveLength(2);
  });

  test("listTurns walks every page at limit 25 and parses snake_case into SDK Turns", async () => {
    const { fetch, urls } = stubFetch((url) => {
      expect(url.pathname).toBe("/api/v1/sessions/sess-1/turns");
      expect(url.searchParams.get("limit")).toBe("25");
      const token = url.searchParams.get("page_token");
      if (token === null) {
        return jsonResponse({
          data: [
            {
              id: "t-1",
              session_id: "sess-1",
              previous_turn_id: null,
              created_at: CREATED_AT,
              state: { status: "done", completed_at: CREATED_AT, output: null, required_actions: [] },
            },
          ],
          pagination: { limit: 25, next_page_token: "tok-2" },
        });
      }
      expect(token).toBe("tok-2");
      return jsonResponse({
        data: [
          {
            id: "t-2",
            session_id: "sess-1",
            previous_turn_id: "t-1",
            created_at: CREATED_AT,
            state: { status: "paused" },
          },
        ],
        pagination: { limit: 25 },
      });
    });

    const client = createTraceClient(ORIGIN, { fetch });
    const turns = await client.listTurns("sess-1", new AbortController().signal);
    expect(urls).toHaveLength(2);
    expect(turns.map((t) => ({ id: t.id, previousTurnId: t.previousTurnId, status: t.state.status }))).toEqual([
      { id: "t-1", previousTurnId: null, status: "done" },
      { id: "t-2", previousTurnId: "t-1", status: "paused" },
    ]);
  });

  test("listTurnEvents walks every page in ascending order at limit 100", async () => {
    const { fetch, urls } = stubFetch((url) => {
      expect(url.pathname).toBe("/api/v1/sessions/sess-1/turns/t-1/events");
      expect(url.searchParams.get("limit")).toBe("100");
      expect(url.searchParams.get("order")).toBe("asc");
      const token = url.searchParams.get("page_token");
      if (token === null) {
        return jsonResponse({
          data: [
            {
              type: "turn.created",
              id: "e-1",
              created_at: CREATED_AT,
              turn_id: "t-1",
              previous_turn_id: null,
              thread_id: null,
              state: { status: "running" },
            },
          ],
          pagination: { limit: 100, next_page_token: "ev-2" },
        });
      }
      expect(token).toBe("ev-2");
      return jsonResponse({
        data: [
          {
            type: "turn.done",
            id: "e-2",
            created_at: CREATED_AT,
            thread_id: null,
            state: { status: "done", completed_at: CREATED_AT, output: null, required_actions: [] },
          },
        ],
        pagination: { limit: 100 },
      });
    });

    const client = createTraceClient(ORIGIN, { fetch });
    const events = await client.listTurnEvents("sess-1", "t-1", new AbortController().signal);
    expect(urls).toHaveLength(2);
    expect(events.map((e) => [e.id, e.type])).toEqual([
      ["e-1", "turn.created"],
      ["e-2", "turn.done"],
    ]);
  });

  test("surfaces HTTP errors and respects AbortSignal", async () => {
    const { fetch } = stubFetch(() => jsonResponse({ message: "boom" }, 500));
    const client = createTraceClient(ORIGIN, { fetch });
    await expect(client.listTurns("sess-1")).rejects.toThrow();

    const controller = new AbortController();
    controller.abort();
    await expect(client.listTurnEvents("sess-1", "t-1", controller.signal)).rejects.toThrow();
  });
});

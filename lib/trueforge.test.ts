// Tests for `@forge-lab/lib/trueforge` using injected `fetch`, `sleep` and `now`
// through `createTrueForgeClient`, so no TrueForge server or global spy is needed.
import { expect, test } from "bun:test";
import { TRUEFORGE_ORIGIN } from "./ports";
import {
  allEvents,
  api,
  createTrueForgeClient,
  type FetchFn,
  HttpError,
  onModel,
  onSmokeModel,
  request,
  SMOKE_MODEL,
  summarise,
  type Turn,
} from "./trueforge";

type RecordedCall = { url: string; init?: RequestInit };

// Minimal scriptable `fetch` adapter: pops the next responder or runs one handler,
// and records every call for assertions.
function createFakeFetch(responders: ((url: string, init?: RequestInit) => Response | Promise<Response>)[]) {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetch: FetchFn = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    const handler = responders[index++];
    if (!handler) throw new Error(`unexpected fetch #${index}: ${init?.method ?? "GET"} ${url}`);
    return handler(url, init);
  };
  return { fetch, calls };
}

// Deterministic fake clock + sleep: each `sleep(ms)` advances `clock` instead of waiting.
function createFakeClock(start = 1_000) {
  let time = start;
  const sleeps: number[] = [];
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

test("openInlineExperimentSession posts the spec inline, tagged as an Experiment Session", async () => {
  const { fetch, calls } = createFakeFetch([() => Response.json({ data: { id: "sess_1" } }, { status: 201 })]);
  const client = createTrueForgeClient({ fetch });
  const spec = { model: { name: "openrouter/glm-5-3-flash" }, instructions: "x" };

  const id = await client.openInlineExperimentSession(spec, "smoke-mcp-source");

  expect(id).toBe("sess_1");
  expect(client.origin).toBe(TRUEFORGE_ORIGIN);
  expect(calls[0]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/sessions`);
  expect(calls[0]?.init?.method).toBe("POST");
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    agent: { spec },
    metadata: { experiment: "smoke-mcp-source", depth: "0" },
  });
});

test("openExperimentSession names the Agent and sends the root tags byte for byte", async () => {
  const { fetch, calls } = createFakeFetch([() => Response.json({ data: { id: "sess_2" } }, { status: 201 })]);
  const client = createTrueForgeClient({ fetch });

  expect(await client.openExperimentSession("cartographer", "smoke")).toBe("sess_2");
  // The raw body, not a parsed copy, so a change in key order shows up too.
  expect(String(calls[0]?.init?.body)).toBe(
    '{"agent":{"name":"cartographer"},"metadata":{"experiment":"smoke","depth":"0"}}',
  );
});

test("an HTTP error throws instead of returning an id", async () => {
  const { fetch } = createFakeFetch([() => new Response("bad spec", { status: 400 })]);
  const client = createTrueForgeClient({ fetch });
  await expect(client.openInlineExperimentSession({}, "x")).rejects.toThrow("HTTP 400");
});

test("onSmokeModel swaps the model and drops reasoning_effort on a copy", () => {
  const manifest = {
    model: { name: "opus", params: { reasoning_effort: "medium", max_tokens: 10 } },
    instructions: "x",
  };
  expect(onSmokeModel(manifest).model).toEqual({ type: "fixed", name: SMOKE_MODEL, params: { max_tokens: 10 } });
  expect(onSmokeModel(manifest)).toHaveProperty("instructions", "x");
  expect(manifest.model.name).toBe("opus");
});

test("onModel turns a 0.188 `auto` spec into a fixed one, and keeps a fixed one's params", () => {
  const auto = { model: { type: "auto", candidate_models: ["a", "b", "c", "d"] }, instructions: "x" };
  expect(onModel(auto, "openrouter/opus-5-5").model).toEqual({ type: "fixed", name: "openrouter/opus-5-5" });
  const fixed = { model: { type: "fixed", name: "opus", params: { max_tokens: 10 } } };
  expect(onModel(fixed, "other").model).toEqual({ type: "fixed", name: "other", params: { max_tokens: 10 } });
});

test("serverVersion handles valid version, missing version, HTTP 500, HTML and network failure", async () => {
  const customOrigin = "http://127.0.0.1:9999";
  const { fetch, calls } = createFakeFetch([
    () => Response.json({ version: "0.188.0" }),
    () => Response.json({}),
    () => new Response("internal error", { status: 500 }),
    // Another program on the port, answering with its own page.
    () => new Response("<!doctype html>"),
    () => Promise.reject(new TypeError("Unable to connect")),
  ]);
  const client = createTrueForgeClient({ origin: customOrigin, fetch });

  expect(client.origin).toBe(customOrigin);
  expect(await client.serverVersion()).toBe("0.188.0");
  expect(await client.serverVersion()).toBe("?");
  expect(await client.serverVersion()).toBe("unreachable");
  expect(await client.serverVersion()).toBe("unreachable");
  expect(await client.serverVersion()).toBe("unreachable");

  // One that never answers is cut off: every call hits `/healthz` with a timeout.
  expect(calls).toHaveLength(5);
  for (const call of calls) {
    expect(call.url).toBe(`${customOrigin}/healthz`);
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);
  }
});

test("listAll follows pages, uses endpoint page-size limits and refuses a full page without pagination", async () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => i);
  const { fetch, calls } = createFakeFetch([
    () => Response.json({ data: rows(25), pagination: { limit: 25, next_page_token: "p2" } }),
    () => Response.json({ data: rows(3), pagination: { limit: 25 } }),
    () => Response.json({ data: rows(25) }),
    () => Response.json({ data: rows(2) }),
    () => Response.json({ data: [{ id: "a1" }], pagination: {} }),
    () => Response.json({ data: [{ id: "t1" }], pagination: {} }),
  ]);
  const client = createTrueForgeClient({ fetch });

  expect(await client.listAll<number>("/sessions")).toHaveLength(28);
  expect(calls[0]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/sessions?limit=25`);
  expect(calls[1]?.url).toContain("limit=25");
  expect(calls[1]?.url).toContain("page_token=p2");

  await expect(client.listAll("/sessions")).rejects.toThrow("invalid pagination");
  // Even a short Session page needs the pinned envelope.
  await expect(client.listAll<number>("/sessions")).rejects.toThrow("invalid pagination");

  // Agents use the 100-item limit; existing query params stay joined with `&`.
  expect(await client.listAll<{ id: string }>("/agents")).toEqual([{ id: "a1" }]);
  expect(calls[4]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/agents?limit=100`);

  expect(await client.listAll<{ id: string }>("/sessions/s1/turns?order=asc")).toEqual([{ id: "t1" }]);
  expect(calls[5]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns?order=asc&limit=25`);
});

test("findAgent searches across multiple pages and returns undefined when absent", async () => {
  const page1 = [{ id: "a1", name: "other", manifest: {} }];
  const page2 = [{ id: "a2", name: "cartographer", description: "maps", manifest: { model: { name: "opus" } } }];
  const { fetch, calls } = createFakeFetch([
    () => Response.json({ data: page1, pagination: { next_page_token: "next" } }),
    () => Response.json({ data: page2, pagination: {} }),
    () => Response.json({ data: page1, pagination: {} }),
  ]);
  const client = createTrueForgeClient({ fetch });

  expect(await client.findAgent("cartographer")).toEqual(page2[0]);
  expect(calls[1]?.url).toContain("page_token=next");
  expect(await client.findAgent("missing")).toBeUndefined();
});

test("upsertAgent POSTs with name when absent and PUTs without name when present", async () => {
  const manifest = { model: { type: "fixed", name: "openrouter/opus-5-5" } };
  const { fetch, calls } = createFakeFetch([
    // First upsert: not found -> POST /agents with `name`
    () => Response.json({ data: [], pagination: {} }),
    () => Response.json({ data: { id: "a1" } }, { status: 201 }),
    // Second upsert: found -> PUT /agents/a1 omitting `name`
    () => Response.json({ data: [{ id: "a1", name: "cartographer", manifest: {} }], pagination: {} }),
    () => Response.json({ data: { id: "a1" } }),
  ]);
  const client = createTrueForgeClient({ fetch });

  expect(await client.upsertAgent("cartographer", "v1", manifest)).toBe("cartographer");
  expect(calls[1]?.init?.method).toBe("POST");
  expect(calls[1]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/agents`);
  expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ name: "cartographer", description: "v1", manifest });

  expect(await client.upsertAgent("cartographer", "v2", manifest)).toBe("cartographer");
  expect(calls[3]?.init?.method).toBe("PUT");
  expect(calls[3]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/agents/a1`);
  const updateBody = JSON.parse(String(calls[3]?.init?.body)) as Record<string, unknown>;
  expect(updateBody).toEqual({ description: "v2", manifest });
  expect(updateBody).not.toHaveProperty("name");
});

test("waitTurn polls across running -> done and running -> paused using fake sleep and clock", async () => {
  const runningTurn: Turn = { id: "t1", state: { status: "running" } };
  const doneTurn: Turn = { id: "t1", state: { status: "done" } };
  const pausedTurn: Turn = { id: "t2", state: { status: "paused" } };

  const clock = createFakeClock(10_000);
  const { fetch, calls } = createFakeFetch([
    () => Response.json({ data: runningTurn }),
    () => Response.json({ data: runningTurn }),
    () => Response.json({ data: doneTurn }),
    () => Response.json({ data: { id: "t2", state: { status: "running" } } }),
    () => Response.json({ data: pausedTurn }),
  ]);
  const client = createTrueForgeClient({ fetch, sleep: clock.sleep, now: clock.now });

  expect(await client.waitTurn("s1", "t1")).toEqual(doneTurn);
  expect(clock.sleeps).toEqual([2_000, 2_000]);

  expect(await client.waitTurn("s1", "t2")).toEqual(pausedTurn);
  expect(clock.sleeps).toEqual([2_000, 2_000, 2_000]);
  expect(calls.map((c) => c.url)).toEqual([
    `${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns/t1`,
    `${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns/t1`,
    `${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns/t1`,
    `${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns/t2`,
    `${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns/t2`,
  ]);
});

test("waitTurn throws on timeout without real waiting", async () => {
  const clock = createFakeClock(500);
  const fetch: FetchFn = async () => Response.json({ data: { id: "t_slow", state: { status: "running" } } });
  const client = createTrueForgeClient({ fetch, sleep: clock.sleep, now: clock.now });

  await expect(client.waitTurn("s1", "t_slow", 5_000)).rejects.toThrow("turn t_slow still running after 5000 ms");
  // Polled at t=500 (sleep 2000 -> 2500), t=2500 (sleep 2000 -> 4500), t=4500 (sleep 2000 -> 6500), then timed out.
  expect(clock.sleeps).toEqual([2_000, 2_000, 2_000]);
});

test("runTurn creates a Turn, polls to completion and reports wallMs from injected clock", async () => {
  const clock = createFakeClock(1_000);
  const { fetch, calls } = createFakeFetch([
    () => {
      clock.advance(150);
      return Response.json({ data: { id: "t9", state: { status: "running" } } }, { status: 201 });
    },
    () => {
      clock.advance(50);
      return Response.json({ data: { id: "t9", state: { status: "running" } } });
    },
    () => {
      clock.advance(200);
      return Response.json({ data: { id: "t9", state: { status: "done", metrics: { tokens: 42 } } } });
    },
  ]);
  const client = createTrueForgeClient({ fetch, sleep: clock.sleep, now: clock.now });

  const result = await client.runTurn("s1", "map this", "t8");

  expect(result).toEqual({
    id: "t9",
    state: { status: "done", metrics: { tokens: 42 } },
    // 150 (create) + 50 (first poll) + 2000 (sleep) + 200 (final poll) = 2400 ms
    wallMs: 2_400,
  });
  expect(calls[0]?.init?.method).toBe("POST");
  expect(calls[0]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/sessions/s1/turns`);
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    input: [{ type: "user.message", content: "map this" }],
    stream: false,
    previous_turn_id: "t8",
  });
});

test("ensureDeepWiki registers the remote deepwiki MCP server", async () => {
  const { fetch, calls } = createFakeFetch([() => Response.json({ data: {} })]);
  const client = createTrueForgeClient({ fetch });

  await client.ensureDeepWiki();

  expect(calls[0]?.init?.method).toBe("PUT");
  expect(calls[0]?.url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/settings/mcp-servers`);
  expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
    manifest: { type: "remote", name: "deepwiki", url: "https://mcp.deepwiki.com/mcp" },
  });
});

test("request, api, listAll and allEvents honour a per-call fetch override", async () => {
  const seen: string[] = [];
  const overrideFetch: FetchFn = async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/events?limit=100"))
      return Response.json({ data: [{ type: "turn.created" }], pagination: { next_page_token: "p2" } });
    if (url.includes("page_token=p2")) return Response.json({ data: [{ type: "turn.done" }], pagination: {} });
    if (url.endsWith("/raw")) return new Response("plain text", { status: 202 });
    return Response.json({ data: { ok: true } });
  };
  const unusedClientFetch: FetchFn = async () => {
    throw new Error("client fetch should not be called when per-call fetch is passed");
  };
  const client = createTrueForgeClient({ fetch: unusedClientFetch });

  const raw = await client.request("GET", "/raw", undefined, { fetch: overrideFetch });
  expect(raw).toEqual({ status: 202, bytes: 10, text: "plain text", json: undefined });
  expect((await client.api<{ ok: boolean }>("GET", "/ping", undefined, { fetch: overrideFetch })).data).toEqual({
    ok: true,
  });
  expect((await client.allEvents("s1", "t1", { fetch: overrideFetch })).map((e) => e.type)).toEqual([
    "turn.created",
    "turn.done",
  ]);
  // Top-level convenience exports forward per-call `{ fetch }` through the lazy default client too.
  expect((await request("GET", "/ping", undefined, { fetch: overrideFetch })).status).toBe(200);
  expect((await api<{ ok: boolean }>("GET", "/ping", undefined, { fetch: overrideFetch })).data).toEqual({ ok: true });
  expect((await allEvents("s1", "t1", { fetch: overrideFetch })).map((e) => e.type)).toEqual([
    "turn.created",
    "turn.done",
  ]);
  expect(seen).toHaveLength(8);
});

test("summarise aggregates event counts, tool calls, flags and cache reads", () => {
  const turn: Turn & { wallMs: number } = {
    id: "t1",
    wallMs: 320,
    state: { status: "done", metrics: { input_tokens: 100 } },
  };
  const events = [
    { type: "turn.created" },
    {
      type: "model.message",
      tool_calls: [{ name: "list_tools" }, { function: { name: "create_sub_agent" } }, {}],
      usage: { cache_read_tokens: 120 },
    },
    {
      type: "model.message",
      tool_calls: [{ name: "read_file" }],
      usage: { cache_read_input_tokens: 30 },
    },
    { type: "turn.done" },
  ];

  expect(summarise(turn, events)).toEqual({
    status: "done",
    error: undefined,
    wallMs: 320,
    metrics: { input_tokens: 100 },
    eventCounts: { "turn.created": 1, "model.message": 2, "turn.done": 1 },
    toolCalls: ["list_tools", "create_sub_agent", "?", "read_file"],
    usedMetaTools: true,
    usedSubagent: true,
    cacheReadTokens: 150,
  });
});

test("Session pagination rejects malformed envelopes and cursor cycles but accepts an exact last page", async () => {
  for (const pagination of [
    "more",
    { limit: 25, cursor: "next" },
    { limit: 25, next_page_token: 42 },
    { limit: 25, next_page_token: null },
    { limit: 25, next_page_token: "" },
    { limit: 24 },
    {},
  ]) {
    const client = createTrueForgeClient({ fetch: async () => Response.json({ data: [], pagination }) });
    await expect(client.listAll("/sessions")).rejects.toThrow("pagination");
  }
  const { fetch, calls } = createFakeFetch(
    ["a", "b", "a"].map(
      (next_page_token) => () => Response.json({ data: [], pagination: { limit: 25, next_page_token } }),
    ),
  );
  await expect(createTrueForgeClient({ fetch }).listAll("/sessions")).rejects.toThrow("repeated");
  expect(calls).toHaveLength(3);
  const full = createTrueForgeClient({
    fetch: async () => Response.json({ data: Array(25).fill({}), pagination: { limit: 25 } }),
  });
  expect(await full.listAll("/sessions")).toHaveLength(25);
});

test("HTTP errors omit echoed bodies and opaque cursors", async () => {
  const client = createTrueForgeClient({ fetch: async () => new Response("private-marker", { status: 503 }) });
  await expect(client.api("GET", "/sessions?page_token=private-marker")).rejects.toThrow(
    /^GET \/sessions -> HTTP 503$/,
  );
});

test("only validation callers can inspect bounded diagnostics without exposing them in errors", async () => {
  const client = createTrueForgeClient({
    fetch: async () => new Response(`reasoning_effort${"x".repeat(600)}`, { status: 400 }),
  });
  for (const [method, path] of [
    ["POST", "/agents"],
    ["GET", "/sessions"],
    ["POST", "/sessions"],
  ] as const) {
    const err = await client.api(method, path).catch((error: unknown) => error);
    if (!(err instanceof HttpError)) throw new Error("expected HTTP error");
    expect(err.body?.length).toBe(path === "/agents" ? 500 : undefined);
    expect(String(err) + JSON.stringify(err)).not.toContain("reasoning_effort");
  }
});

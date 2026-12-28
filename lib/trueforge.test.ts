// lib changes made for #55 come with a test (#54). `fetch` is replaced for the
// call, so no TrueForge server is needed.
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { TRUEFORGE_ORIGIN } from "./ports";
import {
  allEvents,
  api,
  type FetchFn,
  listAll,
  onModel,
  onSmokeModel,
  openExperimentSession,
  openInlineExperimentSession,
  request,
  SMOKE_MODEL,
  serverVersion,
} from "./trueforge";

// `spyOn` swaps in a fake that records every call. `mockReset` clears it between
// tests; `mockRestore` puts the real fetch back, since every test file shares one process.
const fetchSpy = spyOn(globalThis, "fetch");
afterEach(() => fetchSpy.mockReset());
afterAll(() => fetchSpy.mockRestore());

test("openInlineExperimentSession posts the spec inline, tagged as an Experiment Session", async () => {
  fetchSpy.mockResolvedValue(Response.json({ data: { id: "sess_1" } }, { status: 201 }));
  const spec = { model: { name: "openrouter/glm-5-3-flash" }, instructions: "x" };

  const id = await openInlineExperimentSession(spec, "smoke-mcp-source");

  expect(id).toBe("sess_1");
  const [url, init] = fetchSpy.mock.calls[0] ?? [];
  expect(url).toBe(`${TRUEFORGE_ORIGIN}/api/v1/sessions`);
  expect(init?.method).toBe("POST");
  expect(JSON.parse(String(init?.body))).toEqual({
    agent: { spec },
    metadata: { experiment: "smoke-mcp-source", depth: "0" },
  });
});

test("openExperimentSession names the Agent and sends the root tags byte for byte", async () => {
  fetchSpy.mockResolvedValue(Response.json({ data: { id: "sess_2" } }, { status: 201 }));

  expect(await openExperimentSession("cartographer", "smoke")).toBe("sess_2");
  // The raw body, not a parsed copy, so a change in key order shows up too.
  const [, init] = fetchSpy.mock.calls[0] ?? [];
  expect(String(init?.body)).toBe('{"agent":{"name":"cartographer"},"metadata":{"experiment":"smoke","depth":"0"}}');
});

test("an HTTP error throws instead of returning an id", async () => {
  fetchSpy.mockResolvedValue(new Response("bad spec", { status: 400 }));
  await expect(openInlineExperimentSession({}, "x")).rejects.toThrow("HTTP 400");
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

test("serverVersion reads the version, and calls anything that isn't TrueForge unreachable", async () => {
  fetchSpy.mockResolvedValueOnce(Response.json({ version: "0.188.0" }));
  expect(await serverVersion()).toBe("0.188.0");
  // Another program on the port, answering with its own page.
  fetchSpy.mockResolvedValueOnce(new Response("<!doctype html>"));
  expect(await serverVersion()).toBe("unreachable");
  fetchSpy.mockRejectedValueOnce(new TypeError("Unable to connect"));
  expect(await serverVersion()).toBe("unreachable");
  // One that never answers is cut off: every call carries a timeout.
  for (const [, init] of fetchSpy.mock.calls) expect(init?.signal).toBeInstanceOf(AbortSignal);
});

test("listAll follows the pages, and refuses a full page that doesn't say whether more follow", async () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => i);
  fetchSpy.mockResolvedValueOnce(Response.json({ data: rows(25), pagination: { next_page_token: "p2" } }));
  fetchSpy.mockResolvedValueOnce(Response.json({ data: rows(3), pagination: {} }));
  expect(await listAll<number>("/sessions")).toHaveLength(28);
  expect(String(fetchSpy.mock.calls[1]?.[0])).toContain("page_token=p2");

  fetchSpy.mockResolvedValueOnce(Response.json({ data: rows(25) }));
  await expect(listAll("/sessions")).rejects.toThrow("a full page without pagination");
  // A short page is the whole list, whatever else is missing.
  fetchSpy.mockResolvedValueOnce(Response.json({ data: rows(2) }));
  expect(await listAll<number>("/sessions")).toHaveLength(2);
});

test("request, api, listAll and allEvents use an injected fetch without touching globalThis.fetch", async () => {
  const seen: string[] = [];
  const customFetch: FetchFn = async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/events?limit=100"))
      return Response.json({ data: [{ type: "turn.created" }], pagination: { next_page_token: "p2" } });
    if (url.includes("page_token=p2")) return Response.json({ data: [{ type: "turn.done" }], pagination: {} });
    return Response.json({ data: { ok: true } });
  };

  expect((await request("GET", "/ping", undefined, { fetch: customFetch })).status).toBe(200);
  expect((await api<{ ok: boolean }>("GET", "/ping", undefined, { fetch: customFetch })).data).toEqual({ ok: true });
  expect((await allEvents("s1", "t1", { fetch: customFetch })).map((e) => e.type)).toEqual([
    "turn.created",
    "turn.done",
  ]);
  expect(seen).toHaveLength(4);
  expect(fetchSpy).not.toHaveBeenCalled();
});

// Shared helpers for talking to the local TrueForge server.
// Scripts import what they need: `import { api, runTurn } from "@forge-lab/lib/trueforge"`.

import { encodeExperimentTags } from "./experiment-tags";
import { TRUEFORGE_ORIGIN } from "./ports";

export const ORIGIN = TRUEFORGE_ORIGIN;
const BASE = `${ORIGIN}/api/v1`;

export const ALL_MODELS = ["opus-5-5", "glm-5-3-flash", "deepseek-v4-flash", "openrouter-auto"] as const;
export type ModelName = (typeof ALL_MODELS)[number]; // a union of the string literals above

// ---------- typed HTTP ----------

// TrueForge wraps every response: one resource is { data: {...} }, a list is
// { data: [...], pagination: {...} }. `Envelope<T>` describes that wrapper.
export type Envelope<T> = { data: T; pagination?: { next_page_token?: string | null } };

// The raw outcome of one call. Never throws on an HTTP error, so a script can
// record an expected 4xx. `bytes` is the response body size on the wire.
export type RawResult = { status: number; bytes: number; text: string; json: unknown };

// Injectable transport seam so callers and tests can swap `fetch` without
// monkey-patching globals or copying the REST helpers below.
export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type RequestOptions = { fetch?: FetchFn };

// Defers the `globalThis.fetch` lookup until call time so `spyOn(globalThis, "fetch")` still works.
export const defaultFetch: FetchFn = (input, init) => globalThis.fetch(input, init);

export async function request(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<RawResult> {
  const fetchFn = options?.fetch ?? defaultFetch;
  const res = await fetchFn(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined; // not JSON (e.g. an HTML error page); `text` still has it
  }
  return { status: res.status, bytes: new TextEncoder().encode(text).length, text, json };
}

// A generic function: the caller says what shape it expects inside `data` (T).
export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<Envelope<T>> {
  const res = await request(method, path, body, options);
  if (res.status >= 400) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${res.text.slice(0, 500)}`);
  return (res.json ?? { data: undefined }) as Envelope<T>;
}

export async function serverVersion(): Promise<string> {
  // Something else on the port may never answer, or answer with a web page:
  // neither is TrueForge, so both count as unreachable.
  try {
    const res = await fetch(`${ORIGIN}/healthz`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return "unreachable";
    const body = (await res.json()) as { version?: string } | null;
    return body?.version ?? "?";
  } catch {
    return "unreachable";
  }
}

// Only the fields we read. Everything else in the payloads is ignored.
export type Turn = {
  id: string;
  previous_turn_id?: string | null;
  input?: { type: string; content?: unknown }[];
  created_at?: string;
  // `reason` is set on `cancelled`; `error` on `error`.
  state: { status: string; metrics?: Record<string, number>; error?: unknown; reason?: string };
};
export type Event = { type: string; [key: string]: unknown };

// ---------- setup ----------

export async function ensureDeepWiki() {
  await api("PUT", "/settings/mcp-servers", {
    manifest: {
      type: "remote",
      name: "deepwiki",
      url: "https://mcp.deepwiki.com/mcp",
      description: "Read documentation and ask questions about any public GitHub repository.",
    },
  });
}

// List endpoints cap `limit` differently, and asking for more is a 400, not a
// shorter page (`trueforge/src/schemas/common.ts:28-33` at 198a2ead): sessions,
// their turns, schedules and schedule runs allow 25; agents and events allow 100.
const CAPPED_PAGE_SIZE = 25; // TrueForge's own name for it is PAGE_LIMIT
const MAX_PAGE_SIZE = 100;
// It also matches single resources such as /sessions/{id}; that's harmless, since
// only list paths reach listAll, and /schedules/runs has the same shape as /schedules/{id}.
const CAPPED_LISTS = /^\/(sessions|schedules)(\/[^/]+(\/(turns|runs))?)?$/;

function pageSize(path: string): number {
  const route = path.split("?")[0] ?? path; // `split` always returns at least one element; `??` satisfies the type
  return CAPPED_LISTS.test(route) ? CAPPED_PAGE_SIZE : MAX_PAGE_SIZE;
}

// Every item of a list endpoint, following `next_page_token` across pages.
export async function listAll<T>(path: string, options?: RequestOptions): Promise<T[]> {
  const out: T[] = [];
  const limit = pageSize(path);
  let token: string | null | undefined;
  do {
    const q = new URLSearchParams({ limit: String(limit), ...(token ? { page_token: token } : {}) });
    const page = await api<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}${q}`, undefined, options);
    out.push(...page.data);
    // A full page with no word on whether more follow would silently cut the list.
    if (!page.pagination && page.data.length >= limit) throw new Error(`GET ${path}: a full page without pagination`);
    token = page.pagination?.next_page_token;
  } while (token);
  return out;
}

// A saved Agent as GET /agents returns it (snake_case manifest, server defaults filled in).
export type AgentRecord = { id: string; name: string; description?: string; manifest: Record<string, unknown> };

// GET /agents ignores `?name=`, so match by exact name over every page.
export async function findAgent(name: string): Promise<AgentRecord | undefined> {
  return (await listAll<AgentRecord>("/agents")).find((a) => a.name === name);
}

// Agents have no upsert: find by exact name, then update or create.
// Names are immutable, so an update sends everything except `name`.
export async function upsertAgent(name: string, description: string, manifest: Record<string, unknown>) {
  const existing = await findAgent(name);
  if (existing) await api("PUT", `/agents/${existing.id}`, { description, manifest });
  else await api("POST", "/agents", { name, description, manifest });
  return name;
}

// Opens a Session tagged as an Experiment Session (see CONTEXT.md).
export async function openExperimentSession(agent: string, experiment: string) {
  const { data } = await api<{ id: string }>("POST", "/sessions", {
    agent: { name: agent },
    metadata: encodeExperimentTags({ experiment, depth: 0 }),
  });
  return data.id;
}

// Opens an inline Experiment Session: it carries its own copy of an Agent spec
// (snake_case, as GET /agents returns it), so changing it never touches the
// named Agent (#9, #24).
export async function openInlineExperimentSession(spec: Record<string, unknown>, experiment: string) {
  const { data } = await api<{ id: string }>("POST", "/sessions", {
    agent: { spec },
    metadata: encodeExperimentTags({ experiment, depth: 0 }),
  });
  return data.id;
}

// The model smoke runs and mechanics Experiments use, and a prompt slow enough
// that a script can act on the Turn while it's still running.
export const SMOKE_MODEL = "openrouter/glm-5-3-flash";
export const SLOW_PROMPT = "Write a 600-word essay about how maps changed navigation. No tools.";

// The spec's model since TrueForge 0.188: one fixed model, or `auto`, which
// routes among candidate models. A spec saved earlier has no `type`, and the
// 0.188 migration rewrote saved Agents to `fixed` (agentSpec `ModelDefinition`).
export type FixedWireModel = { type?: "fixed"; name: string; params?: Record<string, unknown> };
export type WireModel = FixedWireModel | { type: "auto"; candidate_models: unknown[] };

// The parts of a snake_case spec the scripts change. Every copy the scripts run
// is on one fixed model (`onModel`), so its model always has a name.
export type WireSpec = {
  model: FixedWireModel;
  instructions?: string;
  mcp_servers?: { name: string; require_approval_for_tools?: string[] }[];
  // Skills registered under /settings/skills, attached by name (agentSpec.ts SkillSchema).
  skills?: { name: string; preload?: boolean }[];
  config?: Record<string, unknown>;
};

// A copy of a registered spec on one fixed model, keeping its params. An `auto`
// spec has none to keep: the copy runs on `name` alone.
export function onModel(manifest: Record<string, unknown>, name: string): WireSpec {
  // `Omit<T, K> & {...}` is WireSpec with its model widened to any saved shape.
  const spec = structuredClone(manifest) as Omit<WireSpec, "model"> & { model: WireModel };
  // `"params" in` narrows the union to the fixed member, the only one with params.
  const params = "params" in spec.model ? spec.model.params : undefined;
  return { ...spec, model: { type: "fixed", name, ...(params ? { params } : {}) } };
}

// A copy of a registered spec on the smoke model. GLM rejects reasoning_effort
// (its provider manifest declares no reasoning_efforts), so that param is dropped.
export function onSmokeModel(manifest: Record<string, unknown>): WireSpec {
  const spec = onModel(manifest, SMOKE_MODEL);
  const { reasoning_effort: _dropped, ...params } = spec.model.params ?? {};
  return { ...spec, model: { type: "fixed", name: SMOKE_MODEL, params } };
}

// ---------- running turns ----------

// Starts a Turn and returns at once (`stream: false`), still `running`.
// `previousTurnId`: omitted means "auto" (the Session tip), "none" a new root,
// an id forks from that Turn.
export async function createTurn(sessionId: string, content: string, previousTurnId?: string): Promise<Turn> {
  const { data } = await api<Turn>("POST", `/sessions/${sessionId}/turns`, {
    input: [{ type: "user.message", content }],
    stream: false, // returns at once; we poll instead of holding an SSE stream open
    ...(previousTurnId ? { previous_turn_id: previousTurnId } : {}),
  });
  return data;
}

// Polls until the Turn leaves `running` (done, paused, cancelled or error).
export async function waitTurn(sessionId: string, turnId: string, timeoutMs = 240_000): Promise<Turn> {
  const started = Date.now();
  for (;;) {
    const { data: turn } = await api<Turn>("GET", `/sessions/${sessionId}/turns/${turnId}`);
    if (turn.state.status !== "running") return turn;
    if (Date.now() - started > timeoutMs) throw new Error(`turn ${turnId} still running after ${timeoutMs} ms`);
    await Bun.sleep(2_000);
  }
}

export async function runTurn(
  sessionId: string,
  content: string,
  previousTurnId?: string,
  timeoutMs = 240_000,
): Promise<Turn & { wallMs: number }> {
  const started = Date.now();
  const created = await createTurn(sessionId, content, previousTurnId);
  const turn = await waitTurn(sessionId, created.id, timeoutMs);
  return { ...turn, wallMs: Date.now() - started };
}

export async function allEvents(sessionId: string, turnId: string, options?: RequestOptions): Promise<Event[]> {
  return listAll<Event>(`/sessions/${sessionId}/turns/${turnId}/events`, options);
}

// Pull the facts we care about out of one Turn's events.
export function summarise(turn: Turn & { wallMs?: number }, events: Event[]) {
  const counts: Record<string, number> = {};
  const toolCalls: string[] = [];
  let cacheRead = 0;
  for (const e of events) {
    counts[e.type] = (counts[e.type] ?? 0) + 1;
    if (e.type === "model.message") {
      const calls = (e.tool_calls ?? []) as { name?: string; function?: { name?: string } }[];
      for (const c of calls) toolCalls.push(c.name ?? c.function?.name ?? "?");
      const usage = (e.usage ?? {}) as Record<string, number>;
      cacheRead += usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? 0;
    }
  }
  return {
    status: turn.state.status,
    error: turn.state.error,
    wallMs: turn.wallMs,
    metrics: turn.state.metrics,
    eventCounts: counts,
    toolCalls,
    usedMetaTools: toolCalls.some((t) => ["list_tools", "get_tool_info", "call_tool"].includes(t)),
    usedSubagent: toolCalls.includes("create_sub_agent"),
    cacheReadTokens: cacheRead,
  };
}

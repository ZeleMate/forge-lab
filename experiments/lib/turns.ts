// Drives Turns in Experiment Sessions (#12, #114, #124): starts one over the
// SSE stream, follows it to its end or its next pause, decides and sends the
// answers from the expected file (or waits for the person at the TrueForge UI),
// and reads back what was persisted.
//
// These functions act on whatever Session they're given, so callers must pass
// only Sessions they opened with openInlineExperimentSession. An Experiment gets
// them through `ctx` (experiment.ts), which checks that.

import { fromWire, openActions } from "@forge-lab/lib/open-actions";
import { type Envelope, ORIGIN } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import type { ExpectedFile, WireDecision } from "./expected";
import { wireCalls } from "./runs";
import { type SseEvent, sseRequest } from "./stream";
import {
  type ApprovalRecord,
  type PauseLog,
  type QuestionRecord,
  type StreamedEvent,
  type TurnRun,
  TurnSchema,
  type WireEvent,
  WireEventSchema,
  wholeTurn,
} from "./turn-run";

// The longest one streamed Turn may take, unless the Experiment sets
// `streamTimeoutMs`. Experiments' Turns end well within it, so a stream that
// hangs fails in 11 minutes. TrueForge's own execution timeout is 3600 s on
// 0.184.2 (`trueforge/src/config.ts:1125`; its doc comment's "600" is stale,
// Experiment 14 `limits`), so a Turn meant to run longer sets its own.
const STREAM_TIMEOUT_MS = 660_000;
// How long waitForUser waits for the person at the TrueForge UI, and how often it looks.
// It points at TrueForge's own UI: our chat app's SingleAgent view doesn't open
// inline Experiment Sessions (Experiment 4's first attempt, 2026-12-02).
const USER_TIMEOUT_MS = 15 * 60_000;
const USER_POLL_MS = 2_000;
// The most pauses one user message may go through before the script stops.
const MAX_PAUSES = 10;
// TrueForge's page cap for `/sessions/{id}/turns/{turnId}/events` (trueforge/src/schemas/common.ts).
const EVENTS_PAGE_SIZE = 100;

// Runtime seam for tests: defaults to the real fetch, sleep, clock and logger,
// so production callers pass nothing and tests avoid patching globals.
export type TurnRuntime = {
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
};

// `Required<T>` drops the `?` from every field, so internal helpers never need `??`.
type ResolvedRuntime = Required<TurnRuntime>;

const defaultRuntime: ResolvedRuntime = {
  fetch: (input, init) => globalThis.fetch(input, init),
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
  log: (message) => console.log(message),
};

function resolveRuntime(runtime?: TurnRuntime): ResolvedRuntime {
  return runtime ? { ...defaultRuntime, ...runtime } : defaultRuntime;
}

// Runs one user message to its end, answering each pause from `plan`.
//
// Since TrueForge 0.185 a pause doesn't end the Turn: the answers go to the
// paused Turn as events, and the same Turn runs on. So one message is one Turn,
// and each pause splits it into segments that share its `turnId`: the first is
// streamed from `POST /turns`, each later one from the Turn's subscribe stream
// after its answers. The last segment's `state` says how the Turn ended.
export async function runToEnd(
  sessionId: string,
  content: string,
  previousTurnId: string | undefined,
  plan: Pick<ExpectedFile, "approvals" | "answers">,
  log: PauseLog,
  timeoutMs = STREAM_TIMEOUT_MS, // a default parameter: used when the caller passes undefined
  runtime?: TurnRuntime,
): Promise<TurnRun[]> {
  const runs = [await startTurn(sessionId, [{ type: "user.message", content }], previousTurnId, timeoutMs, runtime)];
  for (let pauses = 0; ; pauses++) {
    const outcome = answerPause(wholeTurn(runs), plan);
    if (outcome.kind === "none") return runs;
    log.questions.push(...outcome.questions);
    log.approvals.push(...outcome.approvals);
    // The question is the outcome: nothing is sent, and the Turn stays paused.
    if (outcome.kind === "stopped") return runs;
    if (pauses === MAX_PAUSES) throw new Error(`more than ${MAX_PAUSES} pauses in one message`);
    const answered = await answerTurn(sessionId, runs, outcome.events, timeoutMs, runtime);
    if (!answered.run)
      throw new Error(`answering Turn ${wholeTurn(runs).turnId} -> HTTP ${answered.status}: ${answered.body}`);
    runs.push(answered.run);
  }
}

// Starts a Turn with exactly `input` and records every SSE message until the
// Turn ends or pauses, then reads back the Turn and its persisted events.
export async function startTurn(
  sessionId: string,
  input: unknown[],
  previousTurnId: string | undefined,
  timeoutMs = STREAM_TIMEOUT_MS,
  runtime?: TurnRuntime,
): Promise<TurnRun> {
  const rt = resolveRuntime(runtime);
  const started = rt.now();
  const body = { input, stream: true, ...(previousTurnId ? { previous_turn_id: previousTurnId } : {}) };
  const stream = await followStream(rt, "POST", `/sessions/${sessionId}/turns`, started, timeoutMs, body);
  if (stream.refused) throw new Error(`POST turns -> ${stream.refused}`);
  const wallMs = rt.now() - started;

  // A wire change (a renamed key) fails here, loudly, rather than being guessed around.
  const created = TurnCreatedSchema.safeParse(stream.streamed.find((s) => s.event.type === "turn.created")?.event);
  if (!created.success) throw new Error(`the stream's turn.created has no turn_id: ${created.error.message}`);
  const turnId = created.data.turn_id;
  return {
    turnId,
    previousTurnId,
    state: (await stoppedTurn(rt, sessionId, turnId, settleMs(rt, stream.sawEnd, started, timeoutMs))).state,
    wallMs,
    streamed: stream.streamed,
    persisted: await persistedEvents(rt, sessionId, turnId),
  };
}

// What posting answers to a paused Turn did: the HTTP status and body, and the
// segment the Turn then ran, or null when the answers were refused.
export type Answered = { status: number; body: string; run: TurnRun | null };

// Posts `events` to the paused Turn the last of `before` belongs to, then
// follows that Turn until it ends or pauses again. `before` is every segment
// of it so far, so the new segment holds only events none of them had.
export async function answerTurn(
  sessionId: string,
  before: readonly TurnRun[],
  events: unknown[],
  timeoutMs = STREAM_TIMEOUT_MS,
  runtime?: TurnRuntime,
): Promise<Answered> {
  const rt = resolveRuntime(runtime);
  const paused = wholeTurn(before);
  const started = rt.now();
  const res = await httpRequest(rt, "POST", `/sessions/${sessionId}/turns/${paused.turnId}/events`, { events });
  const body = res.text.slice(0, 500);
  if (res.status >= 400) return { status: res.status, body, run: null };
  return { status: res.status, body, run: await followTurn(rt, sessionId, paused, started, timeoutMs) };
}

// The Turn's events after `paused`, from its subscribe stream, until it ends or
// pauses again. The cursor is the last event the paused segments saw, so the
// stream starts with the answers just posted.
async function followTurn(
  rt: ResolvedRuntime,
  sessionId: string,
  paused: TurnRun,
  started: number,
  timeoutMs: number,
): Promise<TurnRun> {
  const cursor = paused.persisted.at(-1)?.id;
  const q = new URLSearchParams(cursor ? { after_event_id: cursor } : {});
  const path = `/sessions/${sessionId}/turns/${paused.turnId}/subscribe?${q}`;
  // A paused Turn TrueForge offloaded may have no live stream left, or not the
  // cursor (a 400). `streamed` is empty then; its persisted events still say what
  // happened, read once it settles.
  const { streamed, sawEnd } = await followStream(rt, "GET", path, started, timeoutMs);
  const state = await resumedState(rt, sessionId, paused.turnId, settleMs(rt, sawEnd, started, timeoutMs));
  return {
    turnId: paused.turnId,
    previousTurnId: paused.previousTurnId,
    state,
    wallMs: rt.now() - started,
    streamed,
    persisted: unseen(paused, await persistedEvents(rt, sessionId, paused.turnId)),
  };
}

// Waits for the person at the TrueForge UI to answer the paused Turn `paused`
// (every segment of it so far), then for the Turn to stop running: it ends, or
// pauses again. The segment holds only the events since `paused`.
export async function waitForUser(
  sessionId: string,
  paused: readonly TurnRun[],
  runtime?: TurnRuntime,
): Promise<TurnRun | undefined> {
  const rt = resolveRuntime(runtime);
  const turn = wholeTurn(paused);
  rt.log(`\nYour turn: answer the Approval in TrueForge's UI, ${ORIGIN}/sessions/${sessionId}`);
  const started = rt.now();
  for (;;) {
    const { state } = await readTurn(rt, sessionId, turn.turnId);
    const persisted = await persistedEvents(rt, sessionId, turn.turnId);
    const fresh = unseen(turn, persisted);
    // The person's answer is a `user.*` event on the Turn itself.
    const answered = fresh.some((e) => e.type.startsWith("user."));
    if (answered && state.status !== "running" && !isSettling({ state, persisted })) {
      rt.log(`Got it: Turn ${turn.turnId} is ${state.status}.`);
      return {
        turnId: turn.turnId,
        previousTurnId: turn.previousTurnId,
        state,
        wallMs: rt.now() - started, // includes the time the person took to answer
        streamed: [],
        persisted: fresh,
      };
    }
    if (rt.now() - started > USER_TIMEOUT_MS) {
      rt.log(`No answer to Turn ${turn.turnId} after ${USER_TIMEOUT_MS / 60_000} min.`);
      return undefined;
    }
    await rt.sleep(USER_POLL_MS);
  }
}

// ---------- answering a pause ----------

// The two events that answer a paused Turn (core/events/schema.ts). Both name
// the paused call by its thread and id, and TrueForge resumes the Turn once
// every open request is answered.
type ApprovalInput = {
  type: "user.tool_approval";
  thread_id: string;
  tool_call_id: string;
  approval: { status: WireDecision };
};
type ToolResponseInput = {
  type: "user.tool_response";
  thread_id: string;
  tool_call_id: string;
  content: string; // becomes the tool result the model reads; TrueForge rejects an empty one
};
type PauseInput = ApprovalInput | ToolResponseInput;

// A discriminated union: `kind` tells TypeScript which other fields exist, so
// `if (outcome.kind === "answered")` makes `outcome.events` readable.
type PauseOutcome =
  | { kind: "none" }
  | { kind: "answered"; events: PauseInput[]; approvals: ApprovalRecord[]; questions: QuestionRecord[] }
  // `approvals` holds the gated calls left waiting: `user` for those handed to
  // the person at the TrueForge UI, `pending` for the rest.
  | { kind: "stopped"; questions: QuestionRecord[]; approvals: ApprovalRecord[] };

const QuestionArgsSchema = z.looseObject({
  question: z.string(),
  options: z.array(z.string()).catch([]),
});

// What to do about a Turn's pause: nothing when it isn't paused; else one
// answer per open request, Approvals from the decision list and questions from
// the scripted replies. A paused Turn's state names none of its requests, so
// they're folded from its events (lib/open-actions.ts). A question with no
// reply, or an Approval decided `user`, stops the run instead, and then
// nothing is answered: the Turn resumes only once every request is.
function answerPause(
  run: Pick<TurnRun, "turnId" | "state" | "persisted">,
  plan: Pick<ExpectedFile, "approvals" | "answers">,
): PauseOutcome {
  if (run.state.status !== "paused") return { kind: "none" };
  const pending = openActions(run.persisted.map((e) => fromWire(e)));
  // Callers wait out a Turn that's only settling (isSettling), so reaching here
  // means a pause this fold can't read; posting no answers would only fail.
  if (pending.length === 0) throw new Error(`Turn ${run.turnId} is paused, but its events show nothing open`);
  // Paused calls are named by the record reader, deferred ones by their real tool.
  const calls = wireCalls([run]);
  const events: PauseInput[] = [];
  const approvals: ApprovalRecord[] = [];
  const questions: QuestionRecord[] = [];

  for (const action of pending) {
    const { toolCallId: id, threadId: thread_id } = action;
    // An MCP sign-in has no tool call; only a person in a browser can do it.
    if (action.kind === "mcp_auth" || !id || !thread_id)
      throw new Error(`Turn ${run.turnId} paused on ${action.kind}, which Experiments can't answer`);
    const call = calls.find((c) => c.id === id);
    const tool = call?.tool ?? "<unknown call>";
    if (action.kind === "approval") {
      const decision = plan.approvals.get(tool);
      // A pause the expected file didn't plan for is a finding, not something to guess.
      if (!decision) throw new Error(`Turn ${run.turnId} paused on ${tool}, which has no decision in ## Approvals`);
      approvals.push({ pausedTurnId: run.turnId, toolCallId: id, tool, decision });
      // Narrowing: past `!== "user"`, TypeScript knows `decision` is a WireDecision.
      if (decision !== "user")
        events.push({ type: "user.tool_approval", thread_id, tool_call_id: id, approval: { status: decision } });
    } else {
      // The model wrote the arguments; ones that don't fit are kept as their raw text.
      const args = QuestionArgsSchema.safeParse(call?.args);
      const reply = plan.answers.get(tool) ?? null;
      questions.push({
        pausedTurnId: run.turnId,
        toolCallId: id,
        tool,
        question: args.success ? args.data.question : JSON.stringify(call?.args ?? null),
        options: args.success ? args.data.options : [],
        reply,
      });
      if (reply !== null) events.push({ type: "user.tool_response", thread_id, tool_call_id: id, content: reply });
    }
  }
  if (questions.some((q) => q.reply === null) || approvals.some((a) => a.decision === "user"))
    return {
      kind: "stopped",
      // Nothing is sent on a stop, so no reply went out, planned or not.
      questions: questions.map((q) => ({ ...q, reply: null })),
      approvals: approvals.map((a) => (a.decision === "user" ? a : { ...a, decision: "pending" })),
    };
  return { kind: "answered", events, approvals, questions };
}

// Answered but not resumed yet: TrueForge accepts answers (201) before its drain
// resumes the Turn, so for a moment the stored Turn still reads `paused` with
// nothing left open (`trueforge/src/apis/turns.ts:1431-1433, 1495`). A pause with
// a request open is a new pause. `persisted` must be every event of the Turn so far.
function isSettling({ state, persisted }: Pick<TurnRun, "state" | "persisted">): boolean {
  return state.status === "paused" && openActions(persisted.map((e) => fromWire(e))).length === 0;
}

// ---------- the stream ----------

// The first event of every Turn's stream. The wire is snake_case (`turn_id`), on
// the stream as over REST; the SDK's camelCase is the SDK's own conversion.
const TurnCreatedSchema = z.looseObject({ type: z.literal("turn.created"), turn_id: z.string() });
const PausedUpdateSchema = z.looseObject({
  type: z.literal("turn.update"),
  state: z.looseObject({ status: z.literal("paused") }),
});

// `sawEnd`: the stream showed the Turn end or pause. A stream the server closed
// earlier leaves it false. `refused`: the HTTP status and body of an error answer.
type Followed = { streamed: StreamedEvent[]; sawEnd: boolean; refused?: string };

// Reads a Turn's SSE stream until the Turn ends or pauses. A pause leaves the
// stream open (TrueForge keeps a paused Turn in memory for
// TURN_PAUSED_KEEPALIVE_SECONDS, 300 by default, `trueforge/src/config.ts:939`),
// so the script stops reading there itself. Throws once `timeoutMs` has passed,
// if the server never ends the stream.
async function followStream(
  rt: ResolvedRuntime,
  method: "GET" | "POST",
  path: string,
  started: number,
  timeoutMs: number,
  body?: unknown,
): Promise<Followed> {
  const streamed: StreamedEvent[] = [];
  const res = await sseRequest(method, path, {
    body,
    started,
    fetch: rt.fetch,
    now: rt.now,
    signal: AbortSignal.timeout(timeoutMs),
    stopAfter: ({ seq, atMs, data }: SseEvent) => {
      const event = WireEventSchema.parse(data);
      streamed.push({ seq, atMs, event });
      return event.type === "turn.done" || PausedUpdateSchema.safeParse(event).success;
    },
  });
  // A key set to `undefined` and a missing one read the same to callers.
  const refused = res.body === undefined ? undefined : `HTTP ${res.status}: ${res.body}`;
  return { streamed, sawEnd: res.end === "stopped", refused };
}

// ---------- the stored Turn ----------

// How long to wait for the stored Turn to stop running. A stream that showed the
// end or the pause is only a moment ahead of it. One the server closed earlier
// (0.189 ends a subscribe stream after 300 s, 0.188 after 600 s,
// `trueforge/src/config.ts:1406@ba069f6`) says nothing, so the Turn gets the rest
// of the run's own time.
const SETTLE_MS = 10_000;
function settleMs(rt: ResolvedRuntime, sawEnd: boolean, started: number, timeoutMs: number): number {
  return sawEnd ? SETTLE_MS : Math.max(SETTLE_MS, timeoutMs - (rt.now() - started));
}

async function httpRequest(
  rt: ResolvedRuntime,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string; json: unknown }> {
  const res = await rt.fetch(`${ORIGIN}/api/v1${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

async function httpApi<T>(rt: ResolvedRuntime, method: string, path: string): Promise<Envelope<T>> {
  const res = await httpRequest(rt, method, path);
  if (res.status >= 400) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${res.text.slice(0, 500)}`);
  return (res.json ?? { data: undefined }) as Envelope<T>;
}

async function readTurn(rt: ResolvedRuntime, sessionId: string, turnId: string) {
  return TurnSchema.parse((await httpApi<unknown>(rt, "GET", `/sessions/${sessionId}/turns/${turnId}`)).data);
}

// The Turn once it isn't `running`. Throws if it never stops, since the checks
// would read a half-finished Turn as a finished one.
async function stoppedTurn(
  rt: ResolvedRuntime,
  sessionId: string,
  turnId: string,
  timeoutMs: number,
  started = rt.now(),
) {
  for (;;) {
    const turn = await readTurn(rt, sessionId, turnId);
    if (turn.state.status !== "running") return turn;
    if (rt.now() - started > timeoutMs) throw new Error(`Turn ${turnId} is still running after ${timeoutMs} ms`);
    await rt.sleep(500);
  }
}

// The Turn's state once its answers have been taken up: not `running`, and not
// only settling (isSettling). A new pause is returned like an end.
async function resumedState(rt: ResolvedRuntime, sessionId: string, turnId: string, timeoutMs: number) {
  const started = rt.now();
  for (;;) {
    const { state } = await stoppedTurn(rt, sessionId, turnId, timeoutMs, started);
    // Only a pause can be settling, so a Turn that ended needs no second read.
    if (state.status !== "paused" || rt.now() - started > timeoutMs) return state;
    if (!isSettling({ state, persisted: await persistedEvents(rt, sessionId, turnId) })) return state;
    await rt.sleep(500);
  }
}

async function persistedEvents(rt: ResolvedRuntime, sessionId: string, turnId: string): Promise<WireEvent[]> {
  const path = `/sessions/${sessionId}/turns/${turnId}/events`;
  const out: unknown[] = [];
  let token: string | null | undefined;
  do {
    const q = new URLSearchParams({ limit: String(EVENTS_PAGE_SIZE), ...(token ? { page_token: token } : {}) });
    const page = await httpApi<unknown[]>(rt, "GET", `${path}?${q}`);
    out.push(...page.data);
    // A full page with no word on whether more follow would silently cut the list.
    if (!page.pagination && page.data.length >= EVENTS_PAGE_SIZE)
      throw new Error(`GET ${path}: a full page without pagination`);
    token = page.pagination?.next_page_token;
  } while (token);
  return z.array(WireEventSchema).parse(out);
}

// The events of `persisted` that no segment in `before` had.
function unseen(before: TurnRun, persisted: WireEvent[]): WireEvent[] {
  const seen = new Set(before.persisted.map((e) => e.id));
  return persisted.filter((e) => !e.id || !seen.has(e.id));
}

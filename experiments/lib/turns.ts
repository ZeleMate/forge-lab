// Drives Turns in Experiment Sessions (#12): starts one over the SSE stream,
// follows it to its end or its next pause, sends the answers pause.ts decides on
// (or waits for the person at the TrueForge UI), and reads back what was persisted.
//
// These functions act on whatever Session they're given, so callers must pass
// only Sessions they opened with openInlineExperimentSession. An Experiment gets
// them through `ctx` (experiment.ts), which checks that.

import { allEvents, api, ORIGIN, request } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import type { ExpectedFile } from "./expected";
import { answerPause, isSettling } from "./pause";
import { type SseEvent, sseRequest } from "./stream";
import {
  type PauseLog,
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
): Promise<TurnRun[]> {
  const runs = [await startTurn(sessionId, [{ type: "user.message", content }], previousTurnId, timeoutMs)];
  for (let pauses = 0; ; pauses++) {
    const outcome = answerPause(wholeTurn(runs), plan);
    if (outcome.kind === "none") return runs;
    log.questions.push(...outcome.questions);
    log.approvals.push(...outcome.approvals);
    // The question is the outcome: nothing is sent, and the Turn stays paused.
    if (outcome.kind === "stopped") return runs;
    if (pauses === MAX_PAUSES) throw new Error(`more than ${MAX_PAUSES} pauses in one message`);
    const answered = await answerTurn(sessionId, runs, outcome.events, timeoutMs);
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
): Promise<TurnRun> {
  const started = Date.now();
  const body = { input, stream: true, ...(previousTurnId ? { previous_turn_id: previousTurnId } : {}) };
  const stream = await followStream("POST", `/sessions/${sessionId}/turns`, started, timeoutMs, body);
  if (stream.refused) throw new Error(`POST turns -> ${stream.refused}`);
  const wallMs = Date.now() - started;

  // A wire change (a renamed key) fails here, loudly, rather than being guessed around.
  const created = TurnCreatedSchema.safeParse(stream.streamed.find((s) => s.event.type === "turn.created")?.event);
  if (!created.success) throw new Error(`the stream's turn.created has no turn_id: ${created.error.message}`);
  const turnId = created.data.turn_id;
  return {
    turnId,
    previousTurnId,
    state: (await stoppedTurn(sessionId, turnId, settleMs(stream.sawEnd, started, timeoutMs))).state,
    wallMs,
    streamed: stream.streamed,
    persisted: await persistedEvents(sessionId, turnId),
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
): Promise<Answered> {
  const paused = wholeTurn(before);
  const started = Date.now();
  const res = await request("POST", `/sessions/${sessionId}/turns/${paused.turnId}/events`, { events });
  const body = res.text.slice(0, 500);
  if (res.status >= 400) return { status: res.status, body, run: null };
  return { status: res.status, body, run: await followTurn(sessionId, paused, started, timeoutMs) };
}

// The Turn's events after `paused`, from its subscribe stream, until it ends or
// pauses again. The cursor is the last event the paused segments saw, so the
// stream starts with the answers just posted.
async function followTurn(sessionId: string, paused: TurnRun, started: number, timeoutMs: number): Promise<TurnRun> {
  const cursor = paused.persisted.at(-1)?.id;
  const q = new URLSearchParams(cursor ? { after_event_id: cursor } : {});
  const path = `/sessions/${sessionId}/turns/${paused.turnId}/subscribe?${q}`;
  // A paused Turn TrueForge offloaded may have no live stream left, or not the
  // cursor (a 400). `streamed` is empty then; its persisted events still say what
  // happened, read once it settles.
  const { streamed, sawEnd } = await followStream("GET", path, started, timeoutMs);
  const state = await resumedState(sessionId, paused.turnId, settleMs(sawEnd, started, timeoutMs));
  return {
    turnId: paused.turnId,
    previousTurnId: paused.previousTurnId,
    state,
    wallMs: Date.now() - started,
    streamed,
    persisted: unseen(paused, await persistedEvents(sessionId, paused.turnId)),
  };
}

// Waits for the person at the TrueForge UI to answer the paused Turn `paused`
// (every segment of it so far), then for the Turn to stop running: it ends, or
// pauses again. The segment holds only the events since `paused`.
export async function waitForUser(sessionId: string, paused: readonly TurnRun[]): Promise<TurnRun | undefined> {
  const turn = wholeTurn(paused);
  console.log(`\nYour turn: answer the Approval in TrueForge's UI, ${ORIGIN}/sessions/${sessionId}`);
  const started = Date.now();
  for (;;) {
    const { state } = await readTurn(sessionId, turn.turnId);
    const persisted = await persistedEvents(sessionId, turn.turnId);
    const fresh = unseen(turn, persisted);
    // The person's answer is a `user.*` event on the Turn itself.
    const answered = fresh.some((e) => e.type.startsWith("user."));
    if (answered && state.status !== "running" && !isSettling({ state, persisted })) {
      console.log(`Got it: Turn ${turn.turnId} is ${state.status}.`);
      return {
        turnId: turn.turnId,
        previousTurnId: turn.previousTurnId,
        state,
        wallMs: Date.now() - started, // includes the time the person took to answer
        streamed: [],
        persisted: fresh,
      };
    }
    if (Date.now() - started > USER_TIMEOUT_MS) {
      console.log(`No answer to Turn ${turn.turnId} after ${USER_TIMEOUT_MS / 60_000} min.`);
      return undefined;
    }
    await Bun.sleep(USER_POLL_MS);
  }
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
function settleMs(sawEnd: boolean, started: number, timeoutMs: number): number {
  return sawEnd ? SETTLE_MS : Math.max(SETTLE_MS, timeoutMs - (Date.now() - started));
}

async function readTurn(sessionId: string, turnId: string) {
  return TurnSchema.parse((await api<unknown>("GET", `/sessions/${sessionId}/turns/${turnId}`)).data);
}

// The Turn once it isn't `running`. Throws if it never stops, since the checks
// would read a half-finished Turn as a finished one.
async function stoppedTurn(sessionId: string, turnId: string, timeoutMs: number, started = Date.now()) {
  for (;;) {
    const turn = await readTurn(sessionId, turnId);
    if (turn.state.status !== "running") return turn;
    if (Date.now() - started > timeoutMs) throw new Error(`Turn ${turnId} is still running after ${timeoutMs} ms`);
    await Bun.sleep(500);
  }
}

// The Turn's state once its answers have been taken up: not `running`, and not
// only settling (isSettling). A new pause is returned like an end.
async function resumedState(sessionId: string, turnId: string, timeoutMs: number) {
  const started = Date.now();
  for (;;) {
    const { state } = await stoppedTurn(sessionId, turnId, timeoutMs, started);
    // Only a pause can be settling, so a Turn that ended needs no second read.
    if (state.status !== "paused" || Date.now() - started > timeoutMs) return state;
    if (!isSettling({ state, persisted: await persistedEvents(sessionId, turnId) })) return state;
    await Bun.sleep(500);
  }
}

async function persistedEvents(sessionId: string, turnId: string): Promise<WireEvent[]> {
  return z.array(WireEventSchema).parse(await allEvents(sessionId, turnId));
}

// The events of `persisted` that no segment in `before` had.
function unseen(before: TurnRun, persisted: WireEvent[]): WireEvent[] {
  const seen = new Set(before.persisted.map((e) => e.id));
  return persisted.filter((e) => !e.id || !seen.has(e.id));
}

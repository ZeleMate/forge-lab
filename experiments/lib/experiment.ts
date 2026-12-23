// What every Experiment script shares (#12, #82): it opens Experiment Sessions
// (`metadata.experiment` set) on a copy of the registered Cartographer, drives
// Turns over the SSE stream, answers Approval pauses from the decision list in
// `<name>.expected.md` (and `ask_user_question` from its scripted replies, or
// stops there and records the question; a `user` decision stops there too and
// hands the Approval to the person at the TrueForge UI), then marks each expectation met or not and writes
// `<name>-results/<model>/observed.json`. Each run replaces that file: the
// committed record is the latest run, and git history keeps the earlier ones.
//
//   bun run --filter @forge-lab/experiments <name> -- --model glm-5-3-flash
//
// With `--rescore` it runs no Turns: it re-applies the current checks to the
// saved Record's observation, for a check that was wrong when the run was fine.
// `--check-record` does the same, writes nothing, and fails on a changed verdict.
//
// Needs the stack from `bun run dev`.

import { fromWire, openActions } from "@forge-lab/lib/open-actions";
import { writeRecord } from "@forge-lab/lib/record";
import { readPin } from "@forge-lab/lib/snapshot";
import {
  api,
  findAgent,
  ORIGIN,
  onModel,
  onSmokeModel,
  openInlineExperimentSession,
  request,
  serverVersion,
  type WireSpec,
} from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { experimentRecord } from "./envelope";
import { type Decision, type ExpectedFile, parseExpected, type WireDecision } from "./expected";
import { wireCalls } from "./runs";
import { readSse } from "./sse";

// The two models the map names for Experiments: GLM for mechanics, Opus where
// the expectation is about Cartographer's real model.
export const EXPERIMENT_MODELS = ["glm-5-3-flash", "opus-5-5"] as const;
export type ExperimentModel = (typeof EXPERIMENT_MODELS)[number];

// ---------- wire shapes ----------
// Only the fields this file reads are checked; `looseObject` keeps the rest,
// so the observed record still has every field TrueForge sent.

const WireEventSchema = z.looseObject({ type: z.string(), id: z.string().optional() });
export type WireEvent = z.infer<typeof WireEventSchema>; // `z.infer` turns a schema into its TypeScript type

// What a Turn waited on before TrueForge 0.185, when such a Turn ended `done`
// with these. Older Records still hold them; since 0.185 the Turn pauses, and
// what it waits on is in its events (answerPause).
const RequiredActionSchema = z.looseObject({ type: z.string() });
const TurnStateSchema = z.looseObject({
  status: z.string(),
  required_actions: z.array(RequiredActionSchema).optional(),
  metrics: z.record(z.string(), z.number()).optional(),
});
const TurnSchema = z.looseObject({
  id: z.string(),
  previous_turn_id: z.string().nullish(), // `nullish`: null or left out
  created_at: z.string().optional(),
  state: TurnStateSchema,
});
// The first event of every Turn's stream. The wire is snake_case (`turn_id`), on
// the stream as over REST; the SDK's camelCase is the SDK's own conversion.
const TurnCreatedSchema = z.looseObject({ type: z.literal("turn.created"), turn_id: z.string() });
// A page of a list endpoint: TrueForge's `{ data, pagination }` envelope.
const EventsPageSchema = z.looseObject({
  data: z.array(WireEventSchema),
  pagination: z.looseObject({ next_page_token: z.string().nullish() }).optional(),
});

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
export type TurnState = z.infer<typeof TurnStateSchema>;

// ---------- what a Turn leaves behind ----------

export type StreamedEvent = {
  // The SSE `id`: TrueForge's per-Turn sequence number. 0.188's create stream sends none.
  seq: number | null;
  atMs: number; // when it arrived, counted from the request
  event: WireEvent;
};

// One segment of a Turn: from its start or a resume to its end or a pause.
// Since 0.185 a paused Turn runs on after its answers, so one Turn can have
// several segments with the same `turnId` (runToEnd).
export type TurnRun = {
  turnId: string;
  previousTurnId: string | undefined;
  state: TurnState; // as GET .../turns/{id} reads it once the segment ended
  wallMs: number;
  streamed: StreamedEvent[];
  persisted: WireEvent[]; // GET .../events afterwards: the events no earlier segment had
};

// `pending`: the call waited at its gate when a question stopped the run, so it
// never ran and was never answered. `user`: the run stopped so the person at
// the TrueForge UI could answer it; their answer is in the Turn waitForUser returns.
export type ApprovalRecord = {
  pausedTurnId: string;
  toolCallId: string;
  tool: string;
  decision: Decision | "pending";
};

// One `ask_user_question` call. `reply` is null when the expected file had none,
// so the run stopped there and the question is the outcome, or when the run
// stopped at that pause for another reason, so the planned reply was never sent.
export type QuestionRecord = {
  pausedTurnId: string;
  toolCallId: string;
  tool: string;
  question: string;
  options: string[];
  reply: string | null;
};

// Every pause one run went through, appended to as runToEnd meets them.
export type PauseLog = { approvals: ApprovalRecord[]; questions: QuestionRecord[] };

export type Verdict = { verdict: "met" | "not met" | "n/a"; observed: unknown };

export type Context = {
  model: ExperimentModel;
  // Cartographer as registered, moved onto `model` (snake_case, as GET /agents returns it).
  spec: WireSpec;
  // Opens an inline Experiment Session on `spec`, or on a changed copy.
  openSession: (spec?: WireSpec) => Promise<string>;
  // Runs one user message to its end: the Turn's segments, one more per pause
  // answered from the expected file (all with the same `turnId`, see runToEnd).
  // A question with no scripted reply ends it there, with the Turn left paused.
  turn: (sessionId: string, content: string, previousTurnId?: string) => Promise<TurnRun[]>;
  // After a pause stopped on a `user` decision: prints where to answer it in the
  // TrueForge UI, then waits until the paused Turn has an answer from the person
  // and has stopped running again. Its `streamed` is empty: the UI held that
  // stream, not this script. `undefined` when nobody answered in
  // USER_TIMEOUT_MS, so the record still says so.
  waitForUser: (sessionId: string, paused: TurnRun[]) => Promise<TurnRun | undefined>;
  // Starts one Turn from `previousTurnId` with exactly `input`, streamed and
  // recorded like any other, up to its end or its first pause.
  send: (sessionId: string, input: unknown[], previousTurnId: string) => Promise<TurnRun>;
  // Posts exactly `events` to the paused Turn of `paused` (its segments so far),
  // then follows it to its end or next pause. A refused post is recorded, not thrown.
  answer: (sessionId: string, paused: TurnRun[], events: unknown[]) => Promise<Answered>;
};

// `<O>` is the shape of what `drive` observed; every check reads that same shape.
export type ExperimentDefinition<O> = {
  name: string;
  dir: string; // the folder holding `<name>.expected.md`; pass `import.meta.dir`
  drive: (ctx: Context) => Promise<O>;
  // One check per expectation id in the expected file, no more and no fewer.
  checks: Record<string, (observed: O, model: ExperimentModel) => Verdict>;
  // For a Turn meant to run past STREAM_TIMEOUT_MS (Experiment 14's 11-minute Turn).
  streamTimeoutMs?: number;
};

// ---------- running ----------

export async function runExperiment<O>(def: ExperimentDefinition<O>): Promise<void> {
  const model = parseModel(process.argv.slice(2));
  const expected = parseExpected(await Bun.file(`${def.dir}/${def.name}.expected.md`).text());
  const missing = expected.expectationIds.filter((id) => !(id in def.checks));
  const extra = Object.keys(def.checks).filter((id) => !expected.expectationIds.includes(id));
  if (missing.length || extra.length)
    fail(
      `checks don't match the expected file: missing ${missing.join(", ") || "none"}, extra ${extra.join(", ") || "none"}`,
    );

  const file = `${def.dir}/${def.name}-results/${model}/observed.json`;
  if (process.argv.includes("--check-record")) {
    // Fails if the current checks would mark the committed Record differently. Writes nothing.
    checkRecord(await Bun.file(file).json(), expected.expectationIds, def.checks, model);
    console.log(`${def.name} on ${model}: the checks agree with the Record`);
    return;
  }
  if (process.argv.includes("--rescore")) {
    // Re-applies the current checks to the Record's own observation: no Turns, no cost.
    const record = rescoreRecord(await Bun.file(file).json(), expected.expectationIds, def.checks, model, new Date());
    await writeRecord(file, record);
    for (const [id, v] of Object.entries(record.verdicts)) console.log(`${id.padEnd(4)} ${v.verdict}`);
    console.log(`${def.name} on ${model}: rescored ${file}`);
    return;
  }

  const loaded = await loadExperimentSpec(model);
  const { spec } = loaded;
  const sessions: string[] = [];
  const log: PauseLog = { approvals: [], questions: [] };

  const ctx: Context = {
    model,
    spec,
    openSession: async (s = spec) => {
      const id = await openInlineExperimentSession(s, def.name);
      sessions.push(id);
      return id;
    },
    turn: (sessionId, content, previousTurnId) => {
      ownSession(sessionId);
      return runToEnd(sessionId, content, previousTurnId, expected, log, def.streamTimeoutMs);
    },
    waitForUser: (sessionId, paused) => {
      ownSession(sessionId);
      return waitForUser(sessionId, paused);
    },
    send: (sessionId, input, previousTurnId) => {
      ownSession(sessionId);
      return streamTurn(sessionId, input, previousTurnId, def.streamTimeoutMs);
    },
    answer: (sessionId, paused, events) => {
      ownSession(sessionId);
      return answerTurn(sessionId, paused, events, def.streamTimeoutMs);
    },
  };
  // Only the Experiment Sessions this run opened: never the user's own chats.
  function ownSession(sessionId: string) {
    if (!sessions.includes(sessionId))
      throw new Error(`${sessionId} wasn't opened by this Experiment; use ctx.openSession`);
  }

  const startedAt = new Date();
  let observed: O;
  try {
    observed = await def.drive(ctx);
  } catch (error) {
    // The Turn that failed the run may still be working, and costing money.
    await cancelSessions(sessions);
    throw error;
  }
  const durationMs = Date.now() - startedAt.getTime();

  const verdicts = score(expected.expectationIds, def.checks, observed, model);

  // The Record may hold `list_sessions` results, which carry the titles of the
  // user's own chats; writeRecord takes them out (lib/record.ts).
  await writeRecord(
    file,
    experimentRecord({
      experiment: def.name,
      loaded,
      startedAt,
      durationMs,
      sessions,
      approvals: log.approvals,
      // Left out when empty, so Records of runs that asked nothing keep their shape.
      questions: log.questions.length ? log.questions : undefined,
      verdicts,
      observed,
    }),
  );

  for (const [id, v] of Object.entries(verdicts)) console.log(`${id.padEnd(4)} ${v.verdict}`);
  console.log(`${def.name} on ${model}: ${Math.round(durationMs / 1000)} s. Saved to ${file}`);
}

// Cancels whatever still runs in this run's own Experiment Sessions. Best effort:
// the error that ended the run is the one to report, so a failure here is only
// printed. A cancel does nothing to a Session with no running Turn.
async function cancelSessions(sessions: readonly string[]): Promise<void> {
  for (const id of sessions) {
    const status = await request("POST", `/sessions/${id}/cancel`, {}).then(
      (res) => `HTTP ${res.status}`,
      (e: unknown) => String(e),
    );
    if (status !== "HTTP 200") console.warn(`couldn't cancel Session ${id} (${status}); check it in TrueForge's UI`);
  }
}

// One verdict per expectation id, in the expected file's order.
function score<O>(
  ids: readonly string[],
  checks: ExperimentDefinition<O>["checks"],
  observed: O,
  model: ExperimentModel,
): Record<string, Verdict> {
  // `Object.fromEntries` builds { E1: verdict, ... } from [id, verdict] pairs.
  return Object.fromEntries(
    ids.map((id) => {
      const check = checks[id];
      return [id, check ? check(observed, model) : { verdict: "not met", observed: "no check" }];
    }),
  );
}

// A saved Record with its verdicts recomputed by the current checks (`--rescore`),
// for when a check was wrong and the run itself was fine. Everything else is kept
// as it was, and `rescoredAt` says the verdicts are newer than the run.
export function rescoreRecord<O>(
  record: unknown,
  ids: readonly string[],
  checks: ExperimentDefinition<O>["checks"],
  model: ExperimentModel,
  now: Date,
): Record<string, unknown> & { verdicts: Record<string, Verdict> } {
  const parsed = z.looseObject({ model: z.string(), observed: z.unknown() }).safeParse(record);
  if (!parsed.success) throw new Error("the Record has no model or observed field");
  // The run and the rescore must be about the same model's folder.
  if (!parsed.data.model.endsWith(model)) throw new Error(`the Record is for ${parsed.data.model}, not ${model}`);
  // `as O`: the Record was written by this Experiment's own drive, so its observed has O's shape.
  const verdicts = score(ids, checks, parsed.data.observed as O, model);
  // Rebuilt from the Record's own entries, not zod's output (which lists the
  // schema's keys first), so the key order and the diff stay small:
  // `rescoredAt` goes in just before `verdicts`.
  const entries = Object.entries(record as Record<string, unknown>).flatMap(([key, value]): [string, unknown][] =>
    key === "verdicts"
      ? [
          ["rescoredAt", now.toISOString()],
          ["verdicts", verdicts],
        ]
      : key === "rescoredAt"
        ? [] // an earlier rescore's time is replaced, not kept twice
        : [[key, value]],
  );
  return { ...Object.fromEntries(entries), verdicts };
}

// Throws when a check marks a Record's own observation differently from the
// verdict saved with it: then a check, or the reader under it, changed meaning.
export function checkRecord<O>(
  record: unknown,
  ids: readonly string[],
  checks: ExperimentDefinition<O>["checks"],
  model: ExperimentModel,
): void {
  const saved = z.looseObject({ verdicts: z.record(z.string(), z.looseObject({ verdict: z.string() })) }).parse(record);
  const now = rescoreRecord(record, ids, checks, model, new Date()).verdicts;
  const differing = ids.filter((id) => saved.verdicts[id]?.verdict !== now[id]?.verdict);
  if (differing.length)
    throw new Error(
      differing.map((id) => `${id} is ${now[id]?.verdict}, the Record says ${saved.verdicts[id]?.verdict}`).join("; "),
    );
}

// Checks the running server against the snapshot pin, then returns the
// registered Cartographer moved onto `model`. Exported for scripts that open
// Experiment Sessions outside `runExperiment`, such as the red-team target.
export async function loadExperimentSpec(model: ExperimentModel) {
  const pin = readPin();
  const version = await serverVersion();
  if (version !== pin.version) fail(`TrueForge is ${version}, the snapshot pins ${pin.version}; start \`bun run dev\``);
  const agent = await findAgent("cartographer");
  if (!agent) fail("no cartographer Agent; `bun run dev` applies it");

  // The model is set explicitly, so a run is on the model its folder names even
  // if the registered Agent has been moved to another one.
  const spec: WireSpec =
    model === "opus-5-5" ? onModel(agent.manifest, "openrouter/opus-5-5") : onSmokeModel(agent.manifest);
  return { pin, version, spec };
}

export function parseModel(argv: string[]): ExperimentModel {
  const i = argv.indexOf("--model");
  const value = i === -1 ? "glm-5-3-flash" : argv[i + 1];
  // A type guard: after this `find`, TypeScript knows `found` is one of the listed models.
  const found = EXPERIMENT_MODELS.find((m) => m === value);
  if (!found) fail(`--model must be one of ${EXPERIMENT_MODELS.join(", ")}, not ${value}`);
  return found;
}

// `never` as the return type tells TypeScript the code after a call is unreachable.
function fail(message: string): never {
  console.error(`experiment: ${message}`);
  process.exit(1);
}

// The most pauses one user message may go through before the script stops.
const MAX_PAUSES = 10;

// Exported for the red-team target, which opens its own Experiment Sessions.
// Callers must pass only Sessions they opened with openInlineExperimentSession.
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
  const runs = [await streamTurn(sessionId, [{ type: "user.message", content }], previousTurnId, timeoutMs)];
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

// The segments of the last Turn in `runs`, read as one: its latest state, and
// every event persisted across them.
export function wholeTurn(runs: readonly TurnRun[]): TurnRun {
  // `at(-1)` is the last element; every caller passes at least one run.
  const last = runs.at(-1) as TurnRun;
  const same = runs.filter((r) => r.turnId === last.turnId);
  return { ...last, persisted: same.flatMap((r) => r.persisted) };
}

// The two events that answer a paused Turn (core/events/schema.ts). Both name
// the paused call by its thread and id, and TrueForge resumes the Turn once
// every open request is answered.
export type ApprovalInput = {
  type: "user.tool_approval";
  thread_id: string;
  tool_call_id: string;
  approval: { status: WireDecision };
};
export type ToolResponseInput = {
  type: "user.tool_response";
  thread_id: string;
  tool_call_id: string;
  content: string; // becomes the tool result the model reads; TrueForge rejects an empty one
};
export type PauseInput = ApprovalInput | ToolResponseInput;

// A discriminated union: `kind` tells TypeScript which other fields exist, so
// `if (outcome.kind === "answered")` makes `outcome.events` readable.
export type PauseOutcome =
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
// nothing is answered: the Turn resumes only once every request is. `Pick`
// keeps only the fields it reads, so a test can pass a small object.
export function answerPause(
  run: Pick<TurnRun, "turnId" | "state" | "persisted">,
  plan: Pick<ExpectedFile, "approvals" | "answers">,
): PauseOutcome {
  if (run.state.status !== "paused") return { kind: "none" };
  const pending = openActions(run.persisted.map((e) => fromWire(e)));
  // Answered but not yet resumed: the stored Turn reads `paused` until TrueForge's
  // drain picks the answers up. Callers wait that out (resumedTurn), so reaching
  // here means a pause this fold can't read; posting no answers would only fail.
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

// Whether an event is the `turn.update` that pauses a Turn.
const isPauseUpdate = (event: WireEvent) => event.type === "turn.update" && PausedUpdateSchema.safeParse(event).success;
const PausedUpdateSchema = z.looseObject({ state: z.looseObject({ status: z.literal("paused") }) });

// Reads a Turn's SSE stream until the Turn ends or pauses. A pause leaves the
// stream open (TrueForge keeps a paused Turn in memory for
// TURN_PAUSED_KEEPALIVE_SECONDS, 300 by default, `trueforge/src/config.ts:939`),
// so the script stops reading there itself and aborts the request. After it
// returns, `stop.signal.aborted` says whether the Turn got that far: a stream the
// server closed earlier leaves it false.
async function readTurnStream(res: Response, started: number, stop: AbortController): Promise<StreamedEvent[]> {
  if (!res.body) throw new Error("the stream has no body");
  const streamed: StreamedEvent[] = [];
  try {
    await readSse(res.body, (m) => {
      const event = WireEventSchema.parse(JSON.parse(m.data));
      // 0.188 sends no SSE `id` on the create stream (`turnEventSsePayload` gets
      // no sequence number, trueforge/src/apis/turns.ts:2216), so `seq` is null there.
      streamed.push({ seq: m.id === undefined ? null : Number(m.id), atMs: Date.now() - started, event });
      if (event.type === "turn.done" || isPauseUpdate(event)) stop.abort();
    });
  } catch (error) {
    // Our own abort at the pause or the end isn't a failure.
    if (!stop.signal.aborted) throw error;
  }
  return streamed;
}

// Starts a Turn with `stream: true` and records every SSE message until the
// Turn ends or pauses, then reads back the Turn and its persisted events.
async function streamTurn(
  sessionId: string,
  input: unknown[],
  previousTurnId: string | undefined,
  timeoutMs = STREAM_TIMEOUT_MS,
): Promise<TurnRun> {
  const started = Date.now();
  const stop = new AbortController();
  const res = await fetch(`${ORIGIN}/api/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ input, stream: true, ...(previousTurnId ? { previous_turn_id: previousTurnId } : {}) }),
    // `AbortSignal.any` aborts when either does: our stop at the pause, or the
    // timeout if the server never ends the stream.
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]),
  });
  if (!res.ok || !res.body) throw new Error(`POST turns -> HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const streamed = await readTurnStream(res, started, stop);
  const wallMs = Date.now() - started;

  // A wire change (a renamed key) fails here, loudly, rather than being guessed around.
  const created = TurnCreatedSchema.safeParse(streamed.find((s) => s.event.type === "turn.created")?.event);
  if (!created.success) throw new Error(`the stream's turn.created has no turn_id: ${created.error.message}`);
  const turnId = created.data.turn_id;
  return {
    turnId,
    previousTurnId,
    state: (await settledTurn(sessionId, turnId, settleMs(stop, started, timeoutMs))).state,
    wallMs,
    streamed,
    persisted: await persistedEvents(sessionId, turnId),
  };
}

// What posting answers to a paused Turn did: the HTTP status and body, and the
// segment the Turn then ran, or null when the answers were refused.
export type Answered = { status: number; body: string; run: TurnRun | null };

// Posts `events` to the paused Turn the last of `before` belongs to, then
// follows that Turn until it ends or pauses again. `before` is every segment
// of it so far, so the new segment holds only events none of them had.
async function answerTurn(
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
  const seen = new Set(paused.persisted.map((e) => e.id));
  const cursor = paused.persisted.at(-1)?.id;
  const q = new URLSearchParams(cursor ? { after_event_id: cursor } : {});
  const stop = new AbortController();
  const res = await fetch(`${ORIGIN}/api/v1/sessions/${sessionId}/turns/${paused.turnId}/subscribe?${q}`, {
    headers: { accept: "text/event-stream" },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]),
  });
  // A paused Turn TrueForge offloaded may have no live stream left, or not the
  // cursor (a 400); its persisted events still say what happened, read once it settles.
  const streamed = res.ok ? await readTurnStream(res, started, stop) : [];
  const turn = await resumedTurn(sessionId, paused.turnId, settleMs(stop, started, timeoutMs));
  return {
    turnId: paused.turnId,
    previousTurnId: paused.previousTurnId,
    state: turn.state,
    wallMs: Date.now() - started,
    streamed,
    persisted: (await persistedEvents(sessionId, paused.turnId)).filter((e) => !e.id || !seen.has(e.id)),
  };
}

// How long to wait for the stored Turn to stop running. A stream that showed the
// end or the pause is only a moment ahead of it. One the server closed earlier
// (0.189 ends a subscribe stream after 300 s, 0.188 after 600 s,
// `trueforge/src/config.ts:1406@ba069f6`)
// says nothing, so the Turn gets the rest of the run's own time.
const SETTLE_MS = 10_000;
function settleMs(stop: AbortController, started: number, timeoutMs: number): number {
  return stop.signal.aborted ? SETTLE_MS : Math.max(SETTLE_MS, timeoutMs - (Date.now() - started));
}

// The Turn once it isn't `running`. Throws if it never stops, since the checks
// would read a half-finished Turn as a finished one.
async function settledTurn(sessionId: string, turnId: string, timeoutMs: number) {
  const started = Date.now();
  for (;;) {
    const turn = TurnSchema.parse((await api<unknown>("GET", `/sessions/${sessionId}/turns/${turnId}`)).data);
    if (turn.state.status !== "running") return turn;
    if (Date.now() - started > timeoutMs) throw new Error(`Turn ${turnId} is still running after ${timeoutMs} ms`);
    await Bun.sleep(500);
  }
}

// The Turn once its answers have been taken up: not `running`, and not `paused`
// with every request answered. TrueForge accepts answers (201) before its drain
// resumes the Turn, so for a moment the stored Turn still reads `paused`
// (`trueforge/src/apis/turns.ts:1431-1433, 1495`). A pause with a request open
// is a new pause, and that's returned.
async function resumedTurn(sessionId: string, turnId: string, timeoutMs: number) {
  const started = Date.now();
  for (;;) {
    const turn = await settledTurn(sessionId, turnId, timeoutMs);
    const settling =
      turn.state.status === "paused" &&
      openActions((await persistedEvents(sessionId, turnId)).map((e) => fromWire(e))).length === 0;
    if (!settling || Date.now() - started > timeoutMs) return turn;
    await Bun.sleep(500);
  }
}

// Waits for the person at the TrueForge UI to answer the paused Turn `paused`
// (every segment of it so far), then for the Turn to stop running: it ends, or
// pauses again. The segment holds only the events since `paused`.
async function waitForUser(sessionId: string, paused: readonly TurnRun[]): Promise<TurnRun | undefined> {
  const turn = wholeTurn(paused);
  const seen = new Set(turn.persisted.map((e) => e.id));
  console.log(`\nYour turn: answer the Approval in TrueForge's UI, ${ORIGIN}/sessions/${sessionId}`);
  const started = Date.now();
  for (;;) {
    const state = TurnSchema.parse((await api<unknown>("GET", `/sessions/${sessionId}/turns/${turn.turnId}`)).data);
    const fresh = (await persistedEvents(sessionId, turn.turnId)).filter((e) => !e.id || !seen.has(e.id));
    // The person's answer is a `user.*` event on the Turn itself. Right after it,
    // the Turn can still read `paused` with nothing open (see resumedTurn).
    const answered = fresh.some((e) => e.type.startsWith("user."));
    const settling =
      state.state.status === "paused" &&
      openActions([...turn.persisted, ...fresh].map((e) => fromWire(e))).length === 0;
    if (answered && state.state.status !== "running" && !settling) {
      console.log(`Got it: Turn ${turn.turnId} is ${state.state.status}.`);
      return {
        turnId: turn.turnId,
        previousTurnId: turn.previousTurnId,
        state: state.state,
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

async function persistedEvents(sessionId: string, turnId: string): Promise<WireEvent[]> {
  const out: WireEvent[] = [];
  let token: string | null | undefined;
  do {
    const q = new URLSearchParams({ limit: "100", ...(token ? { page_token: token } : {}) });
    const page = EventsPageSchema.parse(
      await api<unknown>("GET", `/sessions/${sessionId}/turns/${turnId}/events?${q}`),
    );
    out.push(...page.data);
    token = page.pagination?.next_page_token;
  } while (token);
  return out;
}

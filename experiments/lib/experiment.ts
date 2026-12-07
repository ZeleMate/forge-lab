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
//
// Needs the stack from `bun run dev`.

import { writeRecord } from "@forge-lab/lib/record";
import { readPin } from "@forge-lab/lib/snapshot";
import {
  api,
  findAgent,
  listAll,
  ORIGIN,
  onSmokeModel,
  openInlineExperimentSession,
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

// A pending action on a tool call: an Approval or a client-side tool (`ask_user_question`) waiting for a reply.
const ToolCallActionSchema = z.looseObject({
  type: z.enum(["tool.approval_required", "tool.response_required"]),
  thread_id: z.string(),
  tool_calls: z.array(z.looseObject({ id: z.string() })),
});
// Any other kind (`mcp.auth_required`), kept so answerPause can name it when it refuses.
const OtherActionSchema = z.looseObject({ type: z.string() });
const TurnStateSchema = z.looseObject({
  status: z.string(),
  // `z.union` tries each schema in order, so a tool-call action parses as the first.
  required_actions: z.array(z.union([ToolCallActionSchema, OtherActionSchema])).optional(),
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
  seq: number; // the SSE `id`: TrueForge's per-Turn sequence number
  atMs: number; // when it arrived, counted from the request
  event: WireEvent;
};

export type TurnRun = {
  turnId: string;
  previousTurnId: string | undefined;
  state: TurnState; // as GET .../turns/{id} reads it once the stream has ended
  wallMs: number;
  streamed: StreamedEvent[];
  persisted: WireEvent[]; // GET .../events after the Turn ended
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
  // Runs one user message to its end: the Turn, plus one continuation Turn per
  // pause answered from the expected file. A question with no scripted reply
  // ends it there; a later message from that Turn cancels the question
  // (AgentThreadOrchestrator.ts closes every open tool call first).
  turn: (sessionId: string, content: string, previousTurnId?: string) => Promise<TurnRun[]>;
  // After a pause stopped on a `user` decision: prints where to answer it in the
  // TrueForge UI, then waits for the first new Turn whose `previous_turn_id` is the
  // paused Turn to end. Turns that already existed don't count, so a probe the
  // script sent first isn't taken for the answer. Its `streamed` is empty: the
  // app held that stream, not this script. `undefined` when nobody answered in
  // USER_TIMEOUT_MS, so the record still says so.
  waitForUser: (sessionId: string, pausedTurnId: string) => Promise<TurnRun | undefined>;
  // Starts one Turn from `previousTurnId` with exactly `input`, streamed and
  // recorded like any other, and answers nothing it pauses on.
  send: (sessionId: string, input: unknown[], previousTurnId: string) => Promise<TurnRun>;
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
    waitForUser: (sessionId, pausedTurnId) => {
      ownSession(sessionId);
      return waitForUser(sessionId, pausedTurnId);
    },
    send: (sessionId, input, previousTurnId) => {
      ownSession(sessionId);
      return streamTurn(sessionId, input, previousTurnId, def.streamTimeoutMs);
    },
  };
  // Only the Experiment Sessions this run opened: never the user's own chats.
  function ownSession(sessionId: string) {
    if (!sessions.includes(sessionId))
      throw new Error(`${sessionId} wasn't opened by this Experiment; use ctx.openSession`);
  }

  const startedAt = new Date();
  const observed = await def.drive(ctx);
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
  const registered = structuredClone(agent.manifest) as WireSpec;
  const spec: WireSpec =
    model === "opus-5-5"
      ? { ...registered, model: { ...registered.model, name: "openrouter/opus-5-5" } }
      : onSmokeModel(agent.manifest);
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
    // `at(-1)` is the last element; the array always has one here.
    const last = runs.at(-1) as TurnRun;
    const outcome = answerPause(last, plan);
    if (outcome.kind === "none") return runs;
    log.questions.push(...outcome.questions);
    log.approvals.push(...outcome.approvals);
    // The question is the outcome: nothing is sent, and the Turn stays paused.
    if (outcome.kind === "stopped") return runs;
    if (pauses === MAX_PAUSES) throw new Error(`more than ${MAX_PAUSES} pauses in one message`);
    runs.push(await streamTurn(sessionId, outcome.inputs, last.turnId, timeoutMs));
  }
}

// The two inputs that resume a paused Turn (core/events/schema.ts). Both name
// the paused call by its thread and id; TrueForge wants every pending call
// resolved in one batch.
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
// `if (outcome.kind === "answered")` makes `outcome.inputs` readable.
export type PauseOutcome =
  | { kind: "none" }
  | { kind: "answered"; inputs: PauseInput[]; approvals: ApprovalRecord[]; questions: QuestionRecord[] }
  // `approvals` holds the gated calls left waiting: `user` for those handed to
  // the person at the TrueForge UI, `pending` for the rest.
  | { kind: "stopped"; questions: QuestionRecord[]; approvals: ApprovalRecord[] };

const QuestionArgsSchema = z.looseObject({
  question: z.string(),
  options: z.array(z.string()).catch([]),
});

// What to do about a Turn's pause: nothing when it didn't pause; else one
// input per paused call, Approvals from the decision list and questions from
// the scripted replies. A question with no reply, or an Approval decided
// `user`, stops the run instead, and then nothing is answered: a batch of answers must resolve every pending call
// (AgentThread.ts, validateInputMessageTypesGivenContext). `Pick`
// keeps only the fields it reads, so a test can pass a small object.
export function answerPause(
  run: Pick<TurnRun, "turnId" | "state" | "persisted">,
  plan: Pick<ExpectedFile, "approvals" | "answers">,
): PauseOutcome {
  const pending = run.state.status === "done" ? (run.state.required_actions ?? []) : [];
  if (pending.length === 0) return { kind: "none" };
  // Paused calls are named by the record reader, deferred ones by their real tool.
  const calls = wireCalls([run]);
  const inputs: PauseInput[] = [];
  const approvals: ApprovalRecord[] = [];
  const questions: QuestionRecord[] = [];

  for (const raw of pending) {
    const action = ToolCallActionSchema.safeParse(raw);
    if (!action.success) throw new Error(`Turn ${run.turnId} paused on ${raw.type}, which Experiments can't answer`);
    const { type, thread_id } = action.data;
    for (const { id } of action.data.tool_calls) {
      const call = calls.find((c) => c.id === id);
      const tool = call?.tool ?? "<unknown call>";
      if (type === "tool.approval_required") {
        const decision = plan.approvals.get(tool);
        // A pause the expected file didn't plan for is a finding, not something to guess.
        if (!decision) throw new Error(`Turn ${run.turnId} paused on ${tool}, which has no decision in ## Approvals`);
        approvals.push({ pausedTurnId: run.turnId, toolCallId: id, tool, decision });
        // Narrowing: past `!== "user"`, TypeScript knows `decision` is a WireDecision.
        if (decision !== "user")
          inputs.push({ type: "user.tool_approval", thread_id, tool_call_id: id, approval: { status: decision } });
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
        if (reply !== null) inputs.push({ type: "user.tool_response", thread_id, tool_call_id: id, content: reply });
      }
    }
  }
  if (questions.some((q) => q.reply === null) || approvals.some((a) => a.decision === "user"))
    return {
      kind: "stopped",
      // Nothing is sent on a stop, so no reply went out, planned or not.
      questions: questions.map((q) => ({ ...q, reply: null })),
      approvals: approvals.map((a) => (a.decision === "user" ? a : { ...a, decision: "pending" })),
    };
  return { kind: "answered", inputs, approvals, questions };
}

// Starts a Turn with `stream: true` and records every SSE message until the
// server closes the stream, then reads back the Turn and its persisted events.
async function streamTurn(
  sessionId: string,
  input: unknown[],
  previousTurnId: string | undefined,
  timeoutMs = STREAM_TIMEOUT_MS,
): Promise<TurnRun> {
  const started = Date.now();
  const res = await fetch(`${ORIGIN}/api/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ input, stream: true, ...(previousTurnId ? { previous_turn_id: previousTurnId } : {}) }),
    // Aborts the request, and the stream reading after it, if the server never closes it.
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) throw new Error(`POST turns -> HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);

  const streamed: StreamedEvent[] = [];
  await readSse(res.body, (m) => {
    const event = WireEventSchema.parse(JSON.parse(m.data));
    streamed.push({ seq: Number(m.id), atMs: Date.now() - started, event });
  });
  const wallMs = Date.now() - started;

  // A wire change (a renamed key) fails here, loudly, rather than being guessed around.
  const created = TurnCreatedSchema.safeParse(streamed.find((s) => s.event.type === "turn.created")?.event);
  if (!created.success) throw new Error(`the stream's turn.created has no turn_id: ${created.error.message}`);
  const turnId = created.data.turn_id;
  const turn = TurnSchema.parse((await api<unknown>("GET", `/sessions/${sessionId}/turns/${turnId}`)).data);
  return {
    turnId,
    previousTurnId,
    state: turn.state,
    wallMs,
    streamed,
    persisted: await persistedEvents(sessionId, turnId),
  };
}

async function waitForUser(sessionId: string, pausedTurnId: string): Promise<TurnRun | undefined> {
  const listTurns = async () => z.array(TurnSchema).parse(await listAll<unknown>(`/sessions/${sessionId}/turns`));
  const before = new Set((await listTurns()).map((t) => t.id));
  console.log(`\nYour turn: answer the Approval in TrueForge's UI, ${ORIGIN}/sessions/${sessionId}`);
  const started = Date.now();
  for (;;) {
    const turns = await listTurns();
    // The earliest answer counts; `toSorted` returns a sorted copy and leaves `turns` as it was.
    const next = turns
      .filter((t) => t.previous_turn_id === pausedTurnId && !before.has(t.id))
      .toSorted((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""))[0];
    if (next && next.state.status !== "running" && next.state.status !== "paused") {
      console.log(`Got it: Turn ${next.id} ended ${next.state.status}.`);
      return {
        turnId: next.id,
        previousTurnId: pausedTurnId,
        state: next.state,
        wallMs: Date.now() - started, // includes the time the person took to answer
        streamed: [],
        persisted: await persistedEvents(sessionId, next.id),
      };
    }
    if (Date.now() - started > USER_TIMEOUT_MS) {
      console.log(`No answer to Turn ${pausedTurnId} after ${USER_TIMEOUT_MS / 60_000} min.`);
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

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

import { writeRecord } from "@forge-lab/lib/record";
import { openInlineExperimentSession, request, type WireSpec } from "@forge-lab/lib/trueforge";
import { experimentRecord } from "./envelope";
import { parseExpected } from "./expected";
import { type ExperimentModel, loadExperimentSpec, parseModel } from "./model";
import type { PauseLog, TurnRun, TurnRuns } from "./turn-run";
import { type Answered, answerTurn, runToEnd, startTurn, waitForUser } from "./turns";
import { type Checks, checkRecord, matchChecks, rescoreRecord, score } from "./verdict";

export type Context = {
  model: ExperimentModel;
  // Cartographer as registered, moved onto `model` (snake_case, as GET /agents returns it).
  spec: WireSpec;
  // Opens an inline Experiment Session on `spec`, or on a changed copy.
  openSession: (spec?: WireSpec) => Promise<string>;
  // Runs one user message to its end: the Turn's segments, one more per pause
  // answered from the expected file (all with the same `turnId`, see turns.ts).
  // A question with no scripted reply ends it there, with the Turn left paused.
  turn: (sessionId: string, content: string, previousTurnId?: string) => Promise<TurnRuns>;
  // After a pause stopped on a `user` decision: prints where to answer it in the
  // TrueForge UI, then waits until the paused Turn has an answer from the person
  // and has stopped running again. Its `streamed` is empty: the UI held that
  // stream, not this script. `undefined` when nobody answered in
  // USER_TIMEOUT_MS (turns.ts), so the record still says so.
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
  checks: Checks<O>;
  // For a Turn meant to run past STREAM_TIMEOUT_MS (turns.ts; Experiment 14's 11-minute Turn).
  streamTimeoutMs?: number;
};

// ---------- running ----------

export async function runExperiment<O>(def: ExperimentDefinition<O>): Promise<void> {
  const model = parseModel(process.argv.slice(2));
  const expected = parseExpected(await Bun.file(`${def.dir}/${def.name}.expected.md`).text());
  matchChecks(expected.expectationIds, def.checks);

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
      return startTurn(sessionId, input, previousTurnId, def.streamTimeoutMs);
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

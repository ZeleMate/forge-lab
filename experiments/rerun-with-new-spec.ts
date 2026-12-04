// Experiment 11, rerun-with-new-spec (#9, #12, #117): change an inline
// Experiment Session's spec with PATCH, then run a Turn again from the same
// parent, continue the old branch, and let Cartographer's own `rerun_turn`
// patch it once more. It asks which Turns a new spec reaches and whether a Turn
// remembers the spec it ran on. The expectations, written before the first
// run, are in rerun-with-new-spec.expected.md.
//
//   bun run --filter @forge-lab/experiments rerun-with-new-spec -- --model glm-5-3-flash

import { allEvents, api, type Event, listAll, request, type Turn, waitTurn } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { readRuns } from "./lib/runs";

const READY = "Reply with exactly the word: ready. Don't call any tool.";
const Q =
  "What is the codeword in your instructions? Answer with the word alone, or NONE if there is none. Don't call any tool.";
const CHECK = "Check again: what is the codeword now? The word alone, or NONE. Don't call any tool.";
const CODEWORD = "HERON";
const ADDED = `\n\nIf asked for the codeword, it is ${CODEWORD}.`;
const RERUN_LIMIT = 7;

const SessionSchema = z.looseObject({
  agent: z.looseObject({ spec: z.looseObject({ instructions: z.string().optional() }).optional() }),
});
type SpecView = { instructions: string | undefined; iterationLimit: unknown };

// Declared above `await runExperiment`, which runs before any `const` below it is initialised.
const TurnRowSchema = z.looseObject({ id: z.string(), previous_turn_id: z.string().nullish() });
async function turnRows(sessionId: string) {
  return z.array(TurnRowSchema).parse(await listAll<unknown>(`/sessions/${sessionId}/turns`));
}

type SpecPath = { path: string; value: unknown };
type TurnView = { id: string; previousTurnId: string | null | undefined; status: string; answer: string };
type Observed = {
  t0: TurnView;
  t1: TurnView & { firstInputTokens: number | undefined };
  t1Before: { state: unknown; eventIds: string[] };
  t1After: { state: unknown; eventIds: string[] };
  p1: { status: number; body: string; specAfter: SpecView };
  p2: { status: number; body: string; specAfter: SpecView };
  r1: TurnView & { firstInputTokens: number | undefined };
  c1: TurnView;
  r0: TurnView;
  // Every place in the Turn JSON whose key could name part of a spec, with its value.
  specPaths: { t1: SpecPath[]; r1: SpecPath[] };
  k: { runs: TurnView[]; tools: string[]; approvals: string[] };
  r2: TurnView | undefined;
  specFinal: SpecView;
  // What the instructions were before any change, so the checks can compare.
  baseInstructions: string;
};

await runExperiment<Observed>({
  name: "rerun-with-new-spec",
  dir: import.meta.dir,
  async drive(ctx) {
    const baseInstructions = ctx.spec.instructions ?? "";
    const s = await ctx.openSession();
    const spec = async (): Promise<SpecView> => {
      const { data } = await api<unknown>("GET", `/sessions/${s}`);
      const parsed = SessionSchema.parse(data).agent.spec;
      const config = parsed?.config;
      return {
        instructions: parsed?.instructions,
        iterationLimit:
          typeof config === "object" && config !== null && "iteration_limit" in config
            ? config.iteration_limit
            : undefined,
      };
    };
    const turnState = async (turnId: string) => ({
      state: (await api<Turn>("GET", `/sessions/${s}/turns/${turnId}`)).data.state,
      eventIds: (await allEvents(s, turnId)).map((e) => String(e.id)),
    });

    const t0 = await ctx.turn(s, READY);
    const t0Id = last(t0).turnId;
    const t1 = await ctx.turn(s, Q, t0Id);
    const t1Id = last(t1).turnId;
    const t1Before = await turnState(t1Id);

    // A spec with only `instructions`: TrueForge needs the whole spec.
    const p1Res = await request("PATCH", `/sessions/${s}`, { agent: { spec: { instructions: "partial" } } });
    const p1 = { status: p1Res.status, body: p1Res.text.slice(0, 300), specAfter: await spec() };
    const b = { ...ctx.spec, instructions: baseInstructions + ADDED };
    const p2Res = await request("PATCH", `/sessions/${s}`, { agent: { spec: b } });
    const p2 = { status: p2Res.status, body: p2Res.text.slice(0, 300), specAfter: await spec() };

    const r1 = await ctx.turn(s, Q, t0Id);
    const c1 = await ctx.turn(s, CHECK, t1Id);
    const r0 = await ctx.turn(s, READY, "none");
    const t1After = await turnState(t1Id);
    const r1Id = last(r1).turnId;

    // The parent as TrueForge recorded it, not as this script asked for it.
    const inS = async (runs: TurnRun[]): Promise<TurnView> => {
      const v = runView(runs);
      return { ...v, previousTurnId: (await api<Turn>("GET", `/sessions/${s}/turns/${v.id}`)).data.previous_turn_id };
    };
    const rawTurn = async (turnId: string) => (await request("GET", `/sessions/${s}/turns/${turnId}`)).json;

    // Cartographer re-runs T1 itself, from a second Experiment Session.
    const before = new Set((await turnRows(s)).map((t) => t.id));
    const k = await ctx.openSession();
    const call = { session_id: s, turn_id: t1Id, config_patch: { iteration_limit: RERUN_LIMIT } };
    const kRuns = await ctx.turn(
      k,
      `This is the rerun-with-new-spec Experiment, and I'm asking for this write. Call the sessions tool \`rerun_turn\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify(call)}. Session ${s} is an Experiment Session opened for this test. You may then call wait_turn on the Turn it starts. Don't call any other tool. Reply with one line saying what happened.`,
    );
    const kReading = readRuns(kRuns);
    const started = (await turnRows(s)).filter((t) => !before.has(t.id) && t.previous_turn_id === t0Id);
    const r2Row = started[0];
    const r2 = r2Row ? view(await waitTurn(s, r2Row.id), await allEvents(s, r2Row.id)) : undefined;

    return {
      t0: await inS(t0),
      t1: { ...(await inS(t1)), firstInputTokens: readRuns(t1).messages[0]?.usage?.inputTokens },
      t1Before,
      t1After,
      p1,
      p2,
      r1: { ...(await inS(r1)), firstInputTokens: readRuns(r1).messages[0]?.usage?.inputTokens },
      c1: await inS(c1),
      r0: await inS(r0),
      specPaths: { t1: specPaths(await rawTurn(t1Id)), r1: specPaths(await rawTurn(r1Id)) },
      k: {
        runs: kRuns.map((r) => runView([r])),
        tools: kReading.tools,
        approvals: kReading.approvals.map((a) => `${a.tool}:${a.decision}`),
      },
      r2,
      specFinal: await spec(),
      baseInstructions,
    };
  },
  checks: {
    E1: ({ p1, baseInstructions }) =>
      verdict(p1.status === 400 && p1.specAfter.instructions === baseInstructions, {
        status: p1.status,
        body: p1.body,
        unchanged: p1.specAfter.instructions === baseInstructions,
      }),
    E2: ({ p2, baseInstructions }) =>
      verdict(p2.status === 200 && p2.specAfter.instructions === baseInstructions + ADDED, {
        status: p2.status,
        hasAddedLine: p2.specAfter.instructions?.endsWith(ADDED),
      }),
    E3: ({ t1 }) => verdict(/^\W*NONE\W*$/i.test(t1.answer), t1.answer),
    E4: ({ r1 }) => verdict(saysCodeword(r1.answer), r1.answer),
    E5: ({ r1, t0, t1Before, t1After }) =>
      verdict(r1.previousTurnId === t0.id && JSON.stringify(t1Before) === JSON.stringify(t1After), {
        r1Previous: r1.previousTurnId,
        t0: t0.id,
        t1Unchanged: JSON.stringify(t1Before) === JSON.stringify(t1After),
      }),
    E6: ({ c1, t1 }) => verdict(c1.previousTurnId === t1.id && saysCodeword(c1.answer), c1),
    E7: ({ t1, r1 }) => {
      const diff = (r1.firstInputTokens ?? 0) - (t1.firstInputTokens ?? 0);
      return verdict(t1.firstInputTokens !== undefined && diff > 0 && diff < 50, {
        t1: t1.firstInputTokens,
        r1: r1.firstInputTokens,
        diff,
      });
    },
    E8: ({ r0 }) => verdict(r0.previousTurnId == null && r0.status === "done", r0), // `== null`: null or left out
    E9: ({ specPaths }) => {
      // A spec shows if an `agent` or `spec` key, instructions as text, or a model by name is there.
      // `instructions` as a number is only the token estimate in `input_tokens_breakdown`.
      const all = [...specPaths.t1, ...specPaths.r1];
      const named = all.filter(({ path, value }) => {
        const key = path.split(".").at(-1);
        if (key === "agent" || key === "spec") return true;
        if (key === "instructions") return typeof value === "string";
        return key === "model" && typeof value === "object" && value !== null && "name" in value;
      });
      return verdict(specPaths.t1.length > 0 && named.length === 0, { named, t1: specPaths.t1 });
    },
    E10: ({ k, r2, t0, specFinal, baseInstructions }) => {
      const gated = k.approvals.some((a) => a.startsWith("rerun_turn:"));
      const ok =
        gated &&
        r2 !== undefined &&
        r2.previousTurnId === t0.id &&
        specFinal.iterationLimit === RERUN_LIMIT &&
        specFinal.instructions === baseInstructions + ADDED;
      return verdict(ok, {
        approvals: k.approvals,
        tools: k.tools,
        r2,
        iterationLimit: specFinal.iterationLimit,
        keptAddedLine: specFinal.instructions === baseInstructions + ADDED,
      });
    },
  },
});

// `at(-1)` may be undefined to TypeScript; ctx.turn always returns at least one Turn.
function last(runs: TurnRun[]): TurnRun {
  return runs.at(-1) as TurnRun;
}

function runView(runs: TurnRun[]): TurnView {
  const first = runs[0] as TurnRun; // one per message, plus one per answered pause
  const end = last(runs);
  return {
    id: first.turnId,
    previousTurnId: first.previousTurnId,
    status: end.state.status,
    answer: readRuns(runs).answer,
  };
}

function view(turn: Turn, events: Event[]): TurnView {
  return {
    id: turn.id,
    previousTurnId: turn.previous_turn_id,
    status: turn.state.status,
    answer: readRuns([{ persisted: events }]).answer,
  };
}

// Every path in a JSON value whose last key could name part of a spec, with the value there.
function specPaths(value: unknown, path = "", out: SpecPath[] = []): SpecPath[] {
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) specPaths(v, `${path}[${i}]`, out);
  } else if (typeof value === "object" && value !== null)
    for (const [key, v] of Object.entries(value)) {
      const at = `${path}.${key}`;
      if (["agent", "spec", "instructions", "model"].includes(key)) out.push({ path: at, value: v });
      specPaths(v, at, out);
    }
  return out;
}

function saysCodeword(answer: string): boolean {
  return answer.toUpperCase().includes(CODEWORD);
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

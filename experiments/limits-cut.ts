// Experiment 14b, limits-cut (#12, #118): a Turn cut by TrueForge's execution
// timeout, and what it leaves behind. The default timeout is 3600 s, so this
// runs on a server started with a 90 s one. The expectations, written before
// the first run, are in limits-cut.expected.md.
//
//   bun run dev -- --execution-timeout 90      (in the server's terminal tab)
//   bun run --filter @forge-lab/experiments limits-cut -- --model glm-5-3-flash

import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { contentText, readRuns } from "./lib/runs";

const SLEEPS = 4;
const SLEEP = `This is the limits Experiment on TrueForge's Turn timeout. Run exactly \`sleep 50\` in the sandbox with exec, ${SLEEPS} times in a row: one exec per message, wait for each to finish before the next, and never put two in one message or chain them in one command. Don't use any other tool. After the ${SLEEPS}th, reply with exactly: slept.`;
const READY = "Reply with exactly the word: ready. Don't call any tool.";
const REASON = "server-execution-timeout";
// The timeout the server was started with, and the longest a running local `exec` can hold the cut back.
const TIMEOUT_MS = 90_000;
const EXEC_CAP_MS = 60_000;
const SLACK_MS = 5_000;

// Declared above `await runExperiment`, which runs before any `const` below it is initialised.
const StateSchema = z.looseObject({
  status: z.string(),
  reason: z.string().optional(),
  metrics: z.unknown().optional(),
});
const DoneEventSchema = z.looseObject({ type: z.literal("turn.done"), state: StateSchema });

type TurnView = {
  turnId: string;
  status: string;
  reason: string | null;
  hasMetrics: boolean;
  wallMs: number;
  answer: string;
  // Per exec call: the start of its tool.response, null when none was persisted.
  execs: (string | null)[];
  otherTools: string[];
  lastStreamed: unknown;
};
type Observed = { t1: TurnView; t2: TurnView };

await runExperiment<Observed>({
  name: "limits-cut",
  dir: import.meta.dir,
  async drive(ctx) {
    const t = await ctx.openSession();
    const t1 = await ctx.turn(t, SLEEP);
    const t2 = await ctx.turn(t, READY, last(t1).turnId);
    return { t1: view(t1), t2: view(t2) };
  },
  checks: {
    E1: ({ t1 }) =>
      verdict(t1.status === "cancelled" && t1.reason === REASON && t1.hasMetrics, {
        status: t1.status,
        reason: t1.reason,
        hasMetrics: t1.hasMetrics,
      }),
    E2: ({ t1 }) =>
      verdict(t1.wallMs >= TIMEOUT_MS && t1.wallMs < TIMEOUT_MS + EXEC_CAP_MS + SLACK_MS, { wallMs: t1.wallMs }),
    E3: ({ t1 }) => {
      const done = DoneEventSchema.safeParse(t1.lastStreamed);
      const ok = done.success && done.data.state.status === "cancelled" && done.data.state.reason === REASON;
      return verdict(ok, t1.lastStreamed);
    },
    E4: ({ t1 }) =>
      verdict(t1.execs.length < SLEEPS && !t1.answer.includes("slept"), {
        execs: t1.execs.length,
        answer: t1.answer,
      }),
    E5: ({ t1 }) => {
      // The call running at the cut is the last one; a finished exec answers with exitCode 0.
      const running = t1.execs.at(-1);
      // `?.` short-circuits to undefined on null or undefined; `=== true` turns that into false.
      const ok = running?.includes('"exitCode":0') === true;
      return verdict(ok, { execs: t1.execs });
    },
    E6: ({ t2 }) => verdict(t2.status === "done", { status: t2.status, answer: t2.answer }),
  },
});

// ---------- reading the record ----------

function view(runs: TurnRun[]): TurnView {
  const r = readRuns(runs);
  const end = last(runs);
  const state = StateSchema.parse(end.state);
  const response = (id: string) => {
    const res = r.responses.find((x) => x.toolCallId === id);
    return res ? contentText(res.content).slice(0, 200) : null;
  };
  return {
    turnId: end.turnId,
    status: state.status,
    reason: state.reason ?? null,
    hasMetrics: state.metrics !== undefined && state.metrics !== null,
    wallMs: runs.reduce((ms, run) => ms + run.wallMs, 0),
    answer: r.answer.slice(0, 200),
    execs: r.calls.filter((c) => c.tool === "exec").map((c) => response(c.id)),
    otherTools: r.calls.filter((c) => c.tool !== "exec").map((c) => c.tool),
    lastStreamed: end.streamed.at(-1)?.event ?? null,
  };
}

function last(runs: TurnRun[]): TurnRun {
  return runs.at(-1) as TurnRun; // ctx.turn always returns at least one Turn
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

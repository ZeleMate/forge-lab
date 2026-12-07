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
// What the timing of an exec needs from a persisted event: when it was written,
// and which tool calls it makes (a model.message) or answers (a tool.response).
const TimedEventSchema = z.looseObject({
  type: z.string(),
  created_at: z.string().catch(""),
  tool_calls: z.array(z.looseObject({ id: z.string() })).catch([]),
  tool_call_id: z.string().optional(),
});

type TurnView = {
  turnId: string;
  status: string;
  reason: string | null;
  hasMetrics: boolean;
  wallMs: number;
  answer: string;
  // Per exec call: the start of its tool.response (null when none was persisted),
  // and when the call and its response were persisted, in ms from the Turn's start.
  execs: Exec[];
  otherTools: string[];
  lastStreamed: unknown;
};
type Exec = { response: string | null; callAtMs: number | null; responseAtMs: number | null };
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
      // The exec running at the cut: called before it, answered at or after it.
      const running = t1.execs.find(
        (e) =>
          e.callAtMs !== null && e.responseAtMs !== null && e.callAtMs < TIMEOUT_MS && e.responseAtMs >= TIMEOUT_MS,
      );
      // No exec spanned the cut (it landed in a model call): the case E5 is about never came up.
      if (!running) return { verdict: "n/a", observed: { reason: "no exec was running at the cut", execs: t1.execs } };
      // A finished exec answers {"success":true,"response":{"exitCode":0,...}}; `=== true` turns a null's undefined into false.
      return verdict(running.response?.includes('"exitCode":0') === true, { running, execs: t1.execs });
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
    execs: r.calls.filter((c) => c.tool === "exec").map((c) => execTiming(runs, c.id, response(c.id))),
    otherTools: r.calls.filter((c) => c.tool !== "exec").map((c) => c.tool),
    lastStreamed: end.streamed.at(-1)?.event ?? null,
  };
}

// When an exec call and its response were persisted, counted from the Turn's
// `turn.created` (close to when the server's timeout timer started).
function execTiming(runs: TurnRun[], callId: string, response: string | null): Exec {
  const events = runs
    .flatMap((run) => run.persisted)
    .flatMap((e) => {
      const parsed = TimedEventSchema.safeParse(e);
      return parsed.success ? [parsed.data] : [];
    });
  const start = Date.parse(events.find((e) => e.type === "turn.created")?.created_at ?? "");
  const at = (e: { created_at: string } | undefined) => (e && start ? Date.parse(e.created_at) - start : null);
  return {
    response,
    callAtMs: at(events.find((e) => e.type === "model.message" && e.tool_calls.some((c) => c.id === callId))),
    responseAtMs: at(events.find((e) => e.type === "tool.response" && e.tool_call_id === callId)),
  };
}

function last(runs: TurnRun[]): TurnRun {
  return runs.at(-1) as TurnRun; // ctx.turn always returns at least one Turn
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

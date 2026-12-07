// Experiment 14, limits (#12, #118): the Turn loop's two limits on an ordinary
// server. The iteration cap, lowered to 3 in a copy of the spec, and whether a
// Turn is still cut at 600 s (the source says the default is now 3600 s). The
// cut itself is Experiment 14b, limits-cut, on a server with a lowered timeout.
// The expectations, written before the first run, are in limits.expected.md.
//
//   bun run --filter @forge-lab/experiments limits -- --model glm-5-3-flash
//
// It takes about 12 minutes: D1 sleeps 13 × 50 s in the sandbox.

import type { WireSpec } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { contentText, readRuns } from "./lib/runs";

const CAP = 3;
const COUNT =
  "This is the limits Experiment on TrueForge's iteration cap. Call source_status five times in a row, one call per message: wait for each result before making the next call, and never put two calls in one message. After the fifth result, reply with exactly: finished.";
const GO_ON =
  "Go on: make the remaining source_status calls the same way, one per message, then reply with exactly: finished.";
const SLEEPS = 13;
const SLEEP = `This is the limits Experiment on TrueForge's Turn timeout. Run exactly \`sleep 50\` in the sandbox with exec, ${SLEEPS} times in a row: one exec per message, wait for each to finish before the next, and never put two in one message or chain them in one command. Don't use any other tool. After the ${SLEEPS}th, reply with exactly: slept.`;
const CAP_MESSAGE = `You have reached iteration limit of ${CAP}, please request again`;
// The execution timeout the research docs (and TrueForge's own doc comment) name.
const OLD_TIMEOUT_MS = 600_000;

// Declared above `await runExperiment`, which runs before any `const` below it is initialised.
const StateSchema = z.looseObject({
  status: z.string(),
  message: z.string().optional(),
  metrics: z.unknown().optional(),
});
const DoneEventSchema = z.looseObject({ type: z.literal("turn.done"), state: StateSchema });

type ModelCall = { tools: string[]; finishReason: string; content: string };
type TurnView = {
  turnIds: string[];
  status: string;
  message: string | null;
  hasMetrics: boolean;
  wallMs: number;
  modelCalls: ModelCall[];
  // Per tool call: its tool, and the start of its tool.response (null when none was persisted).
  responses: { tool: string; response: string | null }[];
  lastPersisted: unknown;
};
type Observed = { l1: TurnView; l2: TurnView; d1: TurnView };

await runExperiment<Observed>({
  name: "limits",
  dir: import.meta.dir,
  // D1 runs about 11 minutes, past the helper's default; this is still a minute past TrueForge's own 3600 s cap.
  streamTimeoutMs: 3_660_000,
  async drive(ctx) {
    const l = await ctx.openSession(withIterationLimit(ctx.spec, CAP));
    const l1 = await ctx.turn(l, COUNT);
    const l2 = await ctx.turn(l, GO_ON, last(l1).turnId);
    const d1 = await ctx.turn(await ctx.openSession(), SLEEP);
    return { l1: view(l1), l2: view(l2), d1: view(d1) };
  },
  checks: {
    E1: ({ l1 }) => {
      const ok =
        l1.modelCalls.length === CAP &&
        l1.modelCalls.every((m) => m.tools.length > 0 && m.tools.every((t) => t === "source_status")) &&
        l1.responses.every((r) => r.response !== null);
      return verdict(ok, { modelCalls: l1.modelCalls, responses: l1.responses });
    },
    E2: ({ l1 }) => {
      const done = DoneEventSchema.safeParse(l1.lastPersisted);
      const ok =
        l1.status === "error" &&
        l1.message === CAP_MESSAGE &&
        l1.hasMetrics &&
        done.success &&
        done.data.state.status === "error" &&
        done.data.state.message === CAP_MESSAGE;
      return verdict(ok, { status: l1.status, message: l1.message, hasMetrics: l1.hasMetrics, last: l1.lastPersisted });
    },
    E3: ({ l2 }) => {
      const n = l2.modelCalls.length;
      return verdict(n >= 1 && n <= CAP, { modelCalls: n, status: l2.status, message: l2.message });
    },
    E4: ({ d1 }) => {
      const final = d1.modelCalls.at(-1);
      const ok =
        d1.status === "done" && d1.wallMs > OLD_TIMEOUT_MS && final?.tools.length === 0 && final.content.trim() !== "";
      return verdict(ok, { status: d1.status, wallMs: d1.wallMs, answer: final?.content ?? null });
    },
    E5: ({ d1 }) => {
      const execs = d1.responses.filter((r) => r.tool === "exec");
      // A finished `exec` answers {"success":true,"response":{"exitCode":0,...}} (offload-vs-truncate's
      // record); a timeout or any other failure doesn't.
      const failed = execs.filter((r) => r.response === null || !r.response.includes('"exitCode":0'));
      return verdict(execs.length === SLEEPS && failed.length === 0, {
        execs: execs.length,
        others: d1.responses.filter((r) => r.tool !== "exec").map((r) => r.tool),
        failed,
      });
    },
  },
});

// ---------- reading the record ----------

// A copy of the spec with another `config.iteration_limit`; the rest of `config` stays.
function withIterationLimit(spec: WireSpec, limit: number): WireSpec {
  return { ...spec, config: { ...(spec.config ?? {}), iteration_limit: limit } };
}

// One user message's Turns (one, unless a pause added a continuation) as the checks read them.
function view(runs: TurnRun[]): TurnView {
  const r = readRuns(runs);
  const end = last(runs);
  const state = StateSchema.parse(end.state);
  return {
    turnIds: runs.map((run) => run.turnId),
    status: state.status,
    message: state.message ?? null,
    hasMetrics: state.metrics !== undefined && state.metrics !== null,
    wallMs: runs.reduce((ms, run) => ms + run.wallMs, 0),
    modelCalls: r.messages.map((m) => ({
      tools: m.calls.map((c) => c.tool),
      finishReason: m.finishReason,
      content: m.content.slice(0, 200),
    })),
    responses: r.calls.map((c) => {
      const response = r.responses.find((res) => res.toolCallId === c.id);
      return { tool: c.tool, response: response ? contentText(response.content).slice(0, 200) : null };
    }),
    lastPersisted: end.persisted.at(-1) ?? null,
  };
}

function last(runs: TurnRun[]): TurnRun {
  return runs.at(-1) as TurnRun; // ctx.turn always returns at least one Turn
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

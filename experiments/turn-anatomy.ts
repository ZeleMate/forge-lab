// Experiment 1, turn-anatomy (#12): one Cartographer Turn, recorded both as it
// streams and as it's persisted. The expectations, written before the first
// run, are in turn-anatomy.expected.md; each check below marks one of them.
//
//   bun run --filter @forge-lab/experiments turn-anatomy -- --model glm-5-3-flash
//   bun run --filter @forge-lab/experiments turn-anatomy -- --model opus-5-5

import type { WireSpec } from "@forge-lab/lib/trueforge";
import { type ExperimentModel, runExperiment, type TurnRun, type Verdict, type WireEvent } from "./lib/experiment";
import { type Round, readRuns } from "./lib/runs";
import { withSessionsDeferred } from "./lib/spec";

const PROMPT =
  "Use source_status to get the Source Snapshot's version, then search_text for VALID_TRANSITIONS, and tell me in two sentences which file defines it.";
// Needs some thought, no tools: the answer is 34 (a Fibonacci number).
const PUZZLE =
  "Without using any tools: in how many ways can 8 be written as an ordered sum of 1s and 2s? Reply with the number only.";

type Observed = {
  main: TurnRun[];
  // Only on Opus: the same puzzle at two efforts (E8).
  controls?: { low: TurnRun[]; high: TurnRun[] };
};

// A copy of the spec with another reasoning effort.
const withEffort = (spec: WireSpec, effort: string): WireSpec => ({
  ...spec,
  model: { ...spec.model, params: { ...spec.model.params, reasoning_effort: effort } },
});

await runExperiment<Observed>({
  name: "turn-anatomy",
  dir: import.meta.dir,
  async drive(ctx) {
    // E2 expects `sessions` fully deferred, as it was when the expectations were written.
    const base = withSessionsDeferred(ctx.spec);
    const main = await ctx.turn(await ctx.openSession(base), PROMPT);
    if (ctx.model !== "opus-5-5") return { main };
    const low = await ctx.turn(await ctx.openSession(withEffort(base, "low")), PUZZLE);
    const high = await ctx.turn(await ctx.openSession(withEffort(base, "high")), PUZZLE);
    return { main, controls: { low, high } };
  },
  checks: {
    E1: ({ main }) => {
      const r = readRuns(main);
      const types = r.persisted.map((e) => e.type);
      const ok =
        types[0] === "turn.created" &&
        types[1] === "mcp.initialize" &&
        types.at(-1) === "turn.done" &&
        roundsAreWellFormed(r.rounds);
      return verdict(ok, types);
    },
    E2: ({ main }) => {
      const { persisted, mcpServers: servers } = readRuns(main);
      const inits = persisted.filter((e) => e.type === "mcp.initialize");
      const firstModel = persisted.findIndex((e) => e.type === "model.message");
      const ok =
        inits.length === 1 && persisted.indexOf(inits[0] as WireEvent) < firstModel && servers.join() === "source";
      return verdict(ok, { count: inits.length, servers });
    },
    E3: ({ main }) => {
      // Numbering is per Turn, so each Turn of the run is checked on its own.
      const perTurn = main.map((run) => run.streamed.map((s) => s.seq));
      const ok = perTurn.every((seqs) => seqs.every((n, i) => n === i + 1));
      return verdict(
        ok,
        perTurn.map((seqs) => ({ count: seqs.length, first: seqs[0], last: seqs.at(-1) })),
      );
    },
    E4: ({ main }) => {
      const r = readRuns(main);
      const streamedDeltas = r.deltas.length;
      const persistedDeltas = r.persisted.filter((e) => e.type === "model.message.delta").length;
      return verdict(streamedDeltas > 0 && persistedDeltas === 0, { streamedDeltas, persistedDeltas });
    },
    E5: ({ main }) => {
      const r = readRuns(main);
      const streamIds = r.streamed.map((e) => e.id);
      const missing = r.persisted.filter((e) => !streamIds.includes(e.id));
      // Positions on the stream, in persisted order, must only ever go up.
      const positions = r.persisted.map((e) => streamIds.indexOf(e.id));
      const inOrder = positions.every((p, i) => i === 0 || p > (positions[i - 1] ?? -1));
      return verdict(missing.length === 0 && inOrder, {
        missing: missing.map((e) => `${e.type} ${e.id}`),
        inOrder,
      });
    },
    E6: ({ main }) => {
      const r = readRuns(main);
      const onStream = countBy(r.streamed.filter((e) => e.type === "model.message"));
      const onDisk = countBy(r.persisted.filter((e) => e.type === "model.message"));
      const ok =
        Object.keys(onDisk).length > 0 &&
        Object.entries(onDisk).every(([id, n]) => n === 1 && onStream[id] === 2) &&
        Object.keys(onStream).length === Object.keys(onDisk).length;
      return verdict(ok, { stream: onStream, persisted: onDisk });
    },
    E7: ({ main }, model) => {
      const usage = readRuns(main).messages[0]?.usage;
      const input = usage?.inputTokens ?? 0;
      const breakdown = usage?.breakdown ?? {};
      const instructions = breakdown.instructions ?? 0;
      const [min, max] = model === "opus-5-5" ? [4_500, 7_500] : [4_500, 5_800];
      const ok = input >= min && input <= max && instructions >= 1_300 && instructions <= 1_450;
      return verdict(ok, { input_tokens: input, breakdown, range: [min, max] });
    },
    E8: ({ main, controls }, model) => {
      if (model !== "opus-5-5" || !controls) return na(model);
      const medium = readRuns(main).reasoningTokens;
      const low = readRuns(controls.low).reasoningTokens;
      const high = readRuns(controls.high).reasoningTokens;
      return verdict(medium > 0 && high > low, { medium, low, high });
    },
    E9: ({ main }, model) => {
      const r = readRuns(main);
      const deltas = r.deltas.filter((d) => d.reasoning !== "");
      const messages = r.messages.filter((m) => m.reasoning !== "");
      const observed = { reasoningDeltas: deltas.length, persistedWithReasoning: messages.length };
      if (model !== "opus-5-5") return na(model, observed);
      return verdict(deltas.length > 0 && messages.length > 0, observed);
    },
    E10: ({ main }) => {
      const last = main.at(-1);
      const ok =
        main.length === 1 &&
        last?.state.status === "done" &&
        (last.state.required_actions ?? []).length === 0 &&
        last.wallMs < 120_000;
      return verdict(ok, { turns: main.length, status: last?.state.status, wallMs: last?.wallMs });
    },
  },
});

// ---------- reading the record ----------

// Every model message with tool calls is answered by one tool response per call
// id before the next message, and the last message has no calls.
function roundsAreWellFormed(rounds: Round[]): boolean {
  const last = rounds.at(-1);
  if (!last || last.message.calls.length > 0 || last.message.finishReason !== "stop") return false;
  // `sort()` without a compare function sorts by UTF-16 code units; naming the
  // order makes it explicit. `toSorted` returns a sorted copy and leaves the array as it was.
  const byText = (a: string, b: string) => a.localeCompare(b);
  return rounds.slice(0, -1).every(({ message, responses }) => {
    const ids = message.calls.map((c) => c.id);
    const answered = responses.map((r) => r.toolCallId).toSorted(byText);
    return ids.length > 0 && answered.join() === ids.toSorted(byText).join();
  });
}

function countBy(events: WireEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of events) out[e.id ?? ""] = (out[e.id ?? ""] ?? 0) + 1;
  return out;
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}
// An expectation that doesn't apply to this model. What was seen is still
// recorded when there is something to record.
function na(model: ExperimentModel, observed: unknown = `not checked on ${model}`): Verdict {
  return { verdict: "n/a", observed };
}

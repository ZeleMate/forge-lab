// Experiment 13, cache-hits (#12, #118): what prompt caching looks like through
// our OpenRouter custom provider. On GLM, three Sessions show where a cached
// prefix comes from (the previous call, the previous Turn, another Session) and
// where it stops (the Agent's instructions). On Opus, one Session shows that
// nothing is cached. The expectations, written before the first run, are in
// cache-hits.expected.md.
//
//   bun run --filter @forge-lab/experiments cache-hits -- --model glm-5-3-flash
//   bun run --filter @forge-lab/experiments cache-hits -- --model opus-5-5

import type { WireSpec } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { type ExperimentModel, runExperiment, type TurnRun, type Verdict, type WireEvent } from "./lib/experiment";

const ASK =
  "This is the cache-hits Experiment. First call source_status. After its result arrives, call search_text for VALID_TRANSITIONS. Then reply in one sentence naming the file that defines it.";
const DONE = "Reply with exactly the word: done. Don't call any tool.";
// The uncached floor turn-anatomy saw on Opus's first call (8,195 input tokens).
const OPUS_FLOOR = 8_000;

// One model call's usage as the persisted `model.message` carries it. `null`
// (not `undefined`) for a field the wire left out, so the record says so.
type Call = {
  id: string;
  input: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  cost: number | null;
};
type TurnView = {
  turnId: string;
  status: string;
  metrics: Record<string, number> | null;
  calls: Call[];
};
type Observed = {
  a1: TurnView[];
  a2: TurnView[];
  // GLM only: the same first message in a fresh Session, and in one whose instructions start with a nonce.
  b1?: TurnView[];
  c1?: TurnView[];
  nonce?: string;
};

// Declared above `await runExperiment`, which runs before any `const` below it is initialised.
// `.catch(null)` reads a missing or malformed field as null instead of failing the event.
const UsageEventSchema = z.looseObject({
  type: z.literal("model.message"),
  id: z.string().catch(""),
  usage: z
    .looseObject({
      input_tokens: z.number().catch(0),
      cache_read_tokens: z.number().nullable().catch(null),
      cache_write_tokens: z.number().nullable().catch(null),
      cost_in_usd: z.number().nullable().catch(null),
    })
    .nullable()
    .catch(null),
});

await runExperiment<Observed>({
  name: "cache-hits",
  dir: import.meta.dir,
  async drive(ctx) {
    const a = await ctx.openSession();
    const a1 = await ctx.turn(a, ASK);
    const a2 = await ctx.turn(a, DONE, last(a1).turnId);
    const observed: Observed = { a1: a1.map(turnView), a2: a2.map(turnView) };
    if (ctx.model === "opus-5-5") return observed;

    // B right after A, so A's first request is still cached when B repeats it.
    const b1 = await ctx.turn(await ctx.openSession(), ASK);
    // `crypto.randomUUID()` is a Web API global in Bun: no import needed.
    const nonce = crypto.randomUUID();
    const c1 = await ctx.turn(await ctx.openSession(withNonce(ctx.spec, nonce)), ASK);
    return { ...observed, b1: b1.map(turnView), c1: c1.map(turnView), nonce };
  },
  checks: {
    E1: (o) => {
      const turns = allTurns(o);
      const callsOk = turns.flatMap((t) => t.calls).every((c) => c.cacheRead !== null && c.cacheWrite === null);
      const sums = turns.map((t) => ({
        turnId: t.turnId,
        sum: t.calls.reduce((n, c) => n + (c.cacheRead ?? 0), 0),
        total: t.metrics?.total_cache_read_tokens ?? null,
        writeTotal: t.metrics?.total_cache_write_tokens ?? null,
      }));
      const totalsOk = sums.every((s) => s.total === s.sum && s.writeTotal === null);
      return verdict(turns.length > 0 && callsOk && totalsOk, { calls: turns.map(callsBrief), sums });
    },
    E2: (o, model) => {
      if (model !== "glm-5-3-flash") return na(model);
      const calls = callsOf(o.a1);
      const later = calls.slice(1);
      const ok = later.length > 0 && later.every((c) => (c.cacheRead ?? 0) >= c.input / 2);
      return verdict(ok, calls.map(brief));
    },
    E3: (o, model) => {
      if (model !== "glm-5-3-flash") return na(model);
      const first = callsOf(o.a2)[0];
      return verdict(first !== undefined && (first.cacheRead ?? 0) >= first.input / 2, first && brief(first));
    },
    E4: (o, model) => {
      if (model !== "glm-5-3-flash") return na(model);
      const first = callsOf(o.b1 ?? [])[0];
      return verdict(first !== undefined && (first.cacheRead ?? 0) >= first.input * 0.9, first && brief(first));
    },
    E5: (o, model) => {
      if (model !== "glm-5-3-flash") return na(model);
      const b = callsOf(o.b1 ?? [])[0];
      const c = callsOf(o.c1 ?? [])[0];
      const ok =
        b !== undefined && c !== undefined && (c.cacheRead ?? 0) > 0 && (c.cacheRead ?? 0) < (b.cacheRead ?? 0);
      return verdict(ok, { b: b && brief(b), c: c && brief(c), nonce: o.nonce });
    },
    E6: (o) => {
      const all = allTurns(o).flatMap((t) => t.calls);
      const withinInput = all.every((c) => (c.cacheRead ?? 0) <= c.input);
      const inputs = callsOf(o.a1).map((c) => c.input);
      // Each input larger than the one before it: the request only ever grows within a Turn.
      const growing = inputs.length > 1 && inputs.every((n, i) => i === 0 || n > (inputs[i - 1] ?? 0));
      return verdict(withinInput && growing, { withinInput, a1Inputs: inputs });
    },
    E7: (o) => {
      const turns = allTurns(o);
      const costs = turns.flatMap((t) => t.calls).filter((c) => c.cost !== null);
      const totals = turns.filter((t) => t.metrics?.total_cost_in_usd !== undefined);
      return verdict(costs.length === 0 && totals.length === 0, {
        callsWithCost: costs.map(brief),
        turnsWithCost: totals.map((t) => ({ turnId: t.turnId, total: t.metrics?.total_cost_in_usd })),
      });
    },
    E8: (o, model) => {
      const calls = [...callsOf(o.a1), ...callsOf(o.a2)];
      if (model !== "opus-5-5") return na(model);
      const ok = calls.length > 0 && calls.every((c) => c.cacheRead === 0 && c.input >= OPUS_FLOOR);
      return verdict(ok, calls.map(brief));
    },
  },
});

// ---------- reading the record ----------

// The spec with a fresh first line in its instructions. The harness's sections
// come before the instructions in the system prompt (AgentThread.ts:598-617),
// so only the part from the instructions on changes.
function withNonce(spec: WireSpec, nonce: string): WireSpec {
  return { ...spec, instructions: `Experiment run ${nonce}.\n\n${spec.instructions ?? ""}` };
}

function turnView(run: TurnRun): TurnView {
  return {
    turnId: run.turnId,
    status: run.state.status,
    metrics: run.state.metrics ?? null,
    calls: usageCalls(run.persisted),
  };
}

function usageCalls(events: readonly WireEvent[]): Call[] {
  // `flatMap` returning `[]` drops an element: here, every event that isn't a model message.
  return events.flatMap((e) => {
    const parsed = UsageEventSchema.safeParse(e);
    if (!parsed.success) return [];
    const u = parsed.data.usage;
    return [
      {
        id: parsed.data.id,
        input: u?.input_tokens ?? 0,
        // `??` keeps a real 0: only null and undefined fall through to null.
        cacheRead: u?.cache_read_tokens ?? null,
        cacheWrite: u?.cache_write_tokens ?? null,
        cost: u?.cost_in_usd ?? null,
      },
    ];
  });
}

function allTurns(o: Observed): TurnView[] {
  return [...o.a1, ...o.a2, ...(o.b1 ?? []), ...(o.c1 ?? [])];
}
function callsOf(turns: readonly TurnView[]): Call[] {
  return turns.flatMap((t) => t.calls);
}

// Function declarations, not `const` arrows: the checks run inside the
// top-level `await runExperiment` above, before any `const` down here exists.
function brief(c: Call) {
  return { input: c.input, cacheRead: c.cacheRead };
}
function callsBrief(t: TurnView) {
  return { turnId: t.turnId, calls: t.calls.map(brief) };
}

function last(runs: TurnRun[]): TurnRun {
  return runs.at(-1) as TurnRun; // ctx.turn always returns at least one Turn
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}
// An expectation about the other model.
function na(model: ExperimentModel): Verdict {
  return { verdict: "n/a", observed: `not checked on ${model}` };
}

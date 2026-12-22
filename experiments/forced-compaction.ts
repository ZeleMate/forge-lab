// Experiment 5, forced-compaction (#12, #115): a Session whose compaction
// trigger is lowered to 9,000 tokens, so one large `read_file` result pushes it
// over. It records every model call's usage and where the compaction events
// land, on the stream and in the persisted list. The expectations, written
// before the first run, are in forced-compaction.expected.md.
//
//   bun run --filter @forge-lab/experiments forced-compaction -- --model glm-5-3-flash

import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict, type WireEvent } from "./lib/experiment";
import { readRuns } from "./lib/runs";
import { withConfig } from "./lib/spec";

const THRESHOLD = 9_000;
// The summarization prompt's own size, added to the last usage before comparing (ContextCompaction.ts:45).
const PROMPT_TOKENS = 778;
const CODE_WORD = "HERON-42";
const FILE = "packages/trueforge-core/src/core/runtime/AgentThread.ts";

const A = `This is a test of TrueForge's context compaction. The code word is ${CODE_WORD}. Call read_file once with exactly this input: ${JSON.stringify({ path: FILE, start_line: 1, end_line: 400 })}. Don't call any other tool and don't read anything else. Then reply with only the word: read.`;
const B =
  "Without calling any tool: what was the code word in my first message in this Session, and which file did you read? Answer in one line.";
const C = "Without calling any tool, reply with only the word: done.";

// ---------- wire shapes ----------

const UsageSchema = z.looseObject({ input_tokens: z.number(), output_tokens: z.number() });
const ModelMessageSchema = z.looseObject({
  type: z.literal("model.message"),
  thread_id: z.string().nullish(),
  usage: UsageSchema,
});
const TriggerSchema = z.looseObject({
  type: z.string(),
  context_tokens: z.number(),
  threshold_tokens: z.number(),
});
const StartedSchema = z.looseObject({
  type: z.literal("thread.context_compaction_started"),
  thread_id: z.string().nullish(),
  trigger: TriggerSchema,
});
const FinishedSchema = z.looseObject({
  type: z.literal("thread.context_compaction_finished"),
  thread_id: z.string().nullish(),
  trigger: TriggerSchema,
  usage: UsageSchema,
  duration_ms: z.number().optional(),
});

const STARTED = "thread.context_compaction_started";
const FINISHED = "thread.context_compaction_finished";
const OVERWRITE = "agent.context.overwrite";

type Observed = { a: TurnRun[]; b: TurnRun[]; c: TurnRun[] };

// One step of the Session's main thread, in persisted order: a model call, or a compaction before one.
type Step =
  | { kind: "call"; input: number; output: number; turnId: string }
  | { kind: "compaction"; event: z.infer<typeof StartedSchema>; turnId: string };

await runExperiment<Observed>({
  name: "forced-compaction",
  dir: import.meta.dir,
  async drive(ctx) {
    const spec = withConfig(ctx.spec, "context_management", {
      compaction: { enabled: true, trigger: { type: "input_tokens", value: THRESHOLD } },
    });
    const id = await ctx.openSession(spec);
    const a = await ctx.turn(id, A);
    const b = await ctx.turn(id, B);
    const c = await ctx.turn(id, C);
    return { a, b, c };
  },
  checks: {
    E1: (o) => {
      const steps = stepsOf(all(o));
      const calls = steps.filter((s) => s.kind === "call");
      // For each call after the first: did a compaction come right before it, and did the rule predict one?
      const rows = calls.slice(1).map((call, i) => {
        const prev = calls[i] as Extract<Step, { kind: "call" }>; // `i` is the previous call: slice(1) shifted the indexes
        const at = steps.indexOf(call);
        const compacted = steps[at - 1]?.kind === "compaction";
        const predicted = prev.input + prev.output + PROMPT_TOKENS >= THRESHOLD;
        return { prev: prev.input + prev.output, compacted, predicted };
      });
      const firstCompacted = steps[0]?.kind === "compaction";
      const ok = !firstCompacted && rows.some((r) => r.compacted) && rows.every((r) => r.compacted === r.predicted);
      return verdict(ok, { firstCompacted, rows });
    },
    E2: (o) => {
      const steps = stepsOf(all(o));
      const at = steps.findIndex((s) => s.kind === "compaction");
      const step = steps[at];
      const prev = steps[at - 1];
      if (step?.kind !== "compaction" || prev?.kind !== "call") return verdict(false, { steps: steps.length, at });
      const t = step.event.trigger;
      const ok =
        t.type === "context_threshold_exceeded" &&
        t.threshold_tokens === THRESHOLD &&
        t.context_tokens === prev.input + prev.output;
      // What the trigger counted beyond the previous call's usage: messages added since, by estimate.
      const sincePrevious = t.context_tokens - (prev.input + prev.output);
      return verdict(ok, { trigger: t, previousCall: { input: prev.input, output: prev.output }, sincePrevious });
    },
    E3: (o) => {
      // Order is read on the stream, which is the order things happened. The
      // persisted list is sorted by event id, and a call's model.message id is
      // minted before its preLLM processors run (AgentThread.ts:1150-1156), so
      // there the compaction sorts after the call it came before.
      const r = readRuns(all(o));
      const order = r.streamed.map((e) => e.type);
      const s = order.indexOf(STARTED);
      const f = order.indexOf(FINISHED);
      const next = order.indexOf("model.message", f);
      const persisted = r.persisted.map((e) => e.type);
      const threads = r.persisted.filter((e) => e.type === STARTED || e.type === FINISHED).map(threadOf);
      const ok =
        persisted.includes(STARTED) &&
        persisted.includes(FINISHED) &&
        s !== -1 &&
        s < f &&
        f < next &&
        threads.length > 0 &&
        threads.every((t) => t === "main");
      return verdict(ok, {
        streamedAt: { started: s, finished: f, nextModelMessage: next },
        persistedOrder: persisted.filter((t) => t === STARTED || t === FINISHED || t === "model.message"),
        threads,
      });
    },
    E4: (o) => {
      const r = readRuns(all(o));
      if (!r.persisted.some((e) => e.type === FINISHED)) return { verdict: "n/a", observed: "no compaction" };
      const streamed = r.streamed.filter((e) => e.type === OVERWRITE).length;
      const persisted = r.persisted.filter((e) => e.type === OVERWRITE).length;
      return verdict(streamed === 0 && persisted === 0, { streamed, persisted });
    },
    E5: (o) => {
      const finished = firstOf(all(o), FinishedSchema);
      if (!finished) return verdict(false, "no thread.context_compaction_finished");
      const ok =
        finished.usage.input_tokens < finished.trigger.context_tokens &&
        finished.usage.output_tokens > 0 &&
        typeof finished.duration_ms === "number";
      return verdict(ok, {
        summarizer: finished.usage,
        contextTokens: finished.trigger.context_tokens,
        durationMs: finished.duration_ms,
      });
    },
    E6: (o) => {
      const steps = stepsOf(all(o));
      const at = steps.findIndex((s) => s.kind === "compaction");
      const before = steps[at - 1];
      const after = steps[at + 1];
      if (before?.kind !== "call" || after?.kind !== "call") return verdict(false, { at });
      const ok = after.input < THRESHOLD - PROMPT_TOKENS && after.input < before.input;
      return verdict(ok, { before: before.input, after: after.input });
    },
    E7: (o) => {
      // The Turn whose persisted events hold the compaction.
      const run = all(o).find((t) => t.persisted.some((e) => e.type === FINISHED));
      const finished = run && firstOf([run], FinishedSchema);
      if (!run || !finished) return verdict(false, "no Turn with a compaction");
      const calls = stepsOf([run]).filter((s) => s.kind === "call");
      const callInput = calls.reduce((sum, c) => sum + c.input, 0);
      const metrics = run.state.metrics ?? {};
      const countKeys = Object.keys(metrics).filter((k) => /summar|compact/i.test(k));
      const ok = metrics.total_input_tokens === callInput + finished.usage.input_tokens && countKeys.length === 0;
      return verdict(ok, { metrics, callInput, summarizerInput: finished.usage.input_tokens, countKeys });
    },
    E8: ({ b }) => {
      const answer = readRuns(b).answer;
      return verdict(answer.includes(CODE_WORD) && answer.includes("AgentThread.ts"), { answer });
    },
    E9: (o) => {
      const count = (runs: TurnRun[]) => runs.flatMap((t) => t.persisted).filter((e) => e.type === STARTED).length;
      const total = count(all(o));
      const inC = count(o.c);
      return verdict(total === 1 && inC === 0, { total, inC });
    },
  },
});

// A function declaration, not a `const` arrow: declarations are hoisted, so the
// checks above can call it although the top-level `await` runs them before this line.
function all(o: Observed): TurnRun[] {
  return [...o.a, ...o.b, ...o.c];
}

// The main thread's model calls and compactions, in stream order across the
// Turns (see E3 for why not the persisted order). The stream carries only an
// empty shell per call (Experiment 1), so each call's usage is read from the
// persisted model.message with the same id.
function stepsOf(runs: TurnRun[]): Step[] {
  return runs.flatMap((run) => {
    const usage = new Map(
      run.persisted.flatMap((e) => {
        const m = ModelMessageSchema.safeParse(e);
        return m.success && typeof e.id === "string" ? [[e.id, m.data.usage] as const] : [];
      }),
    );
    return run.streamed.flatMap(({ event }): Step[] => {
      if (threadOf(event) !== "main") return [];
      if (event.type === "model.message") {
        const u = event.id === undefined ? undefined : usage.get(event.id);
        return u ? [{ kind: "call", input: u.input_tokens, output: u.output_tokens, turnId: run.turnId }] : [];
      }
      const started = StartedSchema.safeParse(event);
      if (started.success) return [{ kind: "compaction", event: started.data, turnId: run.turnId }];
      return [];
    });
  });
}

// The first persisted event that fits `schema`. `<T>` lets the caller's schema decide the return type.
function firstOf<T>(runs: TurnRun[], schema: z.ZodType<T>): T | undefined {
  for (const event of runs.flatMap((r) => r.persisted)) {
    const parsed = schema.safeParse(event);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

function threadOf(event: WireEvent): unknown {
  return event.thread_id;
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

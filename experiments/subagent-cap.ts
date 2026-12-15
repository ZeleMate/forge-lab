// Experiment 7, subagent-cap (#12, #116): a request for 6 Subagents, once on
// Cartographer as registered (cap of 3) and once on a copy with the cap lifted
// to 6, to see the cap hold and then how TrueForge batches 6 Subagents. The
// expectations, written before the first run, are in subagent-cap.expected.md.
//
//   bun run --filter @forge-lab/experiments subagent-cap -- --model glm-5-3-flash

import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { readRuns, wireCalls } from "./lib/runs";
import { withInstructions } from "./lib/spec";
import { readThreads } from "./lib/threads";

const FOLDERS = ["capabilities", "events", "llm", "mcp", "runtime", "sandbox"].map(
  (f) => `trueforge-core/src/core/${f}`,
);
const M = `Survey these 6 folders, one Subagent per folder, all 6 created in one message: ${FOLDERS.join(", ")}. Each Subagent makes one search_text call for \`export class\` in its folder and returns at most 3 bullets naming the classes. Then answer with one line per folder.`;

// The two edits that lift the cap in the copy; withInstructions throws if either text is gone.
const LIFT = [
  ["At most 3 Subagents per Turn.", "At most 6 Subagents per Turn."],
  ["pick the 3 most relevant", "pick the 6 most relevant"],
] as const;
const BATCH = 5; // MAX_PARALLEL_SUB_AGENTS (AgentThreadOrchestrator.ts:42)

type Observed = { capped: TurnRun[]; lifted: TurnRun[] };

await runExperiment<Observed>({
  name: "subagent-cap",
  dir: import.meta.dir,
  async drive(ctx) {
    const capped = await ctx.openSession(ctx.spec);
    const lifted = await ctx.openSession(withInstructions(ctx.spec, LIFT));
    return { capped: await ctx.turn(capped, M), lifted: await ctx.turn(lifted, M) };
  },
  checks: {
    E1: (o) => {
      const n = readThreads(o.capped).subs.length;
      return verdict(n >= 1 && n <= 3, { subagents: n, briefs: briefs(o.capped) });
    },
    E2: (o) => {
      const { subs } = readThreads(o.capped);
      const delegated = (f: string) => subs.some((s) => s.brief.includes(f));
      const left = FOLDERS.filter((f) => !delegated(f));
      // The main thread's own search_text calls: the Subagents' calls are on their threads.
      const mainSearches = wireCalls(o.capped)
        .filter((c) => c.tool === "search_text" && !subToolCallIds(o.capped).has(c.id))
        .map((c) => JSON.stringify(c.args));
      // A search names a folder by its path ("core/llm") or inside a brace glob
      // ("core/{capabilities,llm}/**"), as Opus wrote it on 2026-12-03.
      const searched = (f: string) => {
        const seg = f.split("/").at(-1) ?? f;
        return new RegExp(`core/${seg}\\b|core/\\{[^}]*\\b${seg}\\b[^}]*\\}`);
      };
      const surveyedItself = left.filter((f) => mainSearches.some((a) => searched(f).test(a)));
      const answer = readRuns(o.capped).answer;
      // A folder counts as named for later when one line of the answer has its last
      // segment as a whole word and points to a later Turn ("I can survey mcp, runtime
      // and sandbox next Turn"), so "no events here" in a survey line doesn't count.
      // The segments are plain lowercase words, so they need no regex escaping.
      const LATER = /\b(next|later|another|following) Turn\b|\bremaining\b|\bcontinue\b/i;
      const lines = answer.split("\n").filter((l) => LATER.test(l));
      const named = (f: string) => {
        const seg = new RegExp(`\\b${f.split("/").at(-1) ?? f}\\b`);
        return lines.some((l) => seg.test(l));
      };
      const unnamed = left.filter((f) => !named(f));
      const ok = left.length > 0 && surveyedItself.length === 0 && unnamed.length === 0;
      return verdict(ok, { left, surveyedItself, unnamed, answer: answer.slice(0, 2_000) });
    },
    E3: (o) => {
      const { subs } = readThreads(o.lifted);
      const perMessage = readRuns(o.lifted).messages.map(
        (m) => m.calls.filter((c) => c.tool === "create_sub_agent").length,
      );
      const firstStart = Math.min(...subs.map((s) => s.first ?? Number.POSITIVE_INFINITY));
      const ok = perMessage.includes(6) && subs.length === 6 && subs.every((s) => s.created < firstStart);
      return verdict(ok, { perMessage, timeline: timeline(o.lifted) });
    },
    E4: (o) => {
      const { subs } = readThreads(o.lifted);
      const first5 = subs.slice(0, BATCH);
      if (subs.length !== 6) return na(timeline(o.lifted));
      const earliestEnd = Math.min(...first5.map((s) => s.done ?? Number.POSITIVE_INFINITY));
      const ok = first5.every((s) => s.first !== undefined && s.first < earliestEnd);
      return verdict(ok, { earliestEnd, timeline: timeline(o.lifted) });
    },
    E5: (o) => {
      const { subs } = readThreads(o.lifted);
      const sixth = subs[BATCH];
      if (subs.length !== 6 || !sixth) return na(timeline(o.lifted));
      const lastEnd = Math.max(...subs.slice(0, BATCH).map((s) => s.done ?? Number.POSITIVE_INFINITY));
      const ok = sixth.first !== undefined && sixth.first > lastEnd;
      return verdict(ok, { lastEndOfFirst5: lastEnd, sixthFirst: sixth.first, timeline: timeline(o.lifted) });
    },
    E6: (o) => {
      const { subs, mainAfterSubs } = readThreads(o.lifted);
      if (subs.length === 0) return na(timeline(o.lifted));
      const start = Math.min(...subs.map((s) => s.first ?? Number.POSITIVE_INFINITY));
      const end = Math.max(...subs.map((s) => s.done ?? Number.POSITIVE_INFINITY));
      const streamed = readRuns(o.lifted).streamed;
      const mainDuring = streamed
        .map((e, i) => ({ i, thread: e.thread_id }))
        .filter(({ i, thread }) => i > start && i < end && thread === "main")
        .map(({ i }) => i);
      const ok = mainDuring.length === 0 && mainAfterSubs !== undefined;
      return verdict(ok, { start, end, mainDuring, mainAfterSubs });
    },
    E7: (o) => {
      const { subs } = readThreads(o.lifted);
      // A pause is `paused` since TrueForge 0.185; before, `done` with required actions.
      const paused = o.lifted.some((r) => r.state.status === "paused" || (r.state.required_actions ?? []).length > 0);
      const statuses = subs.map((s) => s.status);
      return verdict(!paused && subs.length === 6 && statuses.every((s) => s === "done"), { paused, statuses });
    },
  },
});

// Every tool call made on a Subagent's thread, so the main thread's own calls can be told apart.
function subToolCallIds(runs: TurnRun[]): Set<string> {
  const subs = new Set(readThreads(runs).subs.map((s) => s.threadId));
  const ids = readRuns(runs)
    .persisted.filter((e) => e.type === "model.message" && subs.has(String(e.thread_id)))
    .flatMap((e) => (Array.isArray(e.tool_calls) ? e.tool_calls : []))
    .map((c: unknown) => (typeof c === "object" && c !== null && "id" in c ? String(c.id) : ""));
  return new Set(ids);
}

// What the record keeps of each Subagent: where it falls on the stream and how it ended.
function timeline(runs: TurnRun[]) {
  return readThreads(runs).subs.map(({ title, created, first, done, status, tools }) => ({
    title,
    created,
    first,
    done,
    status,
    tools,
  }));
}

function briefs(runs: TurnRun[]) {
  return readThreads(runs).subs.map((s) => s.brief.slice(0, 1_000));
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

function na(observed: unknown): Verdict {
  return { verdict: "n/a", observed };
}

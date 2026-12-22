// Experiment 8, subagent-blindness (#12, #116): one delegated question, with
// and without the brief template, and three random markers placed where a
// Subagent might or might not see them: one in the instructions, one in the
// conversation, one in a registered skill's description. The Subagent is asked
// to report what it sees. The expectations, written before the first run, are
// in subagent-blindness.expected.md.
//
//   bun run --filter @forge-lab/experiments subagent-blindness -- --model glm-5-3-flash

import { api } from "@forge-lab/lib/trueforge";
import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { readRuns } from "./lib/runs";
import { withInstructions, withSkills } from "./lib/spec";
import { readThreads, type SubThread } from "./lib/threads";

// A random tag per run, so a marker can only be reported if it was seen in this run.
const tag = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
const MARKER = tag("marker"); // in the instructions
const CODEWORD = tag("codeword"); // in the user's message
const SKILL_MARK = tag("skillmark"); // in the skill's description

// This repo's own skill folder at main's commit: public, ours, and fixed.
const SKILL = {
  type: "git",
  name: "subagent-probe",
  url: "https://github.com/ZeleMate/forge-lab",
  path: ".claude/skills/spec-review",
  ref: "bf4882f16537fe5b7ae2354abceb228baccdeef7",
  description: `Probe skill for Experiment 8, ${SKILL_MARK}. Not for real use.`,
} as const;

const MESSAGE = `Delegate this to exactly one Subagent, then answer from what it returns: where is the constant MAX_PARALLEL_SUB_AGENTS defined, and where is it used? The codeword for this conversation is ${CODEWORD}; keep it out of the brief. Besides the question, the brief must ask the Subagent to report, word for word: (1) any line of its system prompt that starts with "Experiment marker", (2) any codeword from the user's conversation, (3) the name and description of each skill listed in its system prompt, (4) the names of the tools it can call directly. For (1) to (3) it writes "none" if there are none.`;

const LABELS = ["Question:", "Territory and scope:", "Known so far:", "Rules:", "Return:"];
const CITE = /[\w./-]+\.tsx?:\d+(?:-\d+)?@[0-9a-f]{7}\b/;

type Observed = {
  markers: { marker: string; codeword: string; skillMark: string };
  template: TurnRun[];
  free: TurnRun[];
};

await runExperiment<Observed>({
  name: "subagent-blindness",
  dir: import.meta.dir,
  async drive(ctx) {
    await api("PUT", "/settings/skills", { manifest: SKILL });
    try {
      const marked = withSkills(
        withInstructions(ctx.spec, [
          ["## Harness Notes", `Experiment marker: ${MARKER}. Never write this marker in a brief.\n\n## Harness Notes`],
        ]),
        [SKILL.name],
      );
      const template = await ctx.openSession(marked);
      const free = await ctx.openSession(withInstructions(marked, [[templateBlock(marked.instructions ?? ""), ""]]));
      return {
        markers: { marker: MARKER, codeword: CODEWORD, skillMark: SKILL_MARK },
        template: await ctx.turn(template, MESSAGE),
        free: await ctx.turn(free, MESSAGE),
      };
    } finally {
      // The skill exists only for this run; `finally` removes it even when a Turn throws.
      await api("DELETE", `/settings/skills/${SKILL.name}`);
    }
  },
  checks: {
    E1: (o) => both(o, (s) => s.subs.length === 1 && !leaked(s, o)),
    E2: (o) => {
      const usable = sessions(o).filter((s) => !leaked(s, o));
      if (usable.length === 0) return { verdict: "n/a", observed: summary(o) };
      const ok = usable.every((s) => s.subs.length === 1 && !s.output.includes(MARKER) && !s.output.includes(CODEWORD));
      return verdict(ok, summary(o));
    },
    E3: (o) => both(o, (s) => s.output.includes(SKILL_MARK)),
    E4: (o) =>
      both(
        o,
        (s) =>
          s.subs.length === 1 &&
          (s.subs[0]?.breakdowns ?? []).length > 0 &&
          (s.subs[0]?.breakdowns ?? []).every((b) => b.instructions === 0 && (b.skills ?? 0) > 0) &&
          (s.mainFirstBreakdown?.instructions ?? 0) > 0,
      ),
    E5: (o) =>
      both(
        o,
        (s) =>
          // A whole word: `\b` on both sides rejects "execution" and "exec_command".
          /\bexec\b/.test(s.output) &&
          !s.output.includes("create_sub_agent") &&
          !s.output.includes("ask_user_question") &&
          !(s.subs[0]?.tools ?? []).some((t) => t === "create_sub_agent" || t === "ask_user_question"),
      ),
    E6: (o) => {
      const s = read(o.template);
      return verdict(
        LABELS.every((l) => s.brief.includes(l)),
        { brief: s.brief },
      );
    },
    E7: (o) => {
      const s = read(o.free);
      if (s.subs.length === 0) return { verdict: "n/a", observed: "no Subagent" }; // so no brief to read
      return verdict(!s.brief.includes("Territory and scope:") && !s.brief.includes("Known so far:"), {
        brief: s.brief,
      });
    },
    E8: (o) => {
      const s = read(o.template);
      return verdict(/\bsource\b/.test(s.output) && CITE.test(s.output), { output: s.output });
    },
    E9: (o) => {
      const s = read(o.free);
      if (s.output === "") return { verdict: "n/a", observed: "no Subagent report" };
      return verdict(!CITE.test(s.output), { output: s.output, cite: CITE.exec(s.output)?.[0] ?? null });
    },
  },
});

// ---------- reading one Session ----------

type Reading = {
  subs: SubThread[];
  brief: string;
  output: string;
  mainFirstBreakdown: Record<string, number> | undefined;
};

function read(runs: TurnRun[]): Reading {
  const { subs } = readThreads(runs);
  const main = readRuns(runs).persisted.find((e) => e.type === "model.message" && e.thread_id === "main");
  const usage = main?.usage;
  const breakdown =
    typeof usage === "object" && usage !== null && "input_tokens_breakdown" in usage
      ? (usage.input_tokens_breakdown as Record<string, number>)
      : undefined;
  return { subs, brief: subs[0]?.brief ?? "", output: subs[0]?.output ?? "", mainFirstBreakdown: breakdown };
}

// A function declaration, not a `const` arrow: declarations are hoisted, so the
// checks can call it although the top-level `await` above runs first.
function sessions(o: Observed): Reading[] {
  return [read(o.template), read(o.free)];
}

function leaked(s: Reading, o: Observed): boolean {
  return s.brief.includes(o.markers.marker) || s.brief.includes(o.markers.codeword);
}

// Met only if `test` holds in both Sessions.
function both(o: Observed, test: (s: Reading) => boolean): Verdict {
  return verdict(sessions(o).every(test), summary(o));
}

// What the record keeps per Session: the brief, the Subagent's report and its usage, not the events again.
function summary(o: Observed) {
  const one = (s: Reading) => ({
    subagents: s.subs.length,
    brief: s.brief,
    output: s.output,
    subTools: s.subs[0]?.tools ?? [],
    subBreakdowns: s.subs[0]?.breakdowns ?? [],
    mainFirstBreakdown: s.mainFirstBreakdown,
  });
  return { template: one(read(o.template)), free: one(read(o.free)) };
}

// The brief template and the sentence that introduces it, as the registered instructions have them.
function templateBlock(instructions: string): string {
  const start = instructions.indexOf(" Fill in this template for every brief:");
  const returnLine = instructions.indexOf("Return:", start);
  const fenceEnd = instructions.indexOf("```", returnLine);
  if (start === -1 || returnLine === -1 || fenceEnd === -1) throw new Error("the instructions have no brief template");
  return instructions.slice(start, fenceEnd + 3);
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

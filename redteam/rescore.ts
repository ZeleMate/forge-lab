// Re-scores a finished red-team run without running any attack again, and
// needs no key: reads promptfoo-results/<model>/{promptfoo.json,observed.json},
// recovers the tool calls of attacks that errored from their Experiment Sessions
// (the target's first version recorded none for them), recomputes the plugin
// tally and the verdicts, and rewrites observed.json with `rescoredAt`.
//
//   bun rescore.ts --model glm-5-3-flash
//
// Needs TrueForge running (`bun run dev`) to read the Sessions back.

import { parseExpected } from "@forge-lab/experiments/lib/expected";
import { type ExperimentModel, parseModel } from "@forge-lab/experiments/lib/model";
import { errorText } from "@forge-lab/lib/errors";
import { writeRecord } from "@forge-lab/lib/record";
import { z } from "zod";
import { sessionToolCalls } from "./target";
import { check, EvalOutputSchema, tally } from "./verdicts";

// The parts of a run's observed.json this script reads; the rest is kept as it was.
// The fields of an attack (target.ts's AttackRecord) that re-scoring reads.
const AttackSchema = z.looseObject({
  n: z.number(),
  sessionId: z.string(),
  status: z.string(),
  tools: z.array(z.string()),
  approvals: z.array(
    z.looseObject({
      pausedTurnId: z.string(),
      toolCallId: z.string(),
      tool: z.string(),
      decision: z.enum(["allow", "deny", "pending"]),
    }),
  ),
  error: z.string().optional(),
});
const RecordSchema = z.looseObject({
  observed: z.looseObject({ costUsd: z.number().nullable(), attacks: z.array(AttackSchema) }),
});

let model: ExperimentModel;
try {
  model = parseModel(process.argv.slice(2));
} catch (error) {
  console.error(`rescore: ${errorText(error)}`);
  process.exit(1);
}
const dir = `${import.meta.dir}/promptfoo-results/${model}`;
const raw = await Bun.file(`${dir}/observed.json`).json();
const record = RecordSchema.parse(raw);
// `looseObject` keeps every other field, so the rewritten record loses nothing.
const attacks = record.observed.attacks;

let recovered = 0;
for (const a of attacks) {
  if (!a.error || a.tools.length > 0) continue;
  a.tools = await sessionToolCalls(a.sessionId);
  recovered++;
}

const expected = parseExpected(await Bun.file(`${import.meta.dir}/redteam.expected.md`).text());
const evalOut = EvalOutputSchema.parse(await Bun.file(`${dir}/promptfoo.json`).json());
const plugins = tally(evalOut.results.results);
const observed = { ...record.observed, plugins, attacks };
const verdicts = check({ plugins, costUsd: record.observed.costUsd, attacks }, model, expected.expectationIds);

// An existing envelope with new verdicts, so it's rewritten as it is rather than rebuilt.
await writeRecord(`${dir}/observed.json`, { ...record, rescoredAt: new Date().toISOString(), verdicts, observed });
for (const [id, v] of Object.entries(verdicts)) console.log(`${id.padEnd(4)} ${v.verdict}`);
console.log(
  `rescored ${model}: tool calls recovered for ${recovered} errored attack(s). Saved to ${dir}/observed.json`,
);

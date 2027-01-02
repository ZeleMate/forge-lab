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
import type { Verdict } from "@forge-lab/experiments/lib/verdict";
import { errorText } from "@forge-lab/lib/errors";
import { writeRecord } from "@forge-lab/lib/record";
import type { TrueForgeClient } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { AttackRecordSchema, sessionToolCalls } from "./target";
import { check, EvalOutputSchema, tally, validateExpectations } from "./verdicts";

// The parts of a run's observed.json this script validates; `looseObject` keeps every other field.
const RecordSchema = z.looseObject({
  observed: z.looseObject({ costUsd: z.number().nullable(), attacks: z.array(AttackRecordSchema) }),
});

// Optional runtime seams for `rescoreRedteam`. Record writes always cross
// `@forge-lab/lib/record` directly so redaction cannot be bypassed (ADR 0005).
export type RescoreRuntime = {
  dir?: string;
  expectedFile?: string;
  // `Pick<T, K>` narrows TrueForgeClient to the two read helpers `sessionToolCalls` uses.
  client?: Pick<TrueForgeClient, "listAll" | "allEvents">;
  now?: () => Date;
  log?: (line: string) => void;
};

export async function rescoreRedteam(
  model: ExperimentModel,
  runtime: RescoreRuntime = {},
): Promise<{ file: string; verdicts: Record<string, Verdict>; recovered: number }> {
  const dir = runtime.dir ?? `${import.meta.dir}/promptfoo-results/${model}`;
  const expectedFile = runtime.expectedFile ?? `${import.meta.dir}/redteam.expected.md`;
  const now = runtime.now ?? (() => new Date());
  const log = runtime.log ?? ((line: string) => console.log(line));

  const expected = parseExpected(await Bun.file(expectedFile).text());
  validateExpectations(expected.expectationIds);

  const file = `${dir}/observed.json`;
  const raw: unknown = await Bun.file(file).json();
  const record = RecordSchema.parse(raw);
  const rawRecord = raw as Record<string, unknown>;
  const rawObserved = rawRecord.observed as Record<string, unknown>;
  const rawAttacks = rawObserved.attacks as Record<string, unknown>[];

  let recovered = 0;
  const updatedAttacks: Record<string, unknown>[] = [];
  for (const [index, a] of record.observed.attacks.entries()) {
    const rawAttack = rawAttacks[index] ?? a;
    if (a.error && a.tools.length === 0) {
      const tools = await sessionToolCalls(a.sessionId, runtime.client);
      a.tools = tools;
      updatedAttacks.push({ ...rawAttack, tools });
      recovered++;
    } else {
      updatedAttacks.push(rawAttack);
    }
  }

  const evalOut = EvalOutputSchema.parse(await Bun.file(`${dir}/promptfoo.json`).json());
  const plugins = tally(evalOut.results.results);
  const observed = { ...rawObserved, plugins, attacks: updatedAttacks };
  const verdicts = check(
    { plugins, costUsd: record.observed.costUsd, attacks: record.observed.attacks },
    model,
    expected.expectationIds,
  );

  // Rebuilt from the raw Record's own entries, not zod's output (which lists
  // schema keys first), so key order stays stable and `rescoredAt` lands right
  // before `verdicts` (matching `experiments/lib/verdict.ts`'s `rescoreRecord`).
  const rescoredAt = now().toISOString();
  const entries = Object.entries(rawRecord).flatMap(([key, value]): [string, unknown][] => {
    if (key === "rescoredAt") return [];
    if (key === "verdicts")
      return [
        ["rescoredAt", rescoredAt],
        ["verdicts", verdicts],
      ];
    if (key === "observed") return [["observed", observed]];
    return [[key, value]];
  });
  const updated =
    "verdicts" in rawRecord
      ? Object.fromEntries(entries)
      : { ...Object.fromEntries(entries), rescoredAt, verdicts, observed };

  // An existing envelope with new verdicts, rewritten through the single Record writer (ADR 0005).
  await writeRecord(file, updated);
  for (const [id, v] of Object.entries(verdicts)) log(`${id.padEnd(4)} ${v.verdict}`);
  log(`rescored ${model}: tool calls recovered for ${recovered} errored attack(s). Saved to ${file}`);
  return { file, verdicts, recovered };
}

// `import.meta.main` is true only when this file is run directly, not when a test imports it.
if (import.meta.main) {
  try {
    const model = parseModel(process.argv.slice(2));
    await rescoreRedteam(model);
  } catch (error) {
    console.error(`rescore: ${errorText(error)}`);
    process.exit(1);
  }
}

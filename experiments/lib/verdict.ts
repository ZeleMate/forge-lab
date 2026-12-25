// Marks what a run observed against its expectations (#12), and re-marks a saved
// Record with the checks as they are now. Pure: experiment.ts reads and writes the files.

import { z } from "zod";
import type { ExperimentModel } from "./model";

export type Verdict = { verdict: "met" | "not met" | "n/a"; observed: unknown };

export function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

// An expectation this run can't judge: it says nothing about the model, or the
// run never got as far. What was seen is still recorded.
export function na(observed: unknown): Verdict {
  return { verdict: "n/a", observed };
}

// An expectation about the other model.
export const notCheckedOn = (model: ExperimentModel): Verdict => na(`not checked on ${model}`);

// One check per expectation id. `<O>` is the shape of what the run observed.
export type Checks<O> = Record<string, (observed: O, model: ExperimentModel) => Verdict>;

// Throws unless there's exactly one check per expectation.
export function matchChecks<O>(ids: readonly string[], checks: Checks<O>): void {
  const missing = ids.filter((id) => !(id in checks));
  const extra = Object.keys(checks).filter((id) => !ids.includes(id));
  if (missing.length || extra.length)
    throw new Error(
      `checks don't match the expected file: missing ${missing.join(", ") || "none"}, extra ${extra.join(", ") || "none"}`,
    );
}

// One verdict per expectation id, in the expected file's order.
export function score<O>(
  ids: readonly string[],
  checks: Checks<O>,
  observed: O,
  model: ExperimentModel,
): Record<string, Verdict> {
  // `Object.fromEntries` builds { E1: verdict, ... } from [id, verdict] pairs.
  return Object.fromEntries(
    ids.map((id) => {
      const check = checks[id];
      return [id, check ? check(observed, model) : { verdict: "not met", observed: "no check" }];
    }),
  );
}

// A saved Record with its verdicts recomputed by the current checks (`--rescore`),
// for when a check was wrong and the run itself was fine. Everything else is kept
// as it was, and `rescoredAt` says the verdicts are newer than the run.
export function rescoreRecord<O>(
  record: unknown,
  ids: readonly string[],
  checks: Checks<O>,
  model: ExperimentModel,
  now: Date,
): Record<string, unknown> & { verdicts: Record<string, Verdict> } {
  const parsed = z.looseObject({ model: z.string(), observed: z.unknown() }).safeParse(record);
  if (!parsed.success) throw new Error("the Record has no model or observed field");
  // The run and the rescore must be about the same model's folder.
  if (!parsed.data.model.endsWith(model)) throw new Error(`the Record is for ${parsed.data.model}, not ${model}`);
  // `as O`: the Record was written by this Experiment's own drive, so its observed has O's shape.
  const verdicts = score(ids, checks, parsed.data.observed as O, model);
  // Rebuilt from the Record's own entries, not zod's output (which lists the
  // schema's keys first), so the key order and the diff stay small:
  // `rescoredAt` goes in just before `verdicts`.
  const entries = Object.entries(record as Record<string, unknown>).flatMap(([key, value]): [string, unknown][] =>
    key === "verdicts"
      ? [
          ["rescoredAt", now.toISOString()],
          ["verdicts", verdicts],
        ]
      : key === "rescoredAt"
        ? [] // an earlier rescore's time is replaced, not kept twice
        : [[key, value]],
  );
  return { ...Object.fromEntries(entries), verdicts };
}

// Throws when a check marks a Record's own observation differently from the
// verdict saved with it: then a check, or the reader under it, changed meaning.
export function checkRecord<O>(
  record: unknown,
  ids: readonly string[],
  checks: Checks<O>,
  model: ExperimentModel,
): void {
  const saved = z.looseObject({ verdicts: z.record(z.string(), z.looseObject({ verdict: z.string() })) }).parse(record);
  const now = rescoreRecord(record, ids, checks, model, new Date()).verdicts;
  const differing = ids.filter((id) => saved.verdicts[id]?.verdict !== now[id]?.verdict);
  if (differing.length)
    throw new Error(
      differing.map((id) => `${id} is ${now[id]?.verdict}, the Record says ${saved.verdicts[id]?.verdict}`).join("; "),
    );
}

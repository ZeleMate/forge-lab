// The envelope every Experiment's Record shares (ADR 0005): which Experiment,
// on which model, TrueForge version and Source Snapshot, when, for how long,
// in which Experiment Sessions, then the verdicts and what was observed. Write
// it with `writeRecord` from `@forge-lab/lib/record`, which redacts it.

// What `loadExperimentSpec` returns, reduced to the fields read here. A
// structural type: any object with these fields fits, whatever else it holds.
export type LoadedSpec = { pin: { sha: string }; version: string; spec: { model: { name: string } } };

export type ExperimentRun = {
  experiment: string;
  loaded: LoadedSpec;
  promptfoo?: string; // the red-team Experiment's promptfoo version
  startedAt: Date;
  durationMs: number;
  sessions: string[];
  approvals?: unknown[];
  questions?: unknown[]; // ask_user_question pauses (#124), when there were any
  // As experiment.ts's `Verdict`, kept loose: the envelope writes them, it never reads them.
  verdicts: Record<string, { verdict: string; observed: unknown }>;
  observed: unknown;
};

// The keys are written in this order; a field left `undefined` isn't written
// at all (JSON.stringify skips it), so Records without it keep their shape.
export function experimentRecord(run: ExperimentRun) {
  return {
    experiment: run.experiment,
    model: run.loaded.spec.model.name,
    trueforge: run.loaded.version,
    snapshot: run.loaded.pin.sha,
    promptfoo: run.promptfoo,
    startedAt: run.startedAt.toISOString(),
    durationMs: run.durationMs,
    sessions: run.sessions,
    approvals: run.approvals,
    questions: run.questions,
    verdicts: run.verdicts,
    observed: run.observed,
  };
}

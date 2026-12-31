// What a Turn leaves behind (#12): the shapes every Experiment records and reads.
// Data only. turns.ts produces and decides on it, runs.ts and threads.ts
// read it, and none of them needs another to know what a run looks like.

import { z } from "zod";
import type { Decision } from "./expected";

// ---------- wire shapes ----------
// Only the fields the Experiments read are checked; `looseObject` keeps the rest,
// so the observed record still has every field TrueForge sent.

export const WireEventSchema = z.looseObject({ type: z.string(), id: z.string().optional() });
export type WireEvent = z.infer<typeof WireEventSchema>; // `z.infer` turns a schema into its TypeScript type

// What a Turn waited on before TrueForge 0.185, when such a Turn ended `done`
// with these. Older Records still hold them; since 0.185 the Turn pauses, and
// what it waits on is in its events (turns.ts).
const RequiredActionSchema = z.looseObject({ type: z.string() });
const TurnStateSchema = z.looseObject({
  status: z.string(),
  required_actions: z.array(RequiredActionSchema).optional(),
  metrics: z.record(z.string(), z.number()).optional(),
});
export const TurnSchema = z.looseObject({
  id: z.string(),
  previous_turn_id: z.string().nullish(), // `nullish`: null or left out
  created_at: z.string().optional(),
  state: TurnStateSchema,
});
export type TurnState = z.infer<typeof TurnStateSchema>;

// ---------- one run ----------

export type StreamedEvent = {
  // The SSE `id`: TrueForge's per-Turn sequence number. 0.188's create stream sends none.
  seq: number | null;
  atMs: number; // when it arrived, counted from the request
  event: WireEvent;
};

// One segment of a Turn: from its start or a resume to its end or a pause.
// Since 0.185 a paused Turn runs on after its answers, so one Turn can have
// several segments with the same `turnId` (turns.ts).
export type TurnRun = {
  turnId: string;
  previousTurnId: string | undefined;
  state: TurnState; // as GET .../turns/{id} reads it once the segment ended
  wallMs: number;
  streamed: StreamedEvent[];
  persisted: WireEvent[]; // GET .../events afterwards: the events no earlier segment had
};

// Every segment of one message, in order. The type says there is always a first one
// (a rest element after it: "then any number more"), so no reader has to check or cast.
export type TurnRuns = [TurnRun, ...TurnRun[]];

// The segment a message ended on. `at(-1)` is typed as maybe undefined even here,
// and `??` falls back to the first segment, which the type guarantees.
export function lastRun(runs: Readonly<TurnRuns>): TurnRun {
  return runs.at(-1) ?? runs[0];
}

// `pending`: the call waited at its gate when a question stopped the run, so it
// never ran and was never answered. `user`: the run stopped so the person at
// the TrueForge UI could answer it; their answer is in the Turn waitForUser returns.
export type ApprovalRecord = {
  pausedTurnId: string;
  toolCallId: string;
  tool: string;
  decision: Decision | "pending";
};

// One `ask_user_question` call. `reply` is null when the expected file had none,
// so the run stopped there and the question is the outcome, or when the run
// stopped at that pause for another reason, so the planned reply was never sent.
export type QuestionRecord = {
  pausedTurnId: string;
  toolCallId: string;
  tool: string;
  question: string;
  options: string[];
  reply: string | null;
};

// Every pause one run went through, appended to as `runToEnd` (turns.ts) meets them.
export type PauseLog = { approvals: ApprovalRecord[]; questions: QuestionRecord[] };

// The segments of the last Turn in `runs`, read as one: its latest state, and
// every event persisted across them.
export function wholeTurn(runs: readonly TurnRun[]): TurnRun {
  // `at(-1)` is the last element; throw loudly rather than crashing on undefined if empty.
  const last = runs.at(-1);
  if (!last) throw new Error("wholeTurn requires at least one TurnRun");
  const same = runs.filter((r) => r.turnId === last.turnId);
  return { ...last, persisted: same.flatMap((r) => r.persisted) };
}

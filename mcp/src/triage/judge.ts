// The triage judge's spend-capped boundary (LLM10): seals `Budget` + `Decide`
// behind one interface so callers cannot estimate with different arguments than
// they execute, skip reserving before a call, or forget to settle/release after.

import { errorText } from "@forge-lab/lib/errors";
import type { Budget, Reservation } from "./budget";
import { BilledCallError, type Decide, failureText, type Judged, type Level, type Question } from "./decide";

// The daily budget snapshot in tool JSON, using the repo's snake_case wire format.
export type BudgetView = {
  day: string;
  spent_today_usd: number;
  cap_usd: number;
  left_usd: number;
};

// A discriminated union on `ok`: checking `outcome.ok` narrows to `answers` or
// `reason`. Both branches carry `costUsd` because a failed call can still be billed.
export type JudgeOutcome =
  { ok: true; answers: Judged["answers"]; costUsd: number } | { ok: false; reason: string; costUsd: number };

export interface TriageJudge {
  // Indexed access (`Decide["backend"]`) stays in sync if another backend is added.
  readonly backend: Decide["backend"] | undefined;
  budgetView(): BudgetView;
  score(input: string, questions: Question[], levels: readonly Level[], signal?: AbortSignal): Promise<JudgeOutcome>;
  predicate(input: string, questions: Question[], signal?: AbortSignal): Promise<JudgeOutcome>;
}

const unjudged = (reason: string, costUsd = 0): JudgeOutcome => ({ ok: false, reason, costUsd });

export function createTriageJudge(deps: { decide: Decide | undefined; budget: Budget }): TriageJudge {
  const { decide, budget } = deps;

  // One judged call: estimates with the exact arguments passed to the backend,
  // sets the estimate aside before sending so concurrent calls can't pass the
  // cap together, and settles or releases on every exit path.
  async function invoke(
    input: string,
    questions: Question[],
    levels: readonly Level[] | undefined,
    call: (d: Decide) => Promise<Judged>,
  ): Promise<JudgeOutcome> {
    if (!decide) return unjudged("no triage backend: neither OPENAI_API_KEY nor OPENROUTER_API_KEY is set in mcp/.env");
    const estimateUsd = decide.estimateUsd(input, questions, levels);
    let reserved: Reservation | undefined;
    try {
      reserved = budget.reserve(estimateUsd);
    } catch (error) {
      // A reservation that isn't saved would be forgotten by a restart, so nothing is sent.
      console.error(`triage: couldn't save a reservation of $${estimateUsd}: ${errorText(error)}`);
      return unjudged("the daily triage budget can't be saved, so nothing was sent to the judge");
    }
    if (!reserved) {
      const s = budget.status();
      return unjudged(
        `the daily triage budget is spent, or what's left doesn't cover this call ($${s.spentUsd.toFixed(4)} of $${s.capUsd.toFixed(2)} on ${s.day} UTC)`,
      );
    }
    // Adds the call's cost to the budget: falls back to the estimate when the
    // reported cost is missing or isn't a valid price. Logged, not thrown, when
    // it can't be saved: a failed counter write must not discard a paid answer.
    const settle = (costUsd: number | undefined): number => {
      const usd = costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : estimateUsd;
      try {
        reserved.settle(usd);
      } catch (error) {
        console.error(`triage: couldn't save $${usd} of spend: ${errorText(error)}`);
      }
      return usd;
    };
    try {
      const judged = await call(decide);
      return { ok: true, answers: judged.answers, costUsd: settle(judged.costUsd) };
    } catch (error) {
      const reason = `the ${decide.backend} call failed: ${failureText(error)}`;
      if (error instanceof BilledCallError) return unjudged(reason, settle(error.costUsd));
      reserved.release();
      return unjudged(reason);
    }
  }

  return {
    backend: decide?.backend,
    budgetView() {
      const s = budget.status();
      return { day: s.day, spent_today_usd: s.spentUsd, cap_usd: s.capUsd, left_usd: s.leftUsd };
    },
    score: (input, questions, levels, signal) =>
      invoke(input, questions, levels, (d) => d.score(input, questions, levels, signal)),
    predicate: (input, questions, signal) =>
      invoke(input, questions, undefined, (d) => d.predicate(input, questions, signal)),
  };
}

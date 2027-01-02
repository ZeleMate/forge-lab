// TriageJudge's LLM10 spend-cap protocol tested directly at its interface:
// missing backend, budget exhaustion, concurrent reservations, normal and
// invalid cost settlement, unwritable counter files, and billed vs transient errors.
import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { Budget } from "../src/triage/budget";
import { BilledCallError, type Decide, type Judged, type Level, type Question } from "../src/triage/decide";
import { createTriageJudge, type JudgeOutcome } from "../src/triage/judge";
import { LEVELS } from "../src/triage/tools";
import { fakeClock, tmpBudget } from "./helpers";

const NOON = Date.parse("2026-11-07T12:00:00.000Z");
const QUESTIONS: Question[] = [{ name: "C01", instructions: "Does this file help?" }];

function mockDecide(overrides: Partial<Decide> = {}) {
  const estimates: { input: string; questions: Question[]; levels: readonly Level[] | undefined }[] = [];
  const scoreCalls: { input: string; questions: Question[]; levels: readonly Level[]; signal?: AbortSignal }[] = [];
  const predicateCalls: { input: string; questions: Question[]; signal?: AbortSignal }[] = [];
  const decide: Decide = {
    backend: "decisions",
    estimateUsd(input, questions, levels) {
      estimates.push({ input, questions, levels });
      return 0.05;
    },
    async score(input, questions, levels, signal): Promise<Judged> {
      scoreCalls.push({ input, questions, levels, signal });
      return { answers: { C01: 2.5 }, costUsd: 0.02, ms: 1 };
    },
    async predicate(input, questions, signal): Promise<Judged> {
      predicateCalls.push({ input, questions, signal });
      return { answers: { C01: 0.9 }, costUsd: 0.01, ms: 1 };
    },
    ...overrides,
  };
  return { decide, estimates, scoreCalls, predicateCalls };
}

// Stands in for a disk that fills up during a call: the folder and the counter
// file the reservation just made can no longer be written.
function fillDisk(dir: string) {
  chmodSync(join(dir, "triage-budget.json"), 0o400);
  chmodSync(dir, 0o500);
}

describe("TriageJudge", () => {
  test("returns unjudged with exact reason when no backend is configured", async () => {
    const budget = tmpBudget(fakeClock(NOON), 0.5);
    const judge = createTriageJudge({ decide: undefined, budget });
    expect(judge.backend).toBeUndefined();
    const expected: JudgeOutcome = {
      ok: false,
      reason: "no triage backend: neither OPENAI_API_KEY nor OPENROUTER_API_KEY is set in mcp/.env",
      costUsd: 0,
    };
    expect(await judge.score("input", QUESTIONS, LEVELS)).toEqual(expected);
    expect(await judge.predicate("input", QUESTIONS)).toEqual(expected);
    expect(judge.budgetView()).toEqual({ day: "2026-11-07", spent_today_usd: 0, cap_usd: 0.5, left_usd: 0.5 });
  });

  test("score estimates with the same arguments it executes, forwards signal, and settles spend", async () => {
    const { decide, estimates, scoreCalls } = mockDecide();
    const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });
    const signal = new AbortController().signal;

    expect(judge.backend).toBe("decisions");
    const outcome = await judge.score("files", QUESTIONS, LEVELS, signal);

    expect(outcome).toEqual({ ok: true, answers: { C01: 2.5 }, costUsd: 0.02 });
    expect(estimates).toEqual([{ input: "files", questions: QUESTIONS, levels: LEVELS }]);
    expect(scoreCalls).toEqual([{ input: "files", questions: QUESTIONS, levels: LEVELS, signal }]);
    expect(judge.budgetView()).toEqual({ day: "2026-11-07", spent_today_usd: 0.02, cap_usd: 0.5, left_usd: 0.48 });
  });

  test("predicate estimates with the same arguments it executes, forwards signal, and settles spend", async () => {
    const { decide, estimates, predicateCalls } = mockDecide();
    const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });
    const signal = new AbortController().signal;

    const outcome = await judge.predicate("event", QUESTIONS, signal);

    expect(outcome).toEqual({ ok: true, answers: { C01: 0.9 }, costUsd: 0.01 });
    expect(estimates).toEqual([{ input: "event", questions: QUESTIONS, levels: undefined }]);
    expect(predicateCalls).toEqual([{ input: "event", questions: QUESTIONS, signal }]);
    expect(judge.budgetView()).toEqual({ day: "2026-11-07", spent_today_usd: 0.01, cap_usd: 0.5, left_usd: 0.49 });
  });

  test("refuses without calling the backend once the budget is spent", async () => {
    const { decide, scoreCalls, predicateCalls } = mockDecide();
    const budget = tmpBudget(fakeClock(NOON), 0.5);
    budget.spend(0.48);
    const judge = createTriageJudge({ decide, budget });

    const r1 = await judge.score("files", QUESTIONS, LEVELS);
    const r2 = await judge.predicate("event", QUESTIONS);

    for (const r of [r1, r2]) {
      expect(r).toEqual({
        ok: false,
        reason:
          "the daily triage budget is spent, or what's left doesn't cover this call ($0.4800 of $0.50 on 2026-11-07 UTC)",
        costUsd: 0,
      });
    }
    expect(scoreCalls).toHaveLength(0);
    expect(predicateCalls).toHaveLength(0);
  });

  test("concurrent reservations stop parallel calls from passing the cap together", async () => {
    // Promise.withResolvers creates a deferred promise we can finish on demand.
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const { decide } = mockDecide({
      estimateUsd: () => 0.2,
      async predicate() {
        started += 1;
        await gate.promise;
        return { answers: { C01: 1 }, costUsd: 0.05, ms: 1 };
      },
    });
    const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });

    const pending = Promise.all(Array.from({ length: 5 }, () => judge.predicate("event", QUESTIONS)));
    // Wait a tick so all 5 calls have attempted reservation.
    await Promise.resolve();
    expect(started).toBe(2);
    gate.resolve();

    const outcomes = await pending;
    expect(outcomes.filter((o) => o.ok)).toHaveLength(2);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(3);
    expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.1);

    // Settling freed the unused part of the $0.20 estimates, so another call now fits.
    const next = await judge.predicate("event", QUESTIONS);
    expect(next.ok).toBe(true);
    expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.15);
  });

  for (const badCost of [Number.NaN, Number.POSITIVE_INFINITY, -0.01]) {
    test(`falls back to estimateUsd when reported costUsd is ${badCost}`, async () => {
      const { decide } = mockDecide({
        estimateUsd: () => 0.07,
        score: async () => ({ answers: { C01: 1 }, costUsd: badCost, ms: 1 }),
      });
      const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });

      const outcome = await judge.score("files", QUESTIONS, LEVELS);
      expect(outcome).toEqual({ ok: true, answers: { C01: 1 }, costUsd: 0.07 });
      expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.07);
    });
  }

  for (const billedCost of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -0.01]) {
    test(`falls back to estimateUsd when BilledCallError carries ${billedCost}`, async () => {
      const { decide } = mockDecide({
        estimateUsd: () => 0.08,
        predicate: () => Promise.reject(new BilledCallError("truncated", billedCost)),
      });
      const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });

      const outcome = await judge.predicate("event", QUESTIONS);
      expect(outcome).toEqual({ ok: false, reason: "the decisions call failed: truncated", costUsd: 0.08 });
      expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.08);
    });
  }

  test("BilledCallError settles its cost while a transient error releases its reservation", async () => {
    let mode: "transient" | "billed" | "ok" = "transient";
    const { decide } = mockDecide({
      estimateUsd: () => 0.3,
      async score() {
        if (mode === "transient") throw new OpenAI.APIError(503, undefined, "down", undefined);
        if (mode === "billed") throw new BilledCallError("bad JSON", 0.25);
        return { answers: { C01: 3 }, costUsd: 0.1, ms: 1 };
      },
    });
    const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });

    // Transient error releases its $0.30 reservation and spends nothing.
    const transient = await judge.score("files", QUESTIONS, LEVELS);
    expect(transient).toEqual({
      ok: false,
      reason: "the decisions call failed: HTTP 503 (the provider had an error)",
      costUsd: 0,
    });
    expect(judge.budgetView().spent_today_usd).toBe(0);

    // Billed error settles $0.25, leaving only $0.25 (not enough for another $0.30 estimate).
    mode = "billed";
    const billed = await judge.score("files", QUESTIONS, LEVELS);
    expect(billed).toEqual({ ok: false, reason: "the decisions call failed: bad JSON", costUsd: 0.25 });
    expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.25);

    mode = "ok";
    const blocked = await judge.score("files", QUESTIONS, LEVELS);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toMatch(/budget is spent/);
  });

  test("disk-write failure during settle logs an error, counts spend in memory, and preserves the paid answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-judge-unwritable-"));
    const budget = new Budget({ file: join(dir, "triage-budget.json"), capUsd: 0.5, clock: fakeClock(NOON) });
    const { decide } = mockDecide({
      async score() {
        fillDisk(dir);
        return { answers: { C01: 2.5 }, costUsd: 0.02, ms: 1 };
      },
    });
    const judge = createTriageJudge({ decide, budget });
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await judge.score("files", QUESTIONS, LEVELS);
      expect(outcome).toEqual({ ok: true, answers: { C01: 2.5 }, costUsd: 0.02 });
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(String(errorLog.mock.calls[0]?.[0])).toMatch(/couldn't save \$0\.02 of spend/);
      expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.02);
    } finally {
      errorLog.mockRestore();
      chmodSync(dir, 0o700);
    }
  });

  test("disk-write failure during BilledCallError settle still returns unjudged and counts spend in memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-judge-unwritable-"));
    const budget = new Budget({ file: join(dir, "triage-budget.json"), capUsd: 0.5, clock: fakeClock(NOON) });
    const { decide } = mockDecide({
      async predicate() {
        fillDisk(dir);
        throw new BilledCallError("timed out", 0.04);
      },
    });
    const judge = createTriageJudge({ decide, budget });
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await judge.predicate("event", QUESTIONS);
      expect(outcome).toEqual({ ok: false, reason: "the decisions call failed: timed out", costUsd: 0.04 });
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(String(errorLog.mock.calls[0]?.[0])).toMatch(/couldn't save \$0\.04 of spend/);
      expect(judge.budgetView().spent_today_usd).toBeCloseTo(0.04);
    } finally {
      errorLog.mockRestore();
      chmodSync(dir, 0o700);
    }
  });

  test("nothing is sent when the reservation can't be saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-judge-unwritable-"));
    const budget = new Budget({ file: join(dir, "triage-budget.json"), capUsd: 0.5, clock: fakeClock(NOON) });
    const { decide, scoreCalls } = mockDecide();
    chmodSync(dir, 0o500);
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await createTriageJudge({ decide, budget }).score("files", QUESTIONS, LEVELS);
      expect(outcome).toEqual({
        ok: false,
        reason: "the daily triage budget can't be saved, so nothing was sent to the judge",
        costUsd: 0,
      });
      expect(scoreCalls).toHaveLength(0);
      expect(errorLog).toHaveBeenCalledTimes(1);
    } finally {
      errorLog.mockRestore();
      chmodSync(dir, 0o700);
    }
  });

  test("the reservation is in the file before the backend is called, and gone once it's settled", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "forge-lab-judge-")), "triage-budget.json");
    const onDisk = () => JSON.parse(readFileSync(file, "utf8")) as { spent_usd: number; pending_usd?: object };
    let during: ReturnType<typeof onDisk> | undefined;
    const { decide } = mockDecide({
      async predicate() {
        during = onDisk();
        return { answers: { C01: 1 }, costUsd: 0.01, ms: 1 };
      },
    });
    const budget = new Budget({ file, capUsd: 0.5, clock: fakeClock(NOON) });
    await createTriageJudge({ decide, budget }).predicate("event", QUESTIONS);
    expect(Object.values(during?.pending_usd ?? {})).toEqual([0.05]);
    expect(onDisk()).toEqual({ day: "2026-11-07", spent_usd: 0.01 } as never);
  });

  // The SDK's message quotes the provider's error body, and a provider can quote
  // the key. So can a runtime error about a header that holds a malformed key.
  const MARK = "NEVER-SHOW-THIS";
  const failures: [string, unknown, string][] = [
    ["a 401", new OpenAI.APIError(401, { message: MARK }, MARK, new Headers({ "x-key": MARK })), "HTTP 401"],
    ["a 429", new OpenAI.APIError(429, { message: MARK }, MARK, undefined), "HTTP 429"],
    ["a failed connection", new OpenAI.APIConnectionError({ message: MARK }), "couldn't connect"],
    ["a bad header", new TypeError(`Header 'authorization' has invalid value: 'Bearer ${MARK}'`), "couldn't be sent"],
    ["a thrown string", MARK, "couldn't be sent"],
  ];
  for (const [name, error, shown] of failures)
    test(`${name} is reported in fixed words, never the error's own text, and spends nothing`, async () => {
      const { decide } = mockDecide({ predicate: () => Promise.reject(error) });
      const judge = createTriageJudge({ decide, budget: tmpBudget(fakeClock(NOON), 0.5) });
      const errorLog = spyOn(console, "error").mockImplementation(() => {});
      try {
        const outcome = await judge.predicate("event", QUESTIONS);
        expect(JSON.stringify(outcome)).not.toContain(MARK);
        expect(JSON.stringify(outcome)).toContain(shown);
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain(MARK);
        expect(judge.budgetView().spent_today_usd).toBe(0);
      } finally {
        errorLog.mockRestore();
      }
    });
});

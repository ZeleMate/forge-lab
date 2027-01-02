// The triage tools' $0.50/day budget (#8, #57), written before the code (#54).
// The day is driven by the fake clock, and the counter lives in a file so a
// restart doesn't reset it.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget } from "../src/triage/budget";
import { fakeClock } from "./helpers";

const CAP = 0.5;
const NOON = Date.parse("2026-11-07T12:00:00.000Z");

function budgetFile() {
  return join(mkdtempSync(join(tmpdir(), "forge-lab-budget-")), "triage-budget.json");
}

// Probes whether `usd` fits through the public `reserve` interface, releasing
// immediately so the check leaves no reservation behind.
function fits(b: Budget, usd: number): boolean {
  const r = b.reserve(usd);
  r?.release();
  return r !== undefined;
}

describe("Budget", () => {
  test("a new day starts with nothing spent", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    expect(b.status()).toEqual({ day: "2026-11-07", spentUsd: 0, capUsd: CAP, leftUsd: CAP });
  });

  test("spending adds up, and a call is allowed only if its estimate still fits", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    b.spend(0.3);
    b.spend(0.15);
    expect(b.status().spentUsd).toBeCloseTo(0.45);
    expect(fits(b, 0.05)).toBe(true);
    expect(fits(b, 0.051)).toBe(false);
  });

  test("once the cap is reached, nothing more is allowed, not even a free call", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    b.spend(0.5);
    expect(fits(b, 0)).toBe(false);
    expect(b.status().leftUsd).toBe(0);
  });

  test("the day turns at midnight UTC, and the spend resets", () => {
    const clock = fakeClock(Date.parse("2026-11-07T23:59:59.000Z"));
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock });
    b.spend(0.5);
    expect(fits(b, 0.01)).toBe(false);
    clock.sleep(1_000); // the fake clock's sleep moves `now` forward at once
    expect(b.status()).toEqual({ day: "2026-11-08", spentUsd: 0, capUsd: CAP, leftUsd: CAP });
    expect(fits(b, 0.01)).toBe(true);
  });

  test("the spend survives a restart: a new Budget on the same file starts from it", () => {
    const file = budgetFile();
    new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) }).spend(0.4);
    const again = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON + 60_000) });
    expect(again.status().spentUsd).toBeCloseTo(0.4);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ day: "2026-11-07", spent_usd: 0.4 });
  });

  test("yesterday's file counts as nothing spent today", () => {
    const file = budgetFile();
    writeFileSync(file, JSON.stringify({ day: "2026-11-06", spent_usd: 0.5 }));
    const b = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) });
    expect(b.status().spentUsd).toBe(0);
  });

  test("an unreadable file is treated as fully spent, so a broken counter can't lift the cap", () => {
    const file = budgetFile();
    writeFileSync(file, "not json");
    const b = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) });
    expect(fits(b, 0)).toBe(false);
  });

  test("spending doesn't write over an unreadable file, so a passing glitch can't lock the day", () => {
    const file = budgetFile();
    writeFileSync(file, "not json");
    new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) }).spend(0.01);
    expect(readFileSync(file, "utf8")).toBe("not json");
  });

  test("yesterday's broken amount doesn't lock today", () => {
    const file = budgetFile();
    writeFileSync(file, JSON.stringify({ day: "2026-11-06", spent_usd: null }));
    const b = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) });
    expect(fits(b, 0.01)).toBe(true);
  });

  test("spend that can't be saved still counts, and reaches the file once it can be", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-budget-"));
    const file = join(dir, "triage-budget.json");
    const b = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) });
    chmodSync(dir, 0o500); // a folder nobody can write to stands in for a full disk
    expect(() => b.spend(0.3)).toThrow();
    expect(b.status().spentUsd).toBeCloseTo(0.3);
    expect(fits(b, 0.3)).toBe(false);
    chmodSync(dir, 0o700);
    b.spend(0.1);
    expect(JSON.parse(readFileSync(file, "utf8")).spent_usd).toBeCloseTo(0.4);
    expect(b.status().spentUsd).toBeCloseTo(0.4);
  });
});

describe("Budget.reserve", () => {
  test("calls that run at once can't pass the cap together", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    const taken = Array.from({ length: 10 }, () => b.reserve(0.2)).filter((r) => r !== undefined);
    expect(taken).toHaveLength(2);
  });

  test("settling counts the real cost and frees the estimate", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    b.reserve(0.4)?.settle(0.1);
    expect(b.status().spentUsd).toBeCloseTo(0.1);
    expect(fits(b, 0.4)).toBe(true);
  });

  test("releasing spends nothing, and doing it twice frees the estimate once", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    const other = b.reserve(0.3);
    const mine = b.reserve(0.2);
    mine?.release();
    mine?.release();
    expect(b.status().spentUsd).toBe(0);
    expect(fits(b, 0.2)).toBe(true);
    expect(fits(b, 0.21)).toBe(false); // `other` is still set aside
    other?.release();
  });

  test("a restart during a call keeps its estimate counted until the day ends", () => {
    const file = budgetFile();
    const clock = fakeClock(NOON);
    new Budget({ file, capUsd: CAP, clock }).reserve(0.4); // the server stops before this is settled
    const restarted = new Budget({ file, capUsd: CAP, clock });
    expect(restarted.status().leftUsd).toBeCloseTo(0.1);
    expect(fits(restarted, 0.11)).toBe(false);
    // The new server's own calls don't clear it.
    restarted.reserve(0.05)?.settle(0.05);
    const again = new Budget({ file, capUsd: CAP, clock });
    expect(again.status().spentUsd).toBeCloseTo(0.45);
    clock.sleep(24 * 60 * 60 * 1_000);
    expect(again.status().spentUsd).toBe(0);
    expect(fits(again, 0.5)).toBe(true);
  });

  test("calls with the same estimate are each set aside in the file", () => {
    const file = budgetFile();
    const b = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) });
    b.reserve(0.1);
    b.reserve(0.1);
    expect(new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) }).status().spentUsd).toBeCloseTo(0.2);
  });

  test("settling or releasing takes the estimate out of the file", () => {
    const file = budgetFile();
    const b = new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) });
    b.reserve(0.1)?.settle(0.02);
    b.reserve(0.3)?.release();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ day: "2026-11-07", spent_usd: 0.02 });
  });

  test("a bill above the estimate counts in full, and settling twice counts once", () => {
    const b = new Budget({ file: budgetFile(), capUsd: CAP, clock: fakeClock(NOON) });
    const r = b.reserve(0.49);
    r?.settle(0.51);
    r?.settle(0.51);
    expect(b.status()).toMatchObject({ spentUsd: 0.51, leftUsd: 0 });
    expect(fits(b, 0)).toBe(false);
  });

  test("a reservation that can't be saved throws and sets nothing aside", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-budget-"));
    const b = new Budget({ file: join(dir, "triage-budget.json"), capUsd: CAP, clock: fakeClock(NOON) });
    chmodSync(dir, 0o500);
    expect(() => b.reserve(0.3)).toThrow();
    chmodSync(dir, 0o700);
    expect(fits(b, 0.5)).toBe(true);
  });

  for (const pending of [{ x: -1 }, { x: "0.1" }, [0.1], 0.1])
    test(`a broken set-aside amount (${JSON.stringify(pending)}) counts as fully spent`, () => {
      const file = budgetFile();
      writeFileSync(file, JSON.stringify({ day: "2026-11-07", spent_usd: 0, pending_usd: pending }));
      expect(fits(new Budget({ file, capUsd: CAP, clock: fakeClock(NOON) }), 0)).toBe(false);
    });
});

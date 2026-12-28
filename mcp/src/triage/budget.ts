// The triage tools' daily spending cap (#8: $0.50/day). The counter is saved in
// a file, so restarting the MCP server doesn't reset the day's spend. The day
// turns at midnight UTC, the same on the Mac and in CI.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Clock } from "../clock";

// The file's shape, in snake_case like the repo's other recorded JSON.
type Saved = { day: string; spent_usd: number };

export type BudgetStatus = { day: string; spentUsd: number; capUsd: number; leftUsd: number };

// Money set aside for one call. Exactly one of the two ends it.
export type Reservation = {
  settle(costUsd: number): void; // the call was billed this much
  release(): void; // the call was never billed
};

export class Budget {
  private readonly file: string;
  private readonly capUsd: number;
  private readonly clock: Clock;
  // Set aside for calls that are running now.
  private reservedUsd = 0;
  // Spent, but not in the file: the write failed. Kept here so a full disk
  // can't lift the cap, and added to the file by the next write that works.
  private unsaved: Saved = { day: "", spent_usd: 0 };

  // A constructor that takes one options object reads clearly at the call site:
  // `new Budget({ file, capUsd: 0.5, clock })`.
  constructor(opts: { file: string; capUsd: number; clock: Clock }) {
    this.file = opts.file;
    this.capUsd = opts.capUsd;
    this.clock = opts.clock;
  }

  // `toISOString()` is always UTC, so its first 10 characters are the UTC date.
  private today(): string {
    return new Date(this.clock.now()).toISOString().slice(0, 10);
  }

  // Today's spend in the file, or undefined when the counter can't be read. A
  // file from another day counts as 0.
  private readSaved(): number | undefined {
    let saved: Saved;
    try {
      saved = JSON.parse(readFileSync(this.file, "utf8")) as Saved;
    } catch (error) {
      // No file yet is a normal first run; anything else is a broken counter.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      return undefined;
    }
    if (typeof saved?.day !== "string") return undefined;
    if (saved.day !== this.today()) return 0;
    return typeof saved.spent_usd === "number" ? saved.spent_usd : undefined;
  }

  private unsavedToday(): number {
    return this.unsaved.day === this.today() ? this.unsaved.spent_usd : 0;
  }

  // An unreadable counter counts as the whole cap, so a broken counter can't lift the limit.
  private spentToday(): number {
    return (this.readSaved() ?? this.capUsd) + this.unsavedToday();
  }

  status(): BudgetStatus {
    const spentUsd = this.spentToday();
    return { day: this.today(), spentUsd, capUsd: this.capUsd, leftUsd: Math.max(0, this.capUsd - spentUsd) };
  }

  // Whether a call estimated at `estimateUsd` still fits under the cap, next to
  // the calls that are running. Once the cap is reached, nothing fits, not even
  // a call estimated at $0. Private so callers must reserve rather than check-then-act.
  private allows(estimateUsd: number): boolean {
    const taken = this.spentToday() + this.reservedUsd;
    return taken < this.capUsd && taken + estimateUsd <= this.capUsd + 1e-12;
  }

  // Sets a call's estimate aside before it's sent, or undefined when it doesn't
  // fit. Without this, calls sent together would all check before any had
  // spent, and could pass the cap together.
  reserve(estimateUsd: number): Reservation | undefined {
    if (!this.allows(estimateUsd)) return undefined;
    this.reservedUsd += estimateUsd;
    let open = true;
    const end = () => {
      if (open) this.reservedUsd = Math.max(0, this.reservedUsd - estimateUsd);
      open = false;
    };
    return {
      // Spend first, and free the reservation even when the write throws.
      settle: (costUsd) => {
        try {
          this.spend(costUsd);
        } finally {
          end();
        }
      },
      release: end,
    };
  }

  // Counts `usd` as spent. Throws when it can't be saved, after counting it in memory.
  spend(usd: number): void {
    const saved = this.readSaved();
    const unsaved = this.unsavedToday() + usd;
    this.unsaved = { day: this.today(), spent_usd: unsaved };
    // Don't write over a counter that couldn't be read: that would lock the day at cap + usd.
    if (saved === undefined) return;
    const next: Saved = { day: this.today(), spent_usd: saved + unsaved };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(next));
    this.unsaved = { day: next.day, spent_usd: 0 };
  }
}

// The triage tools' daily spending cap (#8: $0.50/day). The counter is saved in
// a file, so restarting the MCP server doesn't reset the day's spend. The day
// turns at midnight UTC, the same on the Mac and in CI. Money set aside for calls that
// are still running is in the file too, so a restart during a call doesn't free it.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock";

// The file's shape, in snake_case like the repo's other recorded JSON. `pending_usd`
// maps a Budget's id to what it has set aside; it's left out when nothing is.
const Usd = z.number().nonnegative();
const Saved = z.object({ day: z.string(), spent_usd: Usd, pending_usd: z.record(z.string(), Usd).optional() });
type Saved = z.infer<typeof Saved>;

export type BudgetStatus = { day: string; spentUsd: number; capUsd: number; leftUsd: number };

// Money set aside for one call. Exactly one of the two ends it; a second call does nothing.
export type Reservation = {
  settle(costUsd: number): void; // the call was billed this much
  release(): void; // the call was never billed
};

export class Budget {
  private readonly file: string;
  private readonly capUsd: number;
  private readonly clock: Clock;
  // Names this Budget's own entry in the file, so it can tell it from one that an
  // earlier server process left behind.
  private readonly id = randomUUID();
  // Set aside for calls that are running now. Objects, not plain numbers, because a
  // Set keeps one copy of equal numbers, and two calls can have the same estimate.
  private readonly reservations = new Set<{ usd: number }>();
  // Spent, but not in the file: the write failed. Kept here so a full disk
  // can't lift the cap, and added to the file by the next write that works.
  private unsaved = { day: "", usd: 0 };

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

  // Today's counter in the file, or undefined when it can't be read. A file from
  // another day counts as 0, and what was set aside then goes with it.
  private readSaved(): Saved | undefined {
    const fresh: Saved = { day: this.today(), spent_usd: 0 };
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      // No file yet is a normal first run; anything else is a broken counter.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? fresh : undefined;
    }
    // The day is checked on its own first: yesterday's broken amounts don't matter today.
    const dated = Saved.pick({ day: true }).safeParse(json);
    if (!dated.success) return undefined;
    return dated.data.day === fresh.day ? Saved.safeParse(json).data : fresh;
  }

  // What other Budgets have set aside in the file. Normally that's a server that
  // stopped during a call. The provider may still have billed the call and nobody
  // is left to say how much, so its estimate counts as spent until the day ends.
  private leftBehind(saved: Saved): Record<string, number> {
    return Object.fromEntries(Object.entries(saved.pending_usd ?? {}).filter(([id]) => id !== this.id));
  }

  private unsavedToday(): number {
    return this.unsaved.day === this.today() ? this.unsaved.usd : 0;
  }

  private reservedUsd(): number {
    return total([...this.reservations].map((r) => r.usd));
  }

  // An unreadable counter counts as the whole cap, so a broken counter can't lift the limit.
  private spentToday(): number {
    const saved = this.readSaved();
    const inFile = saved ? saved.spent_usd + total(Object.values(this.leftBehind(saved))) : this.capUsd;
    return inFile + this.unsavedToday();
  }

  status(): BudgetStatus {
    const spentUsd = this.spentToday();
    return { day: this.today(), spentUsd, capUsd: this.capUsd, leftUsd: Math.max(0, this.capUsd - spentUsd) };
  }

  // Whether a call estimated at `estimateUsd` still fits under the cap, next to
  // the calls that are running. Once the cap is reached, nothing fits, not even
  // a call estimated at $0. Private so callers must reserve rather than check-then-act.
  private allows(estimateUsd: number): boolean {
    const taken = this.spentToday() + this.reservedUsd();
    return taken < this.capUsd && taken + estimateUsd <= this.capUsd + 1e-12;
  }

  // Sets a call's estimate aside before it's sent, or undefined when it doesn't
  // fit. Without this, calls sent together would all check before any had
  // spent, and could pass the cap together. It's in the file by the time this
  // returns; if it can't be saved this throws, and the call must not be sent.
  reserve(estimateUsd: number): Reservation | undefined {
    if (!this.allows(estimateUsd)) return undefined;
    const mine = { usd: estimateUsd };
    this.reservations.add(mine);
    try {
      this.save();
    } catch (error) {
      this.reservations.delete(mine);
      throw error;
    }
    return {
      // `delete` says whether `mine` was still there, so only the first call counts.
      // One write then swaps the estimate for the cost. If it fails, memory has the
      // cost and the file still has the estimate, so a restart can't free either.
      settle: (costUsd) => {
        if (this.reservations.delete(mine)) this.spend(costUsd);
      },
      release: () => {
        if (!this.reservations.delete(mine)) return;
        try {
          this.save();
        } catch {
          // The file keeps an estimate nobody owes until the next write that works: too high, never too low.
        }
      },
    };
  }

  // Counts `usd` as spent. Throws when it can't be saved, after counting it in memory.
  spend(usd: number): void {
    this.unsaved = { day: this.today(), usd: this.unsavedToday() + usd };
    this.save();
  }

  // Writes the day's spend and everything set aside, in one file write.
  private save(): void {
    const saved = this.readSaved();
    // Don't write over a counter that couldn't be read: that would lock the day at cap + usd.
    if (!saved) return;
    const pending = this.leftBehind(saved);
    if (this.reservations.size) pending[this.id] = this.reservedUsd();
    const next: Saved = {
      day: saved.day,
      spent_usd: saved.spent_usd + this.unsavedToday(),
      ...(Object.keys(pending).length ? { pending_usd: pending } : {}),
    };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(next));
    this.unsaved = { day: next.day, usd: 0 };
  }
}

const total = (amounts: number[]) => amounts.reduce((a, b) => a + b, 0);

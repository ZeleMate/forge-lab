// The newest `fixtures:record` recording, for the scripts that judge a real Turn.
// `undefined` when there is none yet: each script says what to do in its own way.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionEvent } from "../../src/sessions/api";

// Only the fields the scripts read. The recordings are our own output, so they aren't re-checked.
export type Fixture = {
  sessions: { main: { id: string } };
  turns: { pending: { id: string } };
  events: { pending: SessionEvent[] };
};

const DIR = join(import.meta.dir, "..", "..", "fixtures-results");

export async function latestFixture(): Promise<Fixture | undefined> {
  // The names are timestamps, so the last one in order is the newest.
  const recording = readdirSync(DIR).sort().at(-1);
  return recording ? ((await Bun.file(join(DIR, recording)).json()) as Fixture) : undefined;
}

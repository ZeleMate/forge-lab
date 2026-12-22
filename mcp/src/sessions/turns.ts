// Reading Turns over the `SessionsApi` seam: paging a Turn's events, walking
// the Sessions list, and waiting for a Turn to finish. Each pager is capped
// per call, since each caller's cap has its own reason. It says when the cap
// cut it short (`cut`), instead of returning a short list as if it were whole.

import { fromSdk, type OpenAction, openActions } from "@forge-lab/lib/open-actions";
import type { Clock } from "../clock";
import type { Session, SessionEvent, SessionsApi, Turn } from "./api";

// How often anything that waits on a Turn reads it again.
export const POLL_MS = 2_000;

export const EVENTS_PAGE_SIZE = 100;
// The server's largest page of Sessions.
const SESSIONS_PAGE_SIZE = 25;

// What a capped pager found. `cut` is true when it stopped at its page cap
// while the server still had another page.
export type Capped<T> = { items: T[]; cut: boolean };

// A Turn's events, oldest first, at most `maxPages` pages of 100. With `match`,
// only the events it accepts are kept; with `until`, reading stops once that
// many are kept, and no more than that come back. Stopping on `until` isn't a cut:
// the caller got what it asked for.
export async function allEvents(
  api: SessionsApi,
  sessionId: string,
  turnId: string,
  opts: { maxPages: number; match?: (e: SessionEvent) => boolean; until?: number },
): Promise<Capped<SessionEvent>> {
  // `Infinity` as the default makes "no `until`" the same as "never enough".
  const until = opts.until ?? Number.POSITIVE_INFINITY;
  const items: SessionEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < opts.maxPages && items.length < until; page++) {
    const res = await api.listTurnEvents(sessionId, turnId, {
      limit: EVENTS_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    // `...` spreads the page into `push` as separate arguments. Without `match`, every event is kept.
    items.push(...(opts.match ? res.items.filter(opts.match) : res.items));
    cursor = res.next;
    if (!cursor) break;
  }
  const enough = items.length >= until;
  items.splice(until); // `splice(n)` cuts the array down to its first n items, in place
  return { items, cut: cursor !== undefined && !enough };
}

// Every Session, most recently updated first, at most `maxPages` pages of 25.
export async function allSessions(api: SessionsApi, opts: { maxPages: number }): Promise<Capped<Session>> {
  const items: Session[] = [];
  const { cut } = await walkSessions(api, opts.maxPages, async (s) => {
    items.push(s);
    return false; // never stop early: every Session is wanted
  });
  return { items, cut };
}

// The first Session, most recently updated first, that `match` accepts, looking
// at most `maxPages` pages of 25. It stops reading as soon as one matches.
export async function findSession(
  api: SessionsApi,
  match: (s: Session) => Promise<boolean>,
  opts: { maxPages: number },
): Promise<{ session: Session | undefined; cut: boolean }> {
  const { stoppedAt, cut } = await walkSessions(api, opts.maxPages, match);
  return { session: stoppedAt, cut };
}

// The one Sessions pager behind both: hands each Session to `visit`, in order
// and one at a time (`visit` may read the server), and stops at the first one
// it returns true for. `cut`: it stopped at the page cap with pages left.
async function walkSessions(
  api: SessionsApi,
  maxPages: number,
  visit: (s: Session) => Promise<boolean>,
): Promise<{ stoppedAt: Session | undefined; cut: boolean }> {
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await api.listSessions({ limit: SESSIONS_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    for (const session of res.items) if (await visit(session)) return { stoppedAt: session, cut: false };
    cursor = res.next;
    if (!cursor) break;
  }
  return { stoppedAt: undefined, cut: cursor !== undefined };
}

// Reads the Turn every POLL_MS while it's running, until `timeoutMs` has passed
// (on `clock`, so a test's fake clock jumps ahead instead of waiting). The
// last sleep is cut short to land on the deadline, so the final read is at it.
// A paused Turn stops the wait at once: it waits on the user, so waiting out
// the timeout would show nothing new. So does an aborted `signal`, within one poll.
export async function waitForTurn(
  api: SessionsApi,
  clock: Clock,
  sessionId: string,
  turnId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ turn: Turn; waitedMs: number }> {
  const started = clock.now();
  const deadline = started + timeoutMs;
  let turn = await api.getTurn(sessionId, turnId);
  while (isRunning(turn) && clock.now() < deadline && !signal?.aborted) {
    await clock.sleep(Math.min(POLL_MS, deadline - clock.now()));
    turn = await api.getTurn(sessionId, turnId);
  }
  return { turn, waitedMs: clock.now() - started };
}

// Enough for any real Turn; a cut read says so rather than guessing.
const PENDING_EVENT_PAGES = 10;

// What a paused Turn waits on: its open requests, folded from its events
// (lib/open-actions.ts). The state of a paused Turn names none of them.
export async function pendingOf(api: SessionsApi, sessionId: string, turnId: string): Promise<Capped<OpenAction>> {
  const { items, cut } = await allEvents(api, sessionId, turnId, { maxPages: PENDING_EVENT_PAGES });
  return { items: openActions(items.map((e) => fromSdk(e))), cut };
}
// ---------- Turn-state facts ----------

// Still going: running, or paused on the user. Its opposite is a finished
// Turn: done, cancelled or error.
export const isUnfinished = (t: Turn) => t.state.status === "running" || t.state.status === "paused";

// Executing right now, so it can be making tool calls. Narrower than
// unfinished: a paused Turn isn't running. The own-Session scan uses this.
export const isRunning = (t: Turn) => t.state.status === "running";

// Waiting on the user (an Approval, an answer, an MCP sign-in). Since TrueForge
// 0.185 such a Turn pauses, and the answer resumes the same Turn.
export const isPaused = (t: Turn) => t.state.status === "paused";

// How many Approvals or answers a Turn from before 0.185 ended on: then a
// waiting Turn ended `done` with these, and the answer was a new Turn after it.
// 0.185's migration made each one nobody answered `paused`, so on 0.185+ a
// `done` Turn with any was answered. Every other Turn has none.
export function legacyRequiredActions(t: Turn): number {
  return t.state.status === "done" ? t.state.requiredActions.length : 0;
}

// The metrics TrueForge recorded, or undefined while it runs (and for a Turn
// cancelled for the next one, #24). A paused Turn has its cost so far.
export function recordedMetrics(t: Turn) {
  // `in` narrows the state union to the members that have a `metrics` field.
  return ("metrics" in t.state && t.state.metrics) || undefined;
}

// What the Turn cost, or 0 when it has no recorded cost.
export function costOf(t: Turn): number {
  return recordedMetrics(t)?.totalCostInUsd || 0;
}

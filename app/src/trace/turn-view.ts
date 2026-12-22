// What a Turn's persisted state means to someone watching it. Pure, so it's tested
// without a browser or a server.

import { fromSdk, type OpenAction, openActions } from "@forge-lab/lib/open-actions";
import type { TrueForgeApi } from "@truefoundry/trueforge-sdk";

export type TurnState = TrueForgeApi.TurnState;
export type TurnPhase = "running" | "waiting" | "done" | "error" | "cancelled" | "unknown";

// How often the panel re-reads anything that can still change.
export const POLL_MS = 1500;

// What a `paused` Turn waits on. Since TrueForge 0.185 a Turn waiting on an
// Approval, an answer or an MCP sign-in pauses, and its state carries nothing
// else: the requests and their answers are events on the Turn itself.
export function pendingActions(events: readonly TrueForgeApi.SessionEvent[]): OpenAction[] {
  return openActions(events.map((e) => fromSdk(e)));
}

export function turnPhase(state: TurnState): TurnPhase {
  // A `switch` on a discriminant narrows `state` to one member of the union per case.
  switch (state.status) {
    case "running":
      return "running";
    case "paused":
      return "waiting";
    // A `done` Turn from before 0.185 may still list `requiredActions`: its answer
    // was the next Turn. The 0.185 migration made each one nobody answered
    // `paused`, so any left `done` was answered.
    case "done":
      return "done";
    case "error":
      return "error";
    case "cancelled":
      return "cancelled";
    default:
      return "unknown"; // the SDK lets a status it doesn't know through
  }
}

// Can this Turn's persisted events still change? A paused Turn's can: the
// answer lands in it as an event, and the same Turn runs on.
export function isLive(state: TurnState): boolean {
  return state.status === "running" || state.status === "paused";
}

// The events poll for one Turn: null means read once and stop.
export function eventsPollMs(state: TurnState): number | null {
  return isLive(state) ? POLL_MS : null;
}

// When to read again after a read ended; null means never. A Turn that has ended is
// read only once, so a read that failed is tried again until one succeeds.
export function nextReadMs(intervalMs: number | null, failed: boolean): number | null {
  return intervalMs ?? (failed ? POLL_MS : null);
}

// What the panel says about a paused Turn. `events` is null while they aren't read
// (the Turn is folded, or the first read is still under way).
export function waitingText(events: readonly TrueForgeApi.SessionEvent[] | null): string {
  const pending = events ? pendingActions(events).length : 0;
  // Answered but not yet picked up: TrueForge resumes the Turn a moment after the
  // answer lands, and until then it still reads `paused`. Only a request that's
  // there can have been answered; older events may not show it yet.
  if (pending === 0 && events?.some((e) => e.type.endsWith("_required"))) return "Answered, resuming this Turn.";
  const what = pending === 0 ? "the user" : `${pending} ${pending === 1 ? "action" : "actions"}`;
  return `Paused, waiting on ${what}. The answer resumes this same Turn.`;
}

// Only a Turn from before 0.185 can start with an Approval answer, and that
// answer's tool call is named in the Turn before it. Every newer Turn starts
// with user messages, so it needs nothing from its parent.
export function needsPreviousTurn(input: readonly { type: string }[] | undefined): boolean {
  return (input ?? []).some((item) => item.type !== "user.message");
}

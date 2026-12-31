// The background replay behind `fork_turn` from the user's chat (#9): the
// chat's user messages are sent again, one Turn at a time, into a new inline
// Experiment Session, and the Session's `replay` tag records how it ended.

import { errorText } from "@forge-lab/lib/errors";
import { withReplay } from "@forge-lab/lib/experiment-tags";
import type { Clock } from "../clock";
import type { Metadata, SessionsApi, Turn, UserMessage } from "./api";
import { isPaused, isUnfinished, waitForTurn } from "./turns";

// A replayed Turn may take a while on Opus; TrueForge itself stops a Turn at 600 s.
const REPLAY_TURN_TIMEOUT_MS = 660_000;

export function replayRunner(api: SessionsApi, clock: Clock) {
  // Runs the replayed Turns one after another: each must finish before the next
  // chains on it, or creating the next would cancel it (#21 6.2). When `stop`
  // aborts (cancel_session), it cancels the Turn it's on and starts no other.
  return async function replay(newSessionId: string, tags: Metadata, inputs: UserMessage[][], stop?: AbortSignal) {
    const markFailed = (reason: string) =>
      api.updateSession(newSessionId, { metadata: withReplay(tags, { status: "failed", reason }) });
    // Set once a Turn has failed, so an error while writing that down can't
    // replace it as the reason in the tag.
    let turnFailure: string | undefined;
    // True from the moment a Turn may exist until it's known to have ended.
    let turnOpen = false;
    try {
      let previous = "none";
      for (const [index, input] of inputs.entries()) {
        if (stop?.aborted) {
          turnFailure = `cancelled before turn ${index + 1}`;
          await markFailed(turnFailure);
          return;
        }
        // Set before the call: a create that times out may still have started the Turn.
        turnOpen = true;
        const created = await api.createTurn(newSessionId, { input, previousTurnId: previous });
        const { turn } = await waitForTurn(api, clock, newSessionId, created.id, REPLAY_TURN_TIMEOUT_MS, stop);
        turnOpen = false; // from here on, the lines below deal with an unfinished one
        const failed = isPaused(turn)
          ? `turn ${index + 1} wants an Approval or answer`
          : turn.state.status === "done"
            ? undefined
            : stop?.aborted
              ? `cancelled during turn ${index + 1}`
              : `turn ${index + 1} ended ${turn.state.status}`;
        if (failed) {
          turnFailure = failed;
          // A Turn that timed out is still running, and a paused one would wait
          // for an answer nobody gives; stop it so it isn't left unattended.
          if (isUnfinished(turn)) await api.cancel(newSessionId).catch(() => undefined);
          await markFailed(failed);
          return;
        }
        previous = turn.id;
      }
      await api.updateSession(newSessionId, { metadata: withReplay(tags, { status: "done" }) });
    } catch (error) {
      // A failed read says nothing about the Turn, which may still be running
      // and spending with nobody following it.
      if (turnOpen) await api.cancel(newSessionId).catch(() => undefined);
      // Best effort: if TrueForge is unreachable the tag can't be written either.
      // If a Turn had failed, writing its reason is what threw: try that again.
      // `??` falls back only when the left side is undefined (or null).
      const reason = turnFailure ?? errorText(error);
      await markFailed(reason).catch(() => undefined);
      throw error;
    }
  };
}

// The Turns from the root down to `turnId`, following `previousTurnId`.
export function branchTo(turns: Turn[], turnId: string): Turn[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const path: Turn[] = [];
  for (let t = byId.get(turnId); t; t = t.previousTurnId ? byId.get(t.previousTurnId) : undefined) path.unshift(t);
  return path;
}

// Only a Turn's user messages are replayed. A Turn from before 0.185 could
// also carry Approval answers, which belong to the original Turn's pending
// calls; the replay doesn't have those, and a new Turn takes only messages.
export function userMessagesOf(t: Turn): UserMessage[] {
  // `i is UserMessage` is a type predicate: `filter` then returns only that member's type.
  return (t.input ?? []).filter((i): i is UserMessage => i.type === "user.message");
}

// What keeps the write tools from racing each other. Every write reads a
// Session's state, checks it and then changes it, so two writes on one Session
// have to take turns, or both could pass the check. A background replay also
// owns its new Session between its Turns, when no Turn is running to say so.
//
// One gate serves the whole MCP server, not one connection: two TrueForge
// Sessions can target the same Experiment Session. It lives in memory because
// the `replay` tag alone can't say: it stays `running` if the server stops.

export class WriteGate {
  // The last write queued per Session; the next one waits for it.
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly replays = new Map<string, AbortController>();

  // Runs `write` once every earlier write on the same Session has ended.
  async exclusive<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
    const before = this.tails.get(sessionId) ?? Promise.resolve();
    // `then(write, write)` runs it whether the write before succeeded or threw.
    const mine = before.then(write, write);
    this.tails.set(sessionId, mine);
    try {
      return await mine;
    } finally {
      // Forget the queue when nobody queued behind this write.
      if (this.tails.get(sessionId) === mine) this.tails.delete(sessionId);
    }
  }

  // Tracks a background Replay for `sessionId`: registers an AbortController so
  // `isReplaying` and `stopReplay` see it while `run` is active, and always
  // clears the entry in `finally` so the lock can't leak if `run` throws.
  async trackReplay(sessionId: string, run: (stop: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    this.replays.set(sessionId, controller);
    try {
      await run(controller.signal);
    } finally {
      // Remove only our own controller in case a newer Replay replaced this slot.
      if (this.replays.get(sessionId) === controller) this.replays.delete(sessionId);
    }
  }

  isReplaying(sessionId: string): boolean {
    return this.replays.has(sessionId);
  }

  // Asks a replay to stop before its next Turn. False when there is none.
  stopReplay(sessionId: string): boolean {
    const replay = this.replays.get(sessionId);
    replay?.abort();
    return replay !== undefined;
  }
}

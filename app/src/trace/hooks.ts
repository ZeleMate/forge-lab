// The panel's two React hooks: which Session is open, and "keep this value fresh".

import { useEffect, useEffectEvent, useState } from "react";
import { POLL_MS, sessionIdFromPath } from "./model";

const URL_CHECK_MS = 400;

// When to read again after a read ended; null means never. A Turn that has ended is
// read only once, so a read that failed is tried again until one succeeds.
export function nextReadMs(intervalMs: number | null, failed: boolean): number | null {
  return intervalMs ?? (failed ? POLL_MS : null);
}

// Polled, because the SDK's router uses pushState, which fires no event a host can hear.
export function useOpenSessionId(): string | null {
  // Passing a function to useState runs it once, for the first render only.
  const [id, setId] = useState(() => sessionIdFromPath(window.location.pathname));
  useEffect(() => {
    const timer = setInterval(() => setId(sessionIdFromPath(window.location.pathname)), URL_CHECK_MS);
    return () => clearInterval(timer);
  }, []);
  return id;
}

export type Polled<T> = { value: T | null; error: string | null };

// Reads now, then every `intervalMs` (null: until one read succeeds). A new `restartKey` reads again
// straight away. The last good value stays on screen through a failed read, and `load:
// null` holds off reading at all. The next read is scheduled only after the last one
// ends, so a slow server can't pile reads up, and cleanup aborts one still in flight.
export function usePolling<T>(
  load: ((signal: AbortSignal) => Promise<T>) | null,
  intervalMs: number | null,
  restartKey: string,
): Polled<T> {
  const [polled, setPolled] = useState<Polled<T>>({ value: null, error: null });
  // An Effect Event always sees the newest `load` without being an Effect dependency,
  // so a new inline function on each render doesn't restart the polling.
  const read = useEffectEvent((signal: AbortSignal) => load?.(signal));
  const enabled = load !== null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: restartKey is the caller's signal to read again
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      let failed = false;
      try {
        const value = await read(signal);
        if (signal.aborted) return;
        // `undefined` only means nothing to show; the next read is still scheduled below.
        if (value !== undefined) setPolled({ value, error: null });
      } catch (error) {
        if (signal.aborted) return;
        failed = true;
        setPolled((previous) => ({ value: previous.value, error: String(error) }));
      }
      const next = nextReadMs(intervalMs, failed);
      if (next !== null) timer = setTimeout(tick, next);
    };
    void tick(); // `void` marks a promise we deliberately don't await

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, intervalMs, restartKey]);

  return polled;
}

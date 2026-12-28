// The trace panel's reads, through the typed SDK, which parses TrueForge's responses
// and walks its pages. Same-origin in the browser, so they go through Vite's /api
// proxy. Read-only: the app's own writes all go through the chat UI, never this panel.

import { TrueForge } from "@truefoundry/trueforge-sdk";
import type { SessionEvent, Turn } from "./model";

// Just the call signature: Bun's global types add a `preconnect` member to `typeof fetch`.
export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type TraceClientOptions = {
  fetch?: Fetch;
};

export type TraceClient = {
  findAgentId(name: string): Promise<string | undefined>;
  listTurns(sessionId: string, abortSignal?: AbortSignal): Promise<Turn[]>;
  listTurnEvents(sessionId: string, turnId: string, abortSignal?: AbortSignal): Promise<SessionEvent[]>;
};

// `for await` walks the SDK's Page across every page, so a long Turn isn't cut off.
async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of pages) items.push(item);
  return items;
}

export function createTraceClient(baseUrl: string, options?: TraceClientOptions): TraceClient {
  // No retries: the next poll is the retry.
  // The cast only answers Bun's `preconnect` addition to `typeof fetch`; browsers don't have it.
  const sdk = new TrueForge({
    baseUrl,
    maxRetries: 0,
    timeoutInSeconds: 10,
    ...(options?.fetch ? { fetch: options.fetch as typeof fetch } : {}),
  });

  return {
    // GET /agents has no name filter that works, so this matches across every page.
    async findAgentId(name) {
      for await (const agent of await sdk.agents.list({ limit: 100 })) if (agent.name === name) return agent.id;
      return undefined;
    },

    async listTurns(sessionId, abortSignal) {
      return collect(await sdk.sessions.listTurns(sessionId, { limit: 25 }, { abortSignal }));
    },

    async listTurnEvents(sessionId, turnId, abortSignal) {
      return collect(
        await sdk.sessions.listTurnEvents(sessionId, turnId, { limit: 100, order: "asc" }, { abortSignal }),
      );
    },
  };
}

// Built lazily on first browser call so importing this module in Bun never touches `window`.
let browserClient: TraceClient | undefined;
function defaultClient(): TraceClient {
  // `??=` creates the client once and reuses it on later calls.
  browserClient ??= createTraceClient(window.location.origin);
  return browserClient;
}

export function findAgentId(name: string): Promise<string | undefined> {
  return defaultClient().findAgentId(name);
}

export function listTurns(sessionId: string, abortSignal?: AbortSignal): Promise<Turn[]> {
  return defaultClient().listTurns(sessionId, abortSignal);
}

export function listTurnEvents(sessionId: string, turnId: string, abortSignal?: AbortSignal): Promise<SessionEvent[]> {
  return defaultClient().listTurnEvents(sessionId, turnId, abortSignal);
}

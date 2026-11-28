// INTENTIONALLY SEEDED SAST TEST FIXTURE — DO NOT MERGE.
// Throwaway evaluation for CodeQL default setup (never wired into the live MCP server).

export const TRUEFORGE_URL = "http://127.0.0.1:8790";

// Read from environment rather than hard-coding a secret literal (B5 is excluded here).
export const WEBHOOK_TOKEN = process.env.SEEDED_WEBHOOK_TOKEN ?? "";

export interface SessionRecord {
  id: string;
  metadata?: {
    experiment?: boolean;
  };
}

export interface TurnEvent {
  id: string;
  type: string;
  data: {
    callback_url?: string;
    session_id?: string;
  };
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${TRUEFORGE_URL}${path}`, {
    headers: { "content-type": "application/json", ...init?.headers },
    ...init,
  });
  if (!res.ok) {
    throw new Error(`TrueForge API ${res.status} for ${path}`);
  }
  return (await res.json()) as T;
}

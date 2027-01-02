import { defaultFetch, type FetchFn } from "@forge-lab/lib/trueforge";
import { z } from "zod";

// OpenRouter's GET /api/v1/key: `usage` is the key's spend so far, in USD.
const KeySchema = z.looseObject({ data: z.looseObject({ usage: z.number() }) });

export async function keyUsage(key: string, fetch: FetchFn = defaultFetch, timeoutMs = 30_000): Promise<number> {
  const res = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`OpenRouter /key -> HTTP ${res.status}`);
  return KeySchema.parse(await res.json()).data.usage;
}

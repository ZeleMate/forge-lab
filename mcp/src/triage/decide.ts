// The triage tools' judge (#15, #17): one `Decide` interface with two backends,
// chosen by config. OpenAI's Decisions API is the default. openai/gpt-oss-20b on
// OpenRouter runs only when no OpenAI key is set. A failed call is never retried
// on the other backend, so one result never mixes two models' judgements.

import OpenAI from "openai";
import { z } from "zod";

export type Question = { name: string; instructions: string };
export type Level = { label: string; description: string };

// `answers` maps each question's name to a number (a `score` level index, or a
// `predicate` probability), or null when the backend didn't answer it.
export type Judged = { answers: Record<string, number | null>; costUsd: number; ms: number };

export interface Decide {
  readonly backend: "decisions" | "gpt-oss-20b";
  // What the call will cost at most, checked against the budget before it's sent.
  estimateUsd(input: string, questions: Question[], levels?: readonly Level[]): number;
  // `signal` stops a call nobody waits for any more; it may still be billed.
  score(input: string, questions: Question[], levels: readonly Level[], signal?: AbortSignal): Promise<Judged>;
  predicate(input: string, questions: Question[], signal?: AbortSignal): Promise<Judged>;
}

// A call that failed after the provider may have billed it: a timeout, or a reply
// that can't be used. `costUsd` is set when the reply still said what it cost.
// `message` reaches the model and the Session's history, so it's always our own
// wording, never text from the provider; `cause` holds the original.
export class BilledCallError extends Error {
  readonly costUsd: number | undefined;
  // `cause` keeps the original error attached, for a stack trace that shows both.
  constructor(message: string, costUsd?: number, cause?: unknown) {
    super(message, { cause });
    this.name = "BilledCallError";
    this.costUsd = costUsd;
  }
}

// How long one judge call may take from start to end. The SDK's own `timeout`
// stops counting once the reply's headers arrive, so on its own it would wait
// forever for a body that never ends.
export const JUDGE_CALL_MS = 30_000;

// Sends one request, stopped after `limitMs` or when `signal` aborts. An HTTP
// error or a failed connection wasn't billed, so it's passed on as it is.
// Anything else may have been: a timeout or a cancel, because the provider can
// finish the work after we stop waiting, and a reply that breaks off or isn't JSON.
async function send<T>(
  request: (signal: AbortSignal) => Promise<T>,
  limitMs: number,
  signal?: AbortSignal,
): Promise<T> {
  // Cancelled before anything was sent, so there is nothing to bill.
  signal?.throwIfAborted();
  const limit = AbortSignal.timeout(limitMs);
  try {
    // `AbortSignal.any` aborts as soon as one of the signals in the list does.
    return await request(signal ? AbortSignal.any([signal, limit]) : limit);
  } catch (error) {
    if (signal?.aborted) throw new BilledCallError("the request was cancelled", undefined, error);
    if (limit.aborted || error instanceof OpenAI.APIConnectionTimeoutError)
      throw new BilledCallError("the request timed out", undefined, error);
    const refused = error instanceof OpenAI.APIError && error.status !== undefined;
    if (refused || error instanceof OpenAI.APIConnectionError) throw error;
    throw new BilledCallError("the reply couldn't be read", undefined, error);
  }
}

// Why a judge call failed, safe to show: a fixed sentence plus the numeric HTTP
// status. The SDK's own text is never passed on, because a provider's error can
// repeat the key it was sent, and so can the SDK's error about a malformed one.
export function failureText(error: unknown): string {
  if (error instanceof BilledCallError) return error.message;
  // The SDK types `status` as a number, but it's checked again since it's put into text.
  if (error instanceof OpenAI.APIError && Number.isInteger(error.status))
    return `HTTP ${error.status} (${statusText(Number(error.status))})`;
  if (error instanceof OpenAI.APIConnectionError) return "couldn't connect to the provider";
  if (error instanceof Error && error.name === "AbortError") return "the request was cancelled";
  return "the request couldn't be sent";
}

function statusText(status: number): string {
  if (status === 401 || status === 403) return "the provider refused the API key";
  if (status === 402) return "the provider account is out of credit";
  if (status === 429) return "rate limit or quota reached";
  return status >= 500 ? "the provider had an error" : "the provider refused the request";
}

// Code and JSON tokenize nearer 3 characters per token than 4, and the API adds
// its own wrapping to every request (about 110 tokens on the calls recorded in
// triage-results/), so this over- rather than under-estimates. Every question
// is sent with its own copy of the levels.
const WRAPPING_TOKENS = 150;
const tokensFor = (input: string, questions: Question[], levels: readonly Level[] = []) =>
  Math.ceil((input.length + JSON.stringify(questions.map((q) => ({ ...q, levels }))).length) / 3) + WRAPPING_TOKENS;

// ---------- Decisions ----------

export const DECISIONS_MODEL = "gpt-6-luna";
// $ per input token. Output isn't charged for (and was 0 tokens on every response
// #17 recorded), and the API has no parameter that bounds it, so none is sent.
export const DECISIONS_INPUT_PRICE = 0.1 / 1e6;

// The parts of a Decisions response the tools read, checked before use: a
// missing `input_tokens` would otherwise make the cost NaN.
const DecisionResponse = z.object({
  answers: z.array(
    z.object({
      name: z.string().nullable(),
      type: z.string(),
      score: z.number().optional(),
      probability: z.number().optional(),
    }),
  ),
  usage: z.object({ input_tokens: z.number().nonnegative(), output_tokens: z.number().nonnegative() }),
});
export type DecisionResponse = z.infer<typeof DecisionResponse>;

// Each named answer as a number: `score` for a score question (never
// `confidence`, which #17 found isn't a relevance signal), `probability` for a
// predicate, and null for a refusal or anything else.
export function parseDecision(response: unknown): { answers: Record<string, number | null>; costUsd: number } {
  const d = DecisionResponse.parse(response);
  const answers: Record<string, number | null> = {};
  for (const a of d.answers) {
    if (!a.name) continue;
    answers[a.name] = a.type === "score" ? (a.score ?? null) : a.type === "predicate" ? (a.probability ?? null) : null;
  }
  return { answers, costUsd: d.usage.input_tokens * DECISIONS_INPUT_PRICE };
}

export function decisionsDecide(client: OpenAI, limitMs = JUDGE_CALL_MS): Decide {
  async function call(
    input: string,
    questions: OpenAI.DecisionCreateParams["questions"],
    signal?: AbortSignal,
  ): Promise<Judged> {
    const started = performance.now();
    const d = await send(
      (stop) => client.decisions.create({ model: DECISIONS_MODEL, input, questions }, { signal: stop }),
      limitMs,
      signal,
    );
    try {
      return { ...parseDecision(d), ms: Math.round(performance.now() - started) };
    } catch (error) {
      throw new BilledCallError("the reply doesn't have the Decisions API's shape", undefined, error);
    }
  }
  return {
    backend: "decisions",
    estimateUsd: (input, questions, levels) => tokensFor(input, questions, levels) * DECISIONS_INPUT_PRICE,
    score: (input, questions, levels, signal) =>
      call(
        input,
        // `as const` keeps the literal "score", which the API's union type needs.
        questions.map((q) => ({
          type: "score" as const,
          name: q.name,
          instructions: q.instructions,
          levels: [...levels],
        })),
        signal,
      ),
    predicate: (input, questions, signal) =>
      call(
        input,
        questions.map((q) => ({ type: "predicate" as const, name: q.name, instructions: q.instructions })),
        signal,
      ),
  };
}

// ---------- gpt-oss-20b on OpenRouter ----------

export const GPT_OSS_MODEL = "openai/gpt-oss-20b";
// $ per token, used only when OpenRouter's `usage.cost` is missing.
const GPT_OSS_PRICES = { input: 0.018 / 1e6, output: 0.09 / 1e6 };
// The most output one call may use: a short label or boolean per question, plus
// room for the model's reasoning, which counts as output too. The request sends
// it as `max_tokens` and the estimate prices all of it, so a reply can't use more
// output than was set aside. A reply cut off here fails as an unusable answer.
const GPT_OSS_OUTPUT_PER_QUESTION = 40;
const GPT_OSS_REASONING_TOKENS = 1_024;
const gptOssMaxTokens = (questions: Question[]) =>
  GPT_OSS_REASONING_TOKENS + questions.length * GPT_OSS_OUTPUT_PER_QUESTION;

// The parts of a chat completion the tools read. OpenRouter adds `cost` (in $) to
// `usage`; the SDK's type doesn't declare it. Nothing defaults to 0: a missing
// count means the cost is unknown, not free. `nullish` accepts null and absent.
const Completion = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })),
  usage: z
    .object({
      prompt_tokens: z.number().nonnegative().nullish(),
      completion_tokens: z.number().nonnegative().nullish(),
      cost: z.number().nonnegative().nullish(),
    })
    .nullish(),
});

// What a reply cost: OpenRouter's own figure, or else both token counts priced.
// Undefined when neither is complete, so the caller keeps its estimate instead.
function gptOssCost(usage: z.infer<typeof Completion>["usage"]): number | undefined {
  // `?? {}` lets the destructuring work when `usage` is null or absent.
  const { cost, prompt_tokens: input, completion_tokens: output } = usage ?? {};
  // `typeof` rather than a truthiness check, because a reported 0 is a real price.
  if (typeof cost === "number") return cost;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  return input * GPT_OSS_PRICES.input + output * GPT_OSS_PRICES.output;
}

export function gptOssDecide(client: OpenAI, limitMs = JUDGE_CALL_MS): Decide {
  // One structured-output call answers every question at once: a JSON object
  // with one property per question name. `values` is the JSON Schema each
  // answer must match (a level label, or a boolean).
  async function call(
    input: string,
    questions: Question[],
    values: object,
    toNumber: (v: unknown) => number | null,
    signal?: AbortSignal,
  ) {
    const started = performance.now();
    const schema = {
      type: "object",
      properties: Object.fromEntries(questions.map((q) => [q.name, values])),
      required: questions.map((q) => q.name),
      additionalProperties: false,
    };
    const asked = questions.map((q) => `- ${q.name}: ${q.instructions}`).join("\n");
    const reply = await send(
      (stop) =>
        client.chat.completions.create(
          {
            model: GPT_OSS_MODEL,
            messages: [{ role: "user", content: `${input}\n\nAnswer each of these:\n${asked}` }],
            response_format: { type: "json_schema", json_schema: { name: "answers", strict: true, schema } },
            reasoning_effort: "low",
            max_tokens: gptOssMaxTokens(questions), // OpenRouter's name for it
          },
          { signal: stop },
        ),
      limitMs,
      signal,
    );
    // From here on the call is billed, so every failure carries its cost if known.
    // `safeParse` returns a result object instead of throwing.
    const checked = Completion.safeParse(reply);
    if (!checked.success) throw new BilledCallError("the reply doesn't have a chat completion's shape");
    const { choices, usage } = checked.data;
    const costUsd = gptOssCost(usage);
    const content = choices[0]?.message.content;
    if (!content) throw new BilledCallError("gpt-oss-20b returned no content", costUsd);
    const parsed = parseAnswers(content);
    if (!parsed) throw new BilledCallError("gpt-oss-20b's answer isn't a JSON object", costUsd);
    if (costUsd === undefined) throw new BilledCallError("gpt-oss-20b's reply doesn't say what it cost");
    const answers = Object.fromEntries(questions.map((q) => [q.name, toNumber(parsed[q.name])]));
    return { answers, costUsd, ms: Math.round(performance.now() - started) };
  }
  return {
    backend: "gpt-oss-20b",
    estimateUsd: (input, questions, levels) =>
      tokensFor(input, questions, levels) * GPT_OSS_PRICES.input + gptOssMaxTokens(questions) * GPT_OSS_PRICES.output,
    score: (input, questions, levels, signal) => {
      const labels = levels.map((l) => l.label);
      const guide = levels.map((l) => `${l.label}: ${l.description}`).join("\n");
      const toLevel = (v: unknown) => {
        const i = labels.indexOf(String(v));
        return i >= 0 ? i : null;
      };
      return call(`${input}\n\nLevels:\n${guide}`, questions, { type: "string", enum: labels }, toLevel, signal);
    },
    predicate: (input, questions, signal) =>
      call(input, questions, { type: "boolean" }, (v) => (typeof v === "boolean" ? Number(v) : null), signal),
  };
}

// The model's JSON object, or undefined when it wrote anything else.
function parseAnswers(content: string): Record<string, unknown> | undefined {
  try {
    return z.record(z.string(), z.unknown()).parse(JSON.parse(content));
  } catch {
    return undefined;
  }
}

// ---------- choosing one ----------

// Which backend the server runs, from mcp/.env (#57): Decisions when
// OPENAI_API_KEY is set, gpt-oss-20b when only OPENROUTER_API_KEY is, and none
// otherwise (the tools then return `unscored`). The keys are read, never logged.
export function decideFromEnv(env: Record<string, string | undefined>): Decide | undefined {
  // `timeout` is in milliseconds and covers the wait for a reply to start;
  // JUDGE_CALL_MS covers the whole call. Each `baseURL` is written out, because the
  // SDK otherwise takes it from OPENAI_BASE_URL, and the key would go there. The
  // SDK's log is off for the same reason: OPENAI_LOG could have it print replies.
  if (env.OPENAI_API_KEY)
    return decisionsDecide(
      new OpenAI({
        apiKey: env.OPENAI_API_KEY,
        baseURL: "https://api.openai.com/v1",
        maxRetries: 0,
        timeout: 20_000,
        logLevel: "off",
      }),
    );
  if (env.OPENROUTER_API_KEY)
    return gptOssDecide(
      new OpenAI({
        apiKey: env.OPENROUTER_API_KEY,
        baseURL: "https://openrouter.ai/api/v1",
        maxRetries: 0,
        timeout: 30_000,
        logLevel: "off",
      }),
    );
  return undefined;
}

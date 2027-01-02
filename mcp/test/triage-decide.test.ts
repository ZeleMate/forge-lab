// The two `decide()` backends, against fake OpenAI clients that return
// responses in each API's shape: Decisions answers are read by name, ranked by
// `score` (never `confidence`), and priced by input tokens; gpt-oss answers are
// mapped from labels and booleans to the same numbers.
import { describe, expect, spyOn, test } from "bun:test";
import OpenAIClient from "openai";
import {
  BilledCallError,
  DECISIONS_INPUT_PRICE,
  type DecisionResponse,
  decideFromEnv,
  decisionsDecide,
  gptOssDecide,
  parseDecision,
} from "../src/triage/decide";
import { createTriageJudge } from "../src/triage/judge";
import { LEVELS } from "../src/triage/tools";
import { tmpBudget } from "./helpers";

// A Decisions response in the API's shape. `confidence` runs against `score`
// on purpose: a parser that read it would rank C02 first.
const RESPONSE: DecisionResponse = {
  answers: [
    { name: "C01", type: "score", score: 2.6, confidence: 0.4 } as DecisionResponse["answers"][number],
    { name: "C02", type: "score", score: 0.3, confidence: 0.95 } as DecisionResponse["answers"][number],
    { name: "C03", type: "refusal" },
    { name: "calls_exec", type: "predicate", probability: 0.91 },
  ],
  usage: { input_tokens: 4_000, output_tokens: 0 },
};

describe("parseDecision", () => {
  test("reads `score` and `probability` by name, never `confidence`, and null for a refusal", () => {
    const parsed = parseDecision(RESPONSE);
    expect(parsed.answers).toEqual({ C01: 2.6, C02: 0.3, C03: null, calls_exec: 0.91 });
    expect(parsed.costUsd).toBeCloseTo(4_000 * DECISIONS_INPUT_PRICE);
  });

  test("refuses a response without input_tokens instead of pricing it NaN", () => {
    expect(() => parseDecision({ ...RESPONSE, usage: { output_tokens: 0 } })).toThrow();
  });
});

// The error a promise rejects with, so a test can look at its fields.
const failure = (p: Promise<unknown>) => p.then(() => undefined).catch((e: unknown) => e);
const ASK = [{ name: "x", instructions: "a" }];

describe("calls that fail after they were billed", () => {
  test("a Decisions reply in another shape is billed at an unknown cost", async () => {
    const e = await failure(decisionsDecide(fakeClient({ answers: [] })).predicate("input", ASK));
    expect(e).toBeInstanceOf(BilledCallError);
    expect((e as BilledCallError).costUsd).toBeUndefined();
  });

  for (const content of [null, "not json", "[1]"])
    test(`a gpt-oss reply of ${content} still carries what it cost`, async () => {
      const reply = {
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.2 },
      };
      const e = await failure(gptOssDecide(fakeClient(reply)).predicate("input", ASK));
      expect(e).toBeInstanceOf(BilledCallError);
      expect((e as BilledCallError).costUsd).toBe(0.2);
    });

  test("a timeout counts as billed, an HTTP error doesn't", async () => {
    const failing = (error: Error) =>
      ({ decisions: { create: () => Promise.reject(error) } }) as unknown as OpenAIClient;
    const timeout = await failure(
      decisionsDecide(failing(new OpenAIClient.APIConnectionTimeoutError())).predicate("input", ASK),
    );
    expect(timeout).toBeInstanceOf(BilledCallError);
    const http = await failure(
      decisionsDecide(failing(new OpenAIClient.APIError(500, undefined, "down", undefined))).predicate("input", ASK),
    );
    expect(http).not.toBeInstanceOf(BilledCallError);
  });

  // The real SDK against a local server, because where the SDK stops its own
  // timeout, and which error a broken body gives, is what these are about.
  async function against(reply: (req: Request) => Response, run: (client: OpenAIClient) => Promise<unknown>) {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: reply });
    try {
      return await failure(
        run(new OpenAIClient({ apiKey: "test", baseURL: server.url.href, maxRetries: 0, timeout: 5_000 })),
      );
    } finally {
      // `true` also closes connections that are still open.
      await server.stop(true);
    }
  }
  const json = { "content-type": "application/json" };
  // Sends the start of a JSON body and then nothing more.
  const stalled = () =>
    new Response(
      new ReadableStream({
        start: (body) => body.enqueue(new TextEncoder().encode('{"answers":')),
      }),
      { headers: json },
    );

  test("a 200 whose body isn't JSON counts as billed", async () => {
    const e = await against(
      () => new Response("<html>", { headers: json }),
      (client) => decisionsDecide(client).predicate("input", ASK),
    );
    expect(e).toBeInstanceOf(BilledCallError);
  });

  test("a real HTTP error and a refused connection don't", async () => {
    const down = await against(
      () => new Response("{}", { status: 503, headers: json }),
      (client) => decisionsDecide(client).predicate("input", ASK),
    );
    expect(down).toBeInstanceOf(OpenAIClient.APIError);
    // Port 1 on loopback: nothing listens there.
    const nobody = new OpenAIClient({ apiKey: "test", baseURL: "http://127.0.0.1:1", maxRetries: 0 });
    expect(await failure(decisionsDecide(nobody).predicate("input", ASK))).toBeInstanceOf(
      OpenAIClient.APIConnectionError,
    );
  });

  for (const backend of [decisionsDecide, gptOssDecide])
    test(`${backend.name}: a body that never ends is cut off, and counts as billed`, async () => {
      const e = await against(stalled, (client) => backend(client, 100).predicate("input", ASK));
      expect(e).toBeInstanceOf(BilledCallError);
      expect((e as Error).message).toContain("timed out");
    });

  test("a call cancelled on the way counts as billed; one cancelled before it was sent doesn't", async () => {
    let requests = 0;
    const count = () => {
      requests++;
      return stalled();
    };
    const sent = await against(count, (client) =>
      decisionsDecide(client).predicate("input", ASK, AbortSignal.timeout(100)),
    );
    expect(sent).toBeInstanceOf(BilledCallError);
    expect((sent as Error).message).toContain("cancelled");
    expect(requests).toBe(1);
    const unsent = await against(count, (client) =>
      decisionsDecide(client).predicate("input", ASK, AbortSignal.abort()),
    );
    expect(unsent).not.toBeInstanceOf(BilledCallError);
    expect(requests).toBe(1);
  });
});

// A stand-in for the OpenAI client with only the call a backend makes. The
// cast says "trust me": the backends touch nothing else on it.
function fakeClient(reply: unknown, seen: unknown[] = []) {
  const create = async (body: unknown) => {
    seen.push(body);
    return reply;
  };
  return { decisions: { create }, chat: { completions: { create } } } as unknown as OpenAIClient;
}

describe("decisionsDecide", () => {
  test("sends score questions with the levels and returns the parsed answers", async () => {
    const seen: unknown[] = [];
    const decide = decisionsDecide(fakeClient(RESPONSE, seen));
    const judged = await decide.score("input", [{ name: "C01", instructions: "How much?" }], LEVELS);
    expect(judged.answers.C01).toBe(2.6);
    expect(seen[0]).toMatchObject({
      model: "gpt-6-luna",
      questions: [{ type: "score", name: "C01", levels: LEVELS }],
    });
  });

  test("an incomplete usage is charged the estimate, not $0", async () => {
    for (const usage of [undefined, {}, { input_tokens: 5 }, { output_tokens: 0 }]) {
      const decide = decisionsDecide(fakeClient({ ...RESPONSE, usage }));
      const budget = tmpBudget();
      const outcome = await createTriageJudge({ decide, budget }).predicate("input", ASK);
      expect(outcome).toMatchObject({ ok: false, costUsd: decide.estimateUsd("input", ASK) });
      expect(budget.status().spentUsd).toBeCloseTo(outcome.costUsd, 12);
    }
  });

  // The API documents no such parameter, and it doesn't charge for output.
  test("sends no output bound", async () => {
    const seen: object[] = [];
    await decisionsDecide(fakeClient(RESPONSE, seen)).predicate("input", ASK);
    expect(Object.keys(seen[0] ?? {}).sort()).toEqual(["input", "model", "questions"]);
  });

  test("sends predicates without levels", async () => {
    const seen: unknown[] = [];
    await decisionsDecide(fakeClient(RESPONSE, seen)).predicate("input", [{ name: "calls_exec", instructions: "x" }]);
    expect(seen[0]).toMatchObject({ questions: [{ type: "predicate", name: "calls_exec" }] });
  });
});

describe("gptOssDecide", () => {
  const reply = (content: object, cost?: number) => ({
    choices: [{ message: { content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 100, completion_tokens: 10, ...(cost === undefined ? {} : { cost }) },
  });

  test("maps level labels to their index and uses OpenRouter's reported cost", async () => {
    const decide = gptOssDecide(fakeClient(reply({ C01: "partial", C02: "nonsense" }, 0.0002)));
    const judged = await decide.score(
      "input",
      [
        { name: "C01", instructions: "a" },
        { name: "C02", instructions: "b" },
      ],
      LEVELS,
    );
    expect(judged.answers).toEqual({ C01: 2, C02: null });
    expect(judged.costUsd).toBe(0.0002);
  });

  test("maps booleans to 1 and 0", async () => {
    const decide = gptOssDecide(fakeClient(reply({ yes: true, no: false })));
    const judged = await decide.predicate("input", [
      { name: "yes", instructions: "a" },
      { name: "no", instructions: "b" },
    ]);
    expect(judged.answers).toEqual({ yes: 1, no: 0 });
  });

  test("fails, rather than guessing, when the reply has no content", async () => {
    const decide = gptOssDecide(fakeClient({ choices: [{ message: { content: null } }] }));
    await expect(decide.predicate("input", [{ name: "x", instructions: "a" }])).rejects.toThrow(/no content/);
  });

  // `{}` and a lone count used to price the missing counts at 0, so the call looked free.
  const PRICED = { prompt_tokens: 100, completion_tokens: 10 };
  const TOKENS_USD = 100 * (0.018 / 1e6) + 10 * (0.09 / 1e6);
  const usages: [string, unknown, number | undefined][] = [
    ["no usage", undefined, undefined],
    ["a null usage", null, undefined],
    ["an empty usage", {}, undefined],
    ["only prompt_tokens", { prompt_tokens: 100 }, undefined],
    ["only completion_tokens", { completion_tokens: 10 }, undefined],
    ["a negative cost", { ...PRICED, cost: -1 }, undefined],
    ["both counts", PRICED, TOKENS_USD],
    ["a null cost with both counts", { ...PRICED, cost: null }, TOKENS_USD],
    ["a cost of 0", { cost: 0 }, 0],
    ["a cost next to the counts", { ...PRICED, cost: 0.3 }, 0.3],
  ];
  for (const [name, usage, costUsd] of usages)
    for (const content of ['{"x":true}', "not json"])
      test(`${name}, answer ${content}: charged ${costUsd ?? "the estimate"}`, async () => {
        const decide = gptOssDecide(fakeClient({ choices: [{ message: { content } }], usage }));
        const budget = tmpBudget();
        const outcome = await createTriageJudge({ decide, budget }).predicate("input", ASK);
        const expected = costUsd ?? decide.estimateUsd("input", ASK);
        expect(outcome.costUsd).toBeCloseTo(expected, 12);
        expect(budget.status().spentUsd).toBeCloseTo(expected, 12);
      });

  test("bounds the output it asks for, and the estimate covers all of it", async () => {
    for (const questions of [ASK, Array.from({ length: 50 }, (_, i) => ({ name: `q${i}`, instructions: "a" }))]) {
      const seen: unknown[] = [];
      const decide = gptOssDecide(fakeClient(reply({}), seen));
      await decide.predicate("input", questions);
      const { max_tokens } = seen[0] as { max_tokens: number };
      expect(max_tokens).toBe(1_024 + 40 * questions.length);
      expect(decide.estimateUsd("input", questions)).toBeGreaterThan(max_tokens * (0.09 / 1e6));
    }
  });
});

describe("decideFromEnv", () => {
  test("Decisions when OPENAI_API_KEY is set, gpt-oss with only OPENROUTER_API_KEY, else none", () => {
    expect(decideFromEnv({ OPENAI_API_KEY: "test", OPENROUTER_API_KEY: "test" })?.backend).toBe("decisions");
    expect(decideFromEnv({ OPENROUTER_API_KEY: "test" })?.backend).toBe("gpt-oss-20b");
    expect(decideFromEnv({})).toBeUndefined();
  });

  // Every request the SDK makes is caught here, so nothing leaves the machine.
  const MARK = "NEVER-SHOW-THIS";
  const backends = [
    ["OPENAI_API_KEY", "https://api.openai.com/v1/decisions"],
    ["OPENROUTER_API_KEY", "https://openrouter.ai/api/v1/chat/completions"],
  ] as const;
  for (const [key, url] of backends)
    test(`${key} goes only to ${new URL(url).host}, once, and its refusal never shows the key`, async () => {
      // process.env, because that's where the SDK looks for its own settings.
      const before = { url: process.env.OPENAI_BASE_URL, log: process.env.OPENAI_LOG };
      process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/sentinel";
      process.env.OPENAI_LOG = "debug";
      const requested: string[] = [];
      let status = 401;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
        requested.push(input instanceof Request ? input.url : String(input));
        const error = { message: `Incorrect API key provided: ${MARK}` };
        return Response.json({ error }, { status, headers: { "x-echo": MARK } });
      }) as typeof fetch);
      // `as const` keeps the literal names, which spyOn needs to find the methods.
      const logs = (["debug", "info", "log", "warn", "error"] as const).map((m) =>
        spyOn(console, m).mockImplementation(() => {}),
      );
      try {
        const judge = createTriageJudge({ decide: decideFromEnv({ [key]: MARK }), budget: tmpBudget() });
        const refused = await judge.predicate("input", ASK);
        expect(refused).toMatchObject({ ok: false, costUsd: 0 });
        expect(JSON.stringify(refused)).toContain("HTTP 401 (the provider refused the API key)");
        status = 500; // a status the SDK retries by default
        const down = await judge.predicate("input", ASK);
        expect(requested).toEqual([url, url]);
        const shown = JSON.stringify([refused, down, logs.map((l) => l.mock.calls)]);
        expect(shown).not.toContain(MARK);
        expect(shown).not.toContain("Incorrect API key");
      } finally {
        fetchSpy.mockRestore();
        for (const l of logs) l.mockRestore();
        // Assigning undefined to an env variable would store the text "undefined".
        if (before.url === undefined) delete process.env.OPENAI_BASE_URL;
        else process.env.OPENAI_BASE_URL = before.url;
        if (before.log === undefined) delete process.env.OPENAI_LOG;
        else process.env.OPENAI_LOG = before.log;
      }
    });
});

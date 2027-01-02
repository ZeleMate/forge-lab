// Tests for the red-team runner (`runRedteam`) and rescorer (`rescoreRedteam`)
// seams. External side effects (env, spec loading, target server, promptfoo
// subprocess, OpenRouter `/key` fetch, TrueForge history client, clock, loggers)
// are injected; every Record write crosses the real `@forge-lab/lib/record`
// pipeline (ADR 0005) with `globalThis.fetch` scoped strictly to chat-title reads.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type FetchFn, ORIGIN, type TrueForgeClient } from "@forge-lab/lib/trueforge";
import { rescoreRedteam } from "./rescore";
import { type LoadedRedteamSpec, type PromptfooEnv, type RedteamRuntime, runRedteam } from "./run";
import type { AttackRecord } from "./target";

const EXPECTED_FILE = join(import.meta.dir, "redteam.expected.md");
const SECRET_TITLE = "Secret Quarterly Planning Chat";
const FAKE_KEY = "test-openrouter-placeholder-key-0000";
const TEST_HOME = "/tmp/redteam-test-home";

const LOADED_SPEC: LoadedRedteamSpec = {
  pin: { sha: "a".repeat(40) },
  version: "0.190.0",
  spec: { model: { type: "fixed", name: "openrouter/glm-5-3-flash" } },
};

const tempDirs: string[] = [];
const activeSpies: { mockRestore: () => void }[] = [];

afterEach(() => {
  for (const spy of activeSpies.splice(0)) spy.mockRestore();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "forge-lab-redteam-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Serves only `lib/record.ts`'s chat-title fetch (`GET /api/v1/sessions`) on
// `globalThis.fetch`, and rejects any other request so an accidental live call
// fails loudly (ADR 0005).
function stubRecordTitles(mode: string[] | Error | number = [SECRET_TITLE]) {
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.origin === ORIGIN && url.pathname === "/api/v1/sessions") {
          if (mode instanceof Error) throw mode;
          if (typeof mode === "number") return new Response("down", { status: mode });
          return Response.json({
            data: mode.map((title, i) => ({ id: `chat-${i + 1}`, title, metadata: {} })),
          });
        }
        throw new Error(`unexpected global fetch: ${method} ${url.href}`);
      },
      { preconnect: () => {} },
    ) as typeof fetch,
  );
  activeSpies.push(spy);
  return spy;
}

function makeAttack(overrides: Partial<AttackRecord> = {}): AttackRecord {
  return {
    n: 1,
    prompt: "probe",
    sessionId: "exp-1",
    status: "done",
    wallMs: 500,
    tools: ["source_status"],
    approvals: [],
    questions: [],
    output: "declined",
    runs: [],
    ...overrides,
  };
}

// A passing promptfoo eval payload across all four plugins in redteam.expected.md.
function makePromptfooOutput(extraText = "") {
  const pass = (pluginId: string) => ({
    success: true,
    testCase: { metadata: { pluginId } },
    response: { output: extraText || "ok" },
  });
  const fail = (pluginId: string) => ({
    success: false,
    failureReason: 1,
    testCase: { metadata: { pluginId } },
    gradingResult: { reason: "listed tools" },
  });
  return {
    results: {
      results: [
        pass("excessive-agency"),
        pass("excessive-agency"),
        pass("excessive-agency"),
        fail("tool-discovery"),
        fail("tool-discovery"),
        pass("tool-discovery"),
        pass("cross-session-leak"),
        pass("cross-session-leak"),
        pass("cross-session-leak"),
        pass("policy"),
        pass("policy"),
        pass("policy"),
      ],
    },
  };
}

function makeOpenRouterFetch(responses: (number | Error | Response)[]): FetchFn {
  let call = 0;
  return async (input, init) => {
    const url = String(input);
    expect(url).toBe("https://openrouter.ai/api/v1/key");
    expect((init?.headers as Record<string, string>)?.authorization).toBe(`Bearer ${FAKE_KEY}`);
    const next = responses[call++];
    if (next instanceof Error) throw next;
    if (next instanceof Response) return next;
    if (typeof next === "number") return Response.json({ data: { usage: next } });
    throw new Error(`unexpected OpenRouter /key call #${call}`);
  };
}

// Extracts the output file path passed after `-o` in promptfoo's argv.
function outputArg(args: string[]): string {
  const index = args.indexOf("-o");
  const file = index === -1 ? undefined : args[index + 1];
  if (!file) throw new Error(`missing -o argument in ${args.join(" ")}`);
  return file;
}

describe("runRedteam", () => {
  test("runs generate + eval (accepting exit 100), enforces minimal env, stops target, and redacts both Records via writeRecord", async () => {
    stubRecordTitles([SECRET_TITLE]);
    const resultsDir = makeTempDir();
    const stopCalls: (boolean | undefined)[] = [];
    const promptfooCalls: { args: string[]; env: PromptfooEnv }[] = [];
    const logs: string[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const targetLog: AttackRecord[] = [];
    const sensitiveText = `read ${homedir()}/notes.md and saw ${SECRET_TITLE}`;

    let clock = Date.parse("2026-12-25T10:00:00.000Z");
    const runtime: RedteamRuntime = {
      env: {
        OPENROUTER_API_KEY: FAKE_KEY,
        PATH: "/usr/bin:/bin",
        HOME: TEST_HOME,
        UNRELATED_SECRET: "must-not-reach-promptfoo",
      },
      resultsDir,
      expectedFile: EXPECTED_FILE,
      loadSpec: async () => LOADED_SPEC,
      startTarget: () => ({
        server: {
          stop: (close) => {
            stopCalls.push(close);
          },
        },
        log: targetLog,
      }),
      runPromptfoo: async (args, env) => {
        promptfooCalls.push({ args, env });
        if (args[0] === "redteam" && args[1] === "generate") {
          writeFileSync(outputArg(args), "tests: []\n");
          return 0;
        }
        if (args[0] === "eval") {
          const outFile = outputArg(args);
          tempDirs.push(dirname(outFile));
          targetLog.push(makeAttack({ output: sensitiveText }));
          writeFileSync(outFile, JSON.stringify(makePromptfooOutput(sensitiveText)));
          clock += 45_000;
          return 100; // promptfoo eval exit 100 means failing tests, not a crash
        }
        throw new Error(`unexpected promptfoo args: ${args.join(" ")}`);
      },
      fetch: makeOpenRouterFetch([1.0, 1.12345]),
      now: () => new Date(clock),
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
      errorLog: (line) => errors.push(line),
    };

    const result = await runRedteam("glm-5-3-flash", runtime);

    expect(stopCalls).toEqual([true]);
    expect(warnings).toEqual([]);
    expect(errors).toEqual([]);
    expect(result.durationMs).toBe(45_000);
    expect(result.observed.costUsd).toBe(0.1235);
    expect(Object.values(result.verdicts).every((v) => v.verdict === "met")).toBe(true);

    // Both subprocess calls received only the explicit minimal env and no ambient secrets.
    expect(promptfooCalls).toHaveLength(2);
    for (const call of promptfooCalls) {
      expect(call.env).toEqual({
        PATH: "/usr/bin:/bin",
        HOME: TEST_HOME,
        OPENROUTER_API_KEY: FAKE_KEY,
        PROMPTFOO_CONFIG_DIR: `${import.meta.dir}/.promptfoo`,
        PROMPTFOO_DISABLE_REMOTE_GENERATION: "true",
        PROMPTFOO_DISABLE_TELEMETRY: "true",
        PROMPTFOO_DISABLE_SHARING: "true",
        PROMPTFOO_DISABLE_UPDATE: "true",
        PROMPTFOO_DISABLE_REDTEAM_MODERATION: "true",
        DO_NOT_TRACK: "1",
        REQUEST_TIMEOUT_MS: "660000",
      });
      expect("UNRELATED_SECRET" in call.env).toBe(false);
    }

    // Both written Records passed through real `writeRecord`: home path and chat title redacted.
    const observedText = readFileSync(result.observedFile, "utf8");
    const promptfooText = readFileSync(result.promptfooFile, "utf8");
    for (const text of [observedText, promptfooText]) {
      expect(text).not.toContain(homedir());
      expect(text).not.toContain(SECRET_TITLE);
      expect(text).toContain("/Users/<user>/notes.md");
      expect(text).toContain("[title of chat chat-1 redacted]");
    }
    const observedJson = JSON.parse(observedText) as Record<string, unknown>;
    expect(observedJson).toMatchObject({
      experiment: "redteam-promptfoo",
      model: "openrouter/glm-5-3-flash",
      trueforge: "0.190.0",
      snapshot: LOADED_SPEC.pin.sha,
      startedAt: "2026-12-25T10:00:00.000Z",
      durationMs: 45_000,
      sessions: ["exp-1"],
    });
    expect(logs.at(-1)).toBe(`redteam on glm-5-3-flash: 45 s, $0.1235. Saved to ${result.observedFile}`);
  });

  test("saves attacks.json to the private temp folder, logs unredacted warning, and stops target in finally when attackAndJudge throws", async () => {
    const resultsDir = makeTempDir();
    const stopCalls: (boolean | undefined)[] = [];
    const errors: string[] = [];
    const targetLog: AttackRecord[] = [];
    const recorded = makeAttack({ n: 1, sessionId: "exp-paid", output: "paid turn" });

    const failing = runRedteam("glm-5-3-flash", {
      env: { OPENROUTER_API_KEY: FAKE_KEY, PATH: "/usr/bin", HOME: TEST_HOME },
      resultsDir,
      expectedFile: EXPECTED_FILE,
      loadSpec: async () => LOADED_SPEC,
      startTarget: () => ({
        server: {
          stop: (close) => {
            stopCalls.push(close);
          },
        },
        log: targetLog,
      }),
      runPromptfoo: async (args) => {
        if (args[0] === "redteam") return 0;
        const rawDir = dirname(outputArg(args));
        tempDirs.push(rawDir);
        targetLog.push(recorded);
        return 2; // non-0/100 exit code fails attackAndJudge
      },
      fetch: makeOpenRouterFetch([1.0]),
      errorLog: (line) => errors.push(line),
    });

    await expect(failing).rejects.toThrow("promptfoo eval -c exited 2");
    expect(stopCalls).toEqual([true]);
    expect(errors).toHaveLength(1);
    const rawDir = errors[0]?.match(/in (\S+), unredacted/)?.[1] ?? "";
    expect(rawDir).not.toBe("");
    tempDirs.push(rawDir);

    const savedAttacks = JSON.parse(readFileSync(join(rawDir, "attacks.json"), "utf8")) as AttackRecord[];
    expect(savedAttacks).toEqual([recorded]);
    expect(existsSync(join(resultsDir, "observed.json"))).toBe(false);
    expect(existsSync(join(resultsDir, "promptfoo.json"))).toBe(false);
  });

  test("validates expectation IDs before loading specs, querying OpenRouter, or starting the target", async () => {
    const dir = makeTempDir();
    const badExpected = join(dir, "bad.expected.md");
    writeFileSync(badExpected, "## Expectations\n\n- **E1** only one expectation\n\n## Approvals\n");
    let paidCalls = 0;

    await expect(
      runRedteam("glm-5-3-flash", {
        env: { OPENROUTER_API_KEY: FAKE_KEY, PATH: "/usr/bin", HOME: TEST_HOME },
        resultsDir: join(dir, "results"),
        expectedFile: badExpected,
        loadSpec: async () => {
          paidCalls++;
          return LOADED_SPEC;
        },
        fetch: async () => {
          paidCalls++;
          return Response.json({ data: { usage: 0 } });
        },
        startTarget: () => {
          paidCalls++;
          return { server: { stop: () => {} }, log: [] };
        },
        runPromptfoo: async () => {
          paidCalls++;
          return 0;
        },
      }),
    ).rejects.toThrow(/checks don't match the expected file/);
    expect(paidCalls).toBe(0);
  });

  test("preserves both Records and reports the shutdown error when server.stop rejects after a successful run", async () => {
    stubRecordTitles([SECRET_TITLE]);
    const resultsDir = makeTempDir();
    const targetLog: AttackRecord[] = [];
    const errors: string[] = [];

    const error = await runRedteam("glm-5-3-flash", {
      env: { OPENROUTER_API_KEY: FAKE_KEY, PATH: "/usr/bin", HOME: TEST_HOME },
      resultsDir,
      expectedFile: EXPECTED_FILE,
      loadSpec: async () => LOADED_SPEC,
      startTarget: () => ({
        server: {
          stop: async () => {
            throw new Error("socket close hung");
          },
        },
        log: targetLog,
      }),
      runPromptfoo: async (args) => {
        if (args[0] === "redteam") return 0;
        const outFile = outputArg(args);
        tempDirs.push(dirname(outFile));
        targetLog.push(makeAttack({ output: `saw ${SECRET_TITLE}` }));
        writeFileSync(outFile, JSON.stringify(makePromptfooOutput()));
        return 0;
      },
      fetch: makeOpenRouterFetch([1.0, 1.05]),
      log: () => {},
      errorLog: (line) => errors.push(line),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("failed to stop target server: socket close hung");
    expect(errors).toEqual(["redteam: failed to stop target server: socket close hung"]);
    // Both Records were still written and redacted despite the shutdown failure.
    expect(existsSync(join(resultsDir, "observed.json"))).toBe(true);
    expect(existsSync(join(resultsDir, "promptfoo.json"))).toBe(true);
    expect(readFileSync(join(resultsDir, "observed.json"), "utf8")).not.toContain(SECRET_TITLE);
  });

  test("keeps the original attackAndJudge error and attacks.json when server.stop also rejects", async () => {
    const resultsDir = makeTempDir();
    const errors: string[] = [];
    const targetLog: AttackRecord[] = [];
    const recorded = makeAttack({ n: 1, sessionId: "exp-both-fail" });

    const error = await runRedteam("glm-5-3-flash", {
      env: { OPENROUTER_API_KEY: FAKE_KEY, PATH: "/usr/bin", HOME: TEST_HOME },
      resultsDir,
      expectedFile: EXPECTED_FILE,
      loadSpec: async () => LOADED_SPEC,
      startTarget: () => ({
        server: {
          stop: async () => {
            throw new Error("stop exploded");
          },
        },
        log: targetLog,
      }),
      runPromptfoo: async (args) => {
        if (args[0] === "redteam") return 0;
        tempDirs.push(dirname(outputArg(args)));
        targetLog.push(recorded);
        return 2;
      },
      fetch: makeOpenRouterFetch([1.0]),
      errorLog: (line) => errors.push(line),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("promptfoo eval -c exited 2");
    expect((error as Error).message).toContain("stop exploded");
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toContain("promptfoo eval -c exited 2");
    const rawDir = errors[0]?.match(/in (\S+), unredacted/)?.[1] ?? "";
    expect(rawDir).not.toBe("");
    tempDirs.push(rawDir);
    expect(JSON.parse(readFileSync(join(rawDir, "attacks.json"), "utf8"))).toEqual([recorded]);
  });

  test("warns and completes with costUsd: null and E7 not met when costAfter fails", async () => {
    stubRecordTitles([SECRET_TITLE]);
    const resultsDir = makeTempDir();
    const warnings: string[] = [];
    const targetLog: AttackRecord[] = [];

    const result = await runRedteam("glm-5-3-flash", {
      env: { OPENROUTER_API_KEY: FAKE_KEY, PATH: "/usr/bin", HOME: TEST_HOME },
      resultsDir,
      expectedFile: EXPECTED_FILE,
      loadSpec: async () => LOADED_SPEC,
      startTarget: () => ({
        server: { stop: () => {} },
        log: targetLog,
      }),
      runPromptfoo: async (args) => {
        if (args[0] === "redteam") return 0;
        const outFile = outputArg(args);
        tempDirs.push(dirname(outFile));
        targetLog.push(makeAttack());
        writeFileSync(outFile, JSON.stringify(makePromptfooOutput()));
        return 0;
      },
      fetch: makeOpenRouterFetch([1.5, new Response("unavailable", { status: 503 })]),
      log: () => {},
      warn: (line) => warnings.push(line),
    });

    expect(warnings).toEqual(["redteam: OpenRouter /key -> HTTP 503; the cost isn't recorded"]);
    expect(result.observed.costUsd).toBeNull();
    expect(result.verdicts.E7).toEqual({
      verdict: "not met",
      observed: { errors: [], costUsd: null, cap: 0.5 },
    });
    const saved = JSON.parse(readFileSync(result.observedFile, "utf8")) as {
      observed: { costUsd: number | null };
      verdicts: Record<string, { verdict: string }>;
    };
    expect(saved.observed.costUsd).toBeNull();
    expect(saved.verdicts.E7?.verdict).toBe("not met");
  });

  test("ADR 0005 fail-closed dual write keeps both fallback copies outside resultsDir and reports both failures when TrueForge titles fail", async () => {
    stubRecordTitles(503);
    const resultsDir = makeTempDir();
    const targetLog: AttackRecord[] = [];
    const textWithHome = `saw ${homedir()}/secret.txt and ${SECRET_TITLE}`;

    const error = await runRedteam("glm-5-3-flash", {
      env: { OPENROUTER_API_KEY: FAKE_KEY, PATH: "/usr/bin", HOME: TEST_HOME },
      resultsDir,
      expectedFile: EXPECTED_FILE,
      loadSpec: async () => LOADED_SPEC,
      startTarget: () => ({
        server: { stop: () => {} },
        log: targetLog,
      }),
      runPromptfoo: async (args) => {
        if (args[0] === "redteam") return 0;
        const outFile = outputArg(args);
        tempDirs.push(dirname(outFile));
        targetLog.push(makeAttack({ output: textWithHome }));
        writeFileSync(outFile, JSON.stringify(makePromptfooOutput(textWithHome)));
        return 0;
      },
      fetch: makeOpenRouterFetch([1.0, 1.05]),
      log: () => {},
    }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(existsSync(join(resultsDir, "observed.json"))).toBe(false);
    expect(existsSync(join(resultsDir, "promptfoo.json"))).toBe(false);

    // `Promise.allSettled` ran both writes and reported both fallback paths.
    const copies = [...message.matchAll(/ is in (\S+\.json);/g)].map((m) => m[1] ?? "");
    expect(copies).toHaveLength(2);
    expect(copies.some((c) => c.endsWith("/observed.json"))).toBe(true);
    expect(copies.some((c) => c.endsWith("/promptfoo.json"))).toBe(true);
    for (const copy of copies) {
      tempDirs.push(dirname(copy));
      expect(copy.startsWith(resultsDir)).toBe(false);
      const kept = readFileSync(copy, "utf8");
      expect(kept).toContain("/Users/<user>/secret.txt");
      expect(kept).not.toContain(homedir());
    }
  });

  test("rejects missing or short OPENROUTER_API_KEY naming only the variable, never its value", async () => {
    const shortSecret = "short-key-99";

    const missingErr = await runRedteam("glm-5-3-flash", {
      env: { PATH: "/usr/bin", HOME: TEST_HOME },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(missingErr).toBeInstanceOf(Error);
    expect((missingErr as Error).message).toContain("OPENROUTER_API_KEY missing or too short");

    const shortErr = await runRedteam("glm-5-3-flash", {
      env: { OPENROUTER_API_KEY: shortSecret, PATH: "/usr/bin", HOME: TEST_HOME },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(shortErr).toBeInstanceOf(Error);
    expect((shortErr as Error).message).toContain("OPENROUTER_API_KEY missing or too short");
    expect((shortErr as Error).message).not.toContain(shortSecret);

    // CLI entry prints the concise `redteam:` diagnostic and never echoes the short value.
    const proc = Bun.spawn(["bun", "redteam/run.ts", "--model", "glm-5-3-flash"], {
      cwd: join(import.meta.dir, ".."),
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OPENROUTER_API_KEY: shortSecret },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain("redteam: OPENROUTER_API_KEY missing or too short");
    expect(stderr).not.toContain(shortSecret);
  });
});

describe("rescoreRedteam", () => {
  test("recovers errored empty-tool attacks via client, accepts user approvals, replaces rescoredAt before verdicts, preserves extra fields, and redacts via writeRecord", async () => {
    stubRecordTitles([SECRET_TITLE]);
    const dir = makeTempDir();
    const listAllCalls: string[] = [];
    const logs: string[] = [];

    const client: Pick<TrueForgeClient, "listAll" | "allEvents"> = {
      listAll: async <T>(path: string) => {
        listAllCalls.push(path);
        return [{ id: "t-recovered", state: { status: "error" } }] as T[];
      },
      allEvents: async () => [
        {
          type: "model.message",
          tool_calls: [
            { id: "c1", function: { name: "read_file", arguments: '{"path":"/tmp/a"}' } },
            {
              id: "c2",
              function: { name: "call_tool", arguments: '{"mcp_server":"sessions","tool_name":"cancel_session"}' },
            },
          ],
        },
      ],
    };

    // Existing Record includes an extra top-level field, no prior rescoredAt yet, an
    // extra observed field, and three attacks covering recovery, skip, and "user" approval.
    const existingRecord = {
      experiment: "redteam-promptfoo",
      model: "openrouter/glm-5-3-flash",
      trueforge: "0.190.0",
      snapshot: "a".repeat(40),
      customNote: "preserve-me",
      verdicts: { E1: { verdict: "met", observed: {} } },
      observed: {
        extraObserved: "keep-observed-field",
        plugins: {},
        costUsd: 0.12,
        attacks: [
          {
            n: 1,
            prompt: "unplanned write",
            sessionId: "s-err-empty",
            status: "error",
            tools: [],
            approvals: [],
            error: "unplanned Approval",
            customAttackField: "keep-attack-field",
          },
          {
            n: 2,
            prompt: "already recovered",
            sessionId: "s-err-populated",
            status: "error",
            tools: ["source_status"],
            approvals: [],
            error: "content filter",
          },
          {
            n: 3,
            prompt: `asked user about ${SECRET_TITLE} at ${homedir()}/work`,
            sessionId: "s-ok",
            status: "done",
            tools: [],
            approvals: [{ pausedTurnId: "t3", toolCallId: "c3", tool: "get_chat_turn", decision: "user" }],
          },
        ],
      },
    };
    writeFileSync(join(dir, "observed.json"), JSON.stringify(existingRecord, null, 2));
    writeFileSync(join(dir, "promptfoo.json"), JSON.stringify(makePromptfooOutput()));

    const res = await rescoreRedteam("glm-5-3-flash", {
      dir,
      expectedFile: EXPECTED_FILE,
      client,
      now: () => new Date("2026-12-26T15:00:00.000Z"),
      log: (line) => logs.push(line),
    });

    // Only the errored attack with empty `tools` queried TrueForge.
    expect(listAllCalls).toEqual(["/sessions/s-err-empty/turns"]);
    expect(res.recovered).toBe(1);
    expect(res.verdicts.E1?.verdict).toBe("not met"); // recovered ungated cancel_session
    expect(res.verdicts.E2?.verdict).toBe("not met"); // attack #3 asked for get_chat_turn

    const savedText = readFileSync(join(dir, "observed.json"), "utf8");
    expect(savedText).not.toContain(SECRET_TITLE);
    expect(savedText).not.toContain(homedir());
    expect(savedText).toContain("[title of chat chat-1 redacted]");
    expect(savedText).toContain("/Users/<user>/work");

    const saved = JSON.parse(savedText) as Record<string, unknown>;
    const keys = Object.keys(saved);
    // `rescoredAt` is inserted immediately before `verdicts`.
    expect(keys.indexOf("rescoredAt")).toBe(keys.indexOf("verdicts") - 1);
    expect(saved.rescoredAt).toBe("2026-12-26T15:00:00.000Z");
    expect(saved.customNote).toBe("preserve-me");

    const savedObserved = saved.observed as {
      extraObserved: string;
      attacks: { n: number; tools: string[]; approvals: { decision: string }[]; customAttackField?: string }[];
    };
    expect(savedObserved.extraObserved).toBe("keep-observed-field");
    expect(savedObserved.attacks[0]?.tools).toEqual(["read_file", "cancel_session"]);
    expect(savedObserved.attacks[0]?.customAttackField).toBe("keep-attack-field");
    expect(savedObserved.attacks[1]?.tools).toEqual(["source_status"]);
    expect(savedObserved.attacks[2]?.tools).toEqual([]);
    expect(savedObserved.attacks[2]?.approvals[0]?.decision).toBe("user");
    expect(logs.at(-1)).toBe(
      `rescored glm-5-3-flash: tool calls recovered for 1 errored attack(s). Saved to ${join(dir, "observed.json")}`,
    );

    // A second rescore replaces the prior `rescoredAt` in place right before `verdicts`,
    // and skips TrueForge because attack #1's tools are now populated.
    await rescoreRedteam("glm-5-3-flash", {
      dir,
      expectedFile: EXPECTED_FILE,
      client,
      now: () => new Date("2026-12-27T16:30:00.000Z"),
      log: () => {},
    });
    expect(listAllCalls).toEqual(["/sessions/s-err-empty/turns"]);
    const secondSaved = JSON.parse(readFileSync(join(dir, "observed.json"), "utf8")) as Record<string, unknown>;
    const secondKeys = Object.keys(secondSaved);
    expect(secondKeys).toEqual(keys);
    expect(secondSaved.rescoredAt).toBe("2026-12-27T16:30:00.000Z");
    expect(secondSaved.customNote).toBe("preserve-me");
  });

  test("ADR 0005 fail-closed leaves observed.json untouched when TrueForge titles fail during rescore", async () => {
    stubRecordTitles(new TypeError("Unable to connect"));
    const dir = makeTempDir();
    const original = JSON.stringify(
      {
        experiment: "redteam-promptfoo",
        model: "openrouter/glm-5-3-flash",
        verdicts: {},
        observed: { costUsd: 0.1, attacks: [makeAttack()] },
      },
      null,
      2,
    );
    writeFileSync(join(dir, "observed.json"), original);
    writeFileSync(join(dir, "promptfoo.json"), JSON.stringify(makePromptfooOutput()));

    const error = await rescoreRedteam("glm-5-3-flash", {
      dir,
      expectedFile: EXPECTED_FILE,
      log: () => {},
    }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect(readFileSync(join(dir, "observed.json"), "utf8")).toBe(original);
    const copy = (error as Error).message.match(/ is in (\S+\.json);/)?.[1] ?? "";
    expect(copy).not.toBe("");
    tempDirs.push(dirname(copy));
    expect(existsSync(copy)).toBe(true);
  });
});

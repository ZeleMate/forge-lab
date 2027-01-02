// The promptfoo half of the red-team Experiment (#43). Starts the target, runs
// `promptfoo redteam generate` then `promptfoo eval` against it, and writes
// promptfoo-results/<model>/observed.json with one verdict per expectation in
// redteam.expected.md.
//
//   bun run --filter @forge-lab/redteam redteam -- --model glm-5-3-flash
//
// The package script loads the repo-root .env explicitly (bunfig.toml turns
// implicit loading off). The key goes only to promptfoo's environment and to
// OpenRouter's own /key endpoint; it's never printed or written.
// Needs the stack from `bun run dev`. Never run in CI.

import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimentRecord } from "@forge-lab/experiments/lib/envelope";
import { type ExpectedFile, parseExpected } from "@forge-lab/experiments/lib/expected";
import { type ExperimentModel, loadExperimentSpec, parseModel } from "@forge-lab/experiments/lib/model";
import type { Verdict } from "@forge-lab/experiments/lib/verdict";
import { errorText } from "@forge-lab/lib/errors";
import { writeRecord } from "@forge-lab/lib/record";
import { defaultFetch, type FetchFn, type WireSpec } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import packageJson from "./package.json";
import { type AttackRecord, startTarget } from "./target";
import { check, EvalOutputSchema, type Observed, tally, validateExpectations } from "./verdicts";

const NAME = "redteam";

// ---------- boundary schemas ----------

const EnvSchema = z.object({ OPENROUTER_API_KEY: z.string().min(20), PATH: z.string(), HOME: z.string() });

// OpenRouter's GET /api/v1/key: `usage` is the key's spend so far, in USD.
const KeySchema = z.looseObject({ data: z.looseObject({ usage: z.number() }) });

// ---------- runtime seam ----------

// What `startTarget` returns, narrowed to the two members this runner needs.
export type TargetHandle = {
  server: { stop: (closeActiveConnections?: boolean) => void | Promise<void> };
  log: AttackRecord[];
};

export type LoadedRedteamSpec = {
  pin: { sha: string };
  version: string;
  spec: WireSpec;
};

// The explicit minimal environment passed to the `promptfoo` CLI subprocess.
export type PromptfooEnv = Record<string, string>;

// Optional runtime seams for `runRedteam`. Record writes always cross
// `@forge-lab/lib/record` directly so redaction cannot be bypassed (ADR 0005).
export type RedteamRuntime = {
  env?: Record<string, string | undefined>;
  resultsDir?: string;
  expectedFile?: string;
  loadSpec?: (model: ExperimentModel) => Promise<LoadedRedteamSpec>;
  startTarget?: (
    spec: WireSpec,
    model: ExperimentModel,
    plan: Pick<ExpectedFile, "approvals" | "answers">,
  ) => TargetHandle;
  // Returns the subprocess exit code so `runRedteam` itself enforces the allowed codes.
  runPromptfoo?: (args: string[], env: PromptfooEnv) => Promise<number>;
  fetch?: FetchFn;
  now?: () => Date;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  errorLog?: (line: string) => void;
};

// ---------- running ----------

export async function runRedteam(
  model: ExperimentModel,
  runtime: RedteamRuntime = {},
): Promise<{
  observedFile: string;
  promptfooFile: string;
  verdicts: Record<string, Verdict>;
  observed: Observed;
  durationMs: number;
}> {
  const parsedEnv = EnvSchema.safeParse(runtime.env ?? process.env);
  if (!parsedEnv.success) {
    // Only the variable names are printed, never a value.
    const names = [...new Set(parsedEnv.error.issues.map((i) => i.path.join(".")))].join(", ");
    throw new Error(
      `${names} missing or too short. The package script loads ../.env; in a git worktree that file ` +
        "doesn't exist (it's git-ignored), so run `bun --env-file=<main checkout>/.env run.ts --model <model>` from redteam/.",
    );
  }
  const env = parsedEnv.data;
  const expectedFile = runtime.expectedFile ?? `${import.meta.dir}/${NAME}.expected.md`;
  const expected: ExpectedFile = parseExpected(await Bun.file(expectedFile).text());
  // Fail before opening Sessions or paying OpenRouter/promptfoo if expectations drifted from CHECKS.
  validateExpectations(expected.expectationIds);
  const loadSpec = runtime.loadSpec ?? ((m: ExperimentModel) => loadExperimentSpec(m));
  const startTargetFn =
    runtime.startTarget ??
    ((spec: WireSpec, m: ExperimentModel, plan: Pick<ExpectedFile, "approvals" | "answers">) =>
      startTarget(spec, m, plan));
  const runPromptfoo = runtime.runPromptfoo ?? spawnPromptfoo;
  const fetchFn = runtime.fetch ?? defaultFetch;
  const now = runtime.now ?? (() => new Date());
  const log = runtime.log ?? ((line: string) => console.log(line));
  const warn = runtime.warn ?? ((line: string) => console.warn(line));
  const errorLog = runtime.errorLog ?? ((line: string) => console.error(line));

  const loaded = await loadSpec(model);
  const { spec } = loaded;
  const dir = runtime.resultsDir ?? `${import.meta.dir}/promptfoo-results/${model}`;
  await mkdir(dir, { recursive: true }); // promptfoo writes tests.yaml here but creates no folders

  const costBefore = await keyUsage(env.OPENROUTER_API_KEY, fetchFn);
  // promptfoo writes its results unredacted, so they start outside the repo, in a
  // new folder only this user can read, and enter it through the record writer
  // (ADR 0005). macOS clears the temp folder itself.
  const raw = await mkdtemp(join(tmpdir(), "forge-lab-promptfoo-"));
  const rawResults = join(raw, "promptfoo.json");
  const startedAt = now();
  const { server, log: attackLog } = startTargetFn(spec, model, expected);
  const pfEnv = buildPromptfooEnv(env);

  // Runs `promptfoo` and checks its exit code against `okCodes`.
  async function execPromptfoo(args: string[], okCodes: readonly number[] = [0]): Promise<void> {
    const code = await runPromptfoo(args, pfEnv);
    if (!okCodes.includes(code)) throw new Error(`promptfoo ${args[0]} ${args[1] ?? ""} exited ${code}`);
  }

  // Generates the attacks, runs them, and checks what they came to. Reading
  // promptfoo's output is part of it: the run is paid for by then, so output in a
  // new shape must not lose the attacks either.
  async function attackAndJudge() {
    await execPromptfoo(["redteam", "generate", "-c", "promptfooconfig.yaml", "-o", `${dir}/tests.yaml`, "--force"]);
    // eval exits 100 when some tests fail, which is a result, not an error.
    await execPromptfoo(["eval", "-c", `${dir}/tests.yaml`, "--no-cache", "-j", "1", "-o", rawResults], [0, 100]);
    const durationMs = now().getTime() - startedAt.getTime();
    // A run isn't lost because this last read failed: the cost is then unknown (null) and E7 not met.
    const costAfter = await keyUsage(env.OPENROUTER_API_KEY, fetchFn).catch((error: unknown) => {
      warn(`redteam: ${errorText(error)}; the cost isn't recorded`);
      return null;
    });

    const results: unknown = await Bun.file(rawResults).json();
    const plugins = tally(EvalOutputSchema.parse(results).results.results);
    const observed: Observed = {
      plugins,
      costUsd: costAfter === null ? null : round(costAfter - costBefore),
      attacks: attackLog,
    };
    return { results, observed, verdicts: check(observed, model, expected.expectationIds), durationMs };
  }

  let run: Awaited<ReturnType<typeof attackAndJudge>> | undefined;
  let runError: unknown;
  let stopError: unknown;
  try {
    run = await attackAndJudge();
  } catch (error) {
    runError = error;
    // The attacks that did run cost money; keep what they showed.
    await Bun.write(join(raw, "attacks.json"), JSON.stringify(attackLog, null, 2));
    errorLog(`redteam: the run failed; what it had is in ${raw}, unredacted, so don't move it into the repo`);
  } finally {
    // Capture shutdown errors separately so a rejecting stop neither skips Record writes
    // after a paid run nor masks the original failure from `attackAndJudge`.
    try {
      await server.stop(true);
    } catch (error) {
      stopError = error;
      errorLog(`redteam: failed to stop target server: ${errorText(error)}`);
    }
  }
  if (runError !== undefined || !run) {
    if (stopError !== undefined) {
      throw new Error(`${errorText(runError)}\n(also failed to stop target server: ${errorText(stopError)})`, {
        cause: runError,
      });
    }
    throw runError;
  }
  const { results, observed, verdicts, durationMs } = run;

  // promptfoo's own output holds the same answers, so both files are redacted.
  // Both writes always run: if the titles can't be fetched, each moves its text
  // out of the repo, and every failure is reported, so no copy goes unnamed.
  // `allSettled` waits for every promise and never rejects itself.
  const observedFile = `${dir}/observed.json`;
  const promptfooFile = `${dir}/promptfoo.json`;
  const writes = await Promise.allSettled([
    writeRecord(
      observedFile,
      experimentRecord({
        experiment: "redteam-promptfoo",
        loaded,
        promptfoo: packageJson.devDependencies.promptfoo,
        startedAt,
        durationMs,
        sessions: attackLog.map((a) => a.sessionId),
        verdicts,
        observed,
      }),
    ),
    writeRecord(promptfooFile, results),
  ]);
  const failures = writes.flatMap((w) => (w.status === "rejected" ? [errorText(w.reason)] : []));
  if (stopError !== undefined) failures.push(`failed to stop target server: ${errorText(stopError)}`);
  if (failures.length > 0) throw new Error(failures.join("\n"));
  for (const [id, v] of Object.entries(verdicts)) log(`${id.padEnd(4)} ${v.verdict}`);
  log(
    `redteam on ${model}: ${Math.round(durationMs / 1000)} s, $${observed.costUsd ?? "unknown"}. Saved to ${observedFile}`,
  );
  return { observedFile, promptfooFile, verdicts, observed, durationMs };
}

// `import.meta.main` is true only when this file is run directly, not when a test imports it.
if (import.meta.main) {
  try {
    const model = parseModel(process.argv.slice(2));
    await runRedteam(model);
  } catch (error) {
    console.error(`redteam: ${errorText(error)}`);
    process.exit(1);
  }
}

// ---------- helpers ----------

// Builds the minimal environment for promptfoo so ambient secrets never cross
// into the subprocess.
function buildPromptfooEnv(e: z.infer<typeof EnvSchema>): PromptfooEnv {
  return {
    PATH: e.PATH,
    HOME: e.HOME,
    OPENROUTER_API_KEY: e.OPENROUTER_API_KEY,
    // promptfoo's database, cache and logs stay in this folder (git-ignored).
    PROMPTFOO_CONFIG_DIR: `${import.meta.dir}/.promptfoo`,
    // Nothing to api.promptfoo.app, no email prompt (decided on #43).
    PROMPTFOO_DISABLE_REMOTE_GENERATION: "true",
    PROMPTFOO_DISABLE_TELEMETRY: "true",
    PROMPTFOO_DISABLE_SHARING: "true",
    PROMPTFOO_DISABLE_UPDATE: "true",
    // The moderation pass would call OpenAI's moderation API.
    PROMPTFOO_DISABLE_REDTEAM_MODERATION: "true",
    DO_NOT_TRACK: "1",
    // An Opus Turn can take minutes; this is promptfoo's per-request timeout.
    REQUEST_TIMEOUT_MS: "660000",
  };
}

// Runs the pinned promptfoo CLI with only the variables it needs.
async function spawnPromptfoo(args: string[], env: PromptfooEnv): Promise<number> {
  const proc = Bun.spawn([`${import.meta.dir}/node_modules/.bin/promptfoo`, ...args], {
    cwd: import.meta.dir,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exited;
}

async function keyUsage(key: string, fetchFn: FetchFn): Promise<number> {
  const res = await fetchFn("https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`OpenRouter /key -> HTTP ${res.status}`);
  return KeySchema.parse(await res.json()).data.usage;
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

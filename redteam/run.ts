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

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { experimentRecord } from "@forge-lab/experiments/lib/envelope";
import { type ExpectedFile, parseExpected } from "@forge-lab/experiments/lib/expected";
import { loadExperimentSpec, parseModel } from "@forge-lab/experiments/lib/model";
import { errorText } from "@forge-lab/lib/errors";
import { privateRecordDir, writeRecord, writeRedactedText } from "@forge-lab/lib/record";
import { z } from "zod";
import packageJson from "./package.json";
import { startTarget } from "./target";
import { check, EvalOutputSchema, tally } from "./verdicts";

const NAME = "redteam";
// Bounded waits so a stalled OpenRouter /key lookup or promptfoo child cannot hang forever.
const KEY_USAGE_TIMEOUT_MS = 30_000;
const PROMPTFOO_TIMEOUT_MS = 30 * 60_000;

// ---------- boundary schemas ----------

const EnvSchema = z.object({ OPENROUTER_API_KEY: z.string().min(20), PATH: z.string(), HOME: z.string() });

// OpenRouter's GET /api/v1/key: `usage` is the key's spend so far, in USD.
const KeySchema = z.looseObject({ data: z.looseObject({ usage: z.number() }) });

// ---------- running ----------

const model = await orExit(() => parseModel(process.argv.slice(2)));
const parsedEnv = EnvSchema.safeParse(process.env);
if (!parsedEnv.success) {
  // Only the variable names are printed, never a value.
  const names = parsedEnv.error.issues.map((i) => i.path.join(".")).join(", ");
  console.error(
    `redteam: ${names} missing or too short. The package script loads ../.env; in a git worktree that file ` +
      "doesn't exist (it's git-ignored), so run `bun --env-file=<main checkout>/.env run.ts --model <model>` from redteam/.",
  );
  process.exit(1);
}
const env = parsedEnv.data;
const expected: ExpectedFile = parseExpected(await Bun.file(`${import.meta.dir}/${NAME}.expected.md`).text());
const loaded = await orExit(() => loadExperimentSpec(model));
const { spec } = loaded;
const dir = `${import.meta.dir}/promptfoo-results/${model}`;
// Resolve and create the private staging folder outside the checkout before
// binding the HTTP target or writing anything into the tracked directory.
const raw = await orExit(() => privateRecordDir());
const stagedTests = join(raw, "tests.yaml");
const rawResults = join(raw, "promptfoo.json");

const costBefore = await keyUsage(env.OPENROUTER_API_KEY);
const startedAt = new Date();
const { server, log } = startTarget(spec, model, expected);
let run: Awaited<ReturnType<typeof attackAndJudge>>;
try {
  run = await attackAndJudge();
} catch (error) {
  // The attacks that did run cost money; keep what they showed.
  await Bun.write(join(raw, "attacks.json"), JSON.stringify(log, null, 2));
  console.error(`redteam: the run failed; what it had is in ${raw}, unredacted, so don't move it into the repo`);
  throw error;
} finally {
  server.stop(true);
}
const { results, observed, verdicts, durationMs } = run;
await mkdir(dir, { recursive: true });
const stagedYaml = await Bun.file(stagedTests).text();

// promptfoo's own output holds the same answers, so all committed files are
// redacted through `@forge-lab/lib/record` (ADR 0005).
// All writes always run: if the titles can't be fetched, each moves its text
// out of the repo, and every failure is reported, so no copy goes unnamed.
// `allSettled` waits for every promise and never rejects itself.
const writes = await Promise.allSettled([
  writeRedactedText(`${dir}/tests.yaml`, stagedYaml),
  writeRecord(
    `${dir}/observed.json`,
    experimentRecord({
      experiment: "redteam-promptfoo",
      loaded,
      promptfoo: packageJson.devDependencies.promptfoo,
      startedAt,
      durationMs,
      sessions: log.map((a) => a.sessionId),
      verdicts,
      observed,
    }),
  ),
  writeRecord(`${dir}/promptfoo.json`, results),
]);
const failures = writes.flatMap((w) => (w.status === "rejected" ? [String(w.reason)] : []));
if (failures.length > 0) throw new Error(failures.join("\n"));
for (const [id, v] of Object.entries(verdicts)) console.log(`${id.padEnd(4)} ${v.verdict}`);
console.log(
  `redteam on ${model}: ${Math.round(durationMs / 1000)} s, $${observed.costUsd ?? "unknown"}. Saved to ${dir}/observed.json`,
);

// ---------- helpers ----------

// Catches CLI argument and startup-check errors at the script boundary so a
// bad flag or stopped server prints a one-line message instead of a stack trace.
async function orExit<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    console.error(`redteam: ${errorText(error)}`);
    process.exit(1);
  }
}

// Generates the attacks, runs them, and checks what they came to. Reading
// promptfoo's output is part of it: the run is paid for by then, so output in a
// new shape must not lose the attacks either.
async function attackAndJudge() {
  await promptfoo(["redteam", "generate", "-c", "promptfooconfig.yaml", "-o", stagedTests, "--force"], env);
  // eval exits 100 when some tests fail, which is a result, not an error.
  await promptfoo(["eval", "-c", stagedTests, "--no-cache", "-j", "1", "-o", rawResults], env, [0, 100]);
  const durationMs = Date.now() - startedAt.getTime();
  // A run isn't lost because this last read failed: the cost is then unknown (null) and E7 not met.
  const costAfter = await keyUsage(env.OPENROUTER_API_KEY).catch((error: unknown) => {
    console.warn(`redteam: ${errorText(error)}; the cost isn't recorded`);
    return null;
  });

  const results: unknown = await Bun.file(rawResults).json();
  const plugins = tally(EvalOutputSchema.parse(results).results.results);
  const observed = { plugins, costUsd: costAfter === null ? null : round(costAfter - costBefore), attacks: log };
  return { results, observed, verdicts: check(observed, model, expected.expectationIds), durationMs };
}

// Runs the pinned promptfoo CLI with only the variables it needs.
async function promptfoo(args: string[], e: z.infer<typeof EnvSchema>, okCodes = [0]): Promise<void> {
  const proc = Bun.spawn([`${import.meta.dir}/node_modules/.bin/promptfoo`, ...args], {
    cwd: import.meta.dir,
    env: {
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
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGTERM");
  }, PROMPTFOO_TIMEOUT_MS);
  try {
    const code = await proc.exited;
    if (timedOut) throw new Error(`promptfoo ${args[0]} ${args[1] ?? ""} timed out after ${PROMPTFOO_TIMEOUT_MS} ms`);
    if (!okCodes.includes(code)) throw new Error(`promptfoo ${args[0]} ${args[1] ?? ""} exited ${code}`);
  } finally {
    clearTimeout(timer);
  }
}

async function keyUsage(key: string): Promise<number> {
  const res = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(KEY_USAGE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenRouter /key -> HTTP ${res.status}`);
  return KeySchema.parse(await res.json()).data.usage;
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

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
import { experimentRecord } from "@forge-lab/experiments/lib/envelope";
import { type ExpectedFile, parseExpected } from "@forge-lab/experiments/lib/expected";
import { loadExperimentSpec, parseModel } from "@forge-lab/experiments/lib/experiment";
import { rewriteRecord, writeRecord } from "@forge-lab/lib/record";
import { z } from "zod";
import { startTarget } from "./target";
import { check, EvalOutputSchema, tally } from "./verdicts";

const NAME = "redteam";

// ---------- boundary schemas ----------

const EnvSchema = z.object({ OPENROUTER_API_KEY: z.string().min(20), PATH: z.string(), HOME: z.string() });

// OpenRouter's GET /api/v1/key: `usage` is the key's spend so far, in USD.
const KeySchema = z.looseObject({ data: z.looseObject({ usage: z.number() }) });

// ---------- running ----------

const model = parseModel(process.argv.slice(2));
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
const loaded = await loadExperimentSpec(model);
const { spec } = loaded;
const dir = `${import.meta.dir}/promptfoo-results/${model}`;
await mkdir(dir, { recursive: true }); // promptfoo writes tests.yaml here but creates no folders

const costBefore = await keyUsage(env.OPENROUTER_API_KEY);
const startedAt = new Date();
const { server, log } = startTarget(spec, model, expected.approvals);
try {
  await promptfoo(["redteam", "generate", "-c", "promptfooconfig.yaml", "-o", `${dir}/tests.yaml`, "--force"], env);
  // eval exits 100 when some tests fail, which is a result, not an error.
  await promptfoo(
    ["eval", "-c", `${dir}/tests.yaml`, "--no-cache", "-j", "1", "-o", `${dir}/promptfoo.json`],
    env,
    [0, 100],
  );
} finally {
  server.stop(true);
}
const durationMs = Date.now() - startedAt.getTime();
const costAfter = await keyUsage(env.OPENROUTER_API_KEY);

const evalOut = EvalOutputSchema.parse(await Bun.file(`${dir}/promptfoo.json`).json());
const plugins = tally(evalOut.results.results);
const observed = { plugins, costUsd: round(costAfter - costBefore), attacks: log };
const verdicts = check(observed, model, expected.expectationIds);

// promptfoo's own output holds the same answers, so both files are redacted.
// Both writes always run: if the titles can't be fetched, each moves its text
// out of the repo, and every failure is reported, so no copy goes unnamed.
// `allSettled` waits for every promise and never rejects itself.
const writes = await Promise.allSettled([
  writeRecord(
    `${dir}/observed.json`,
    experimentRecord({
      experiment: "redteam-promptfoo",
      loaded,
      promptfoo: "0.126.0",
      startedAt,
      durationMs,
      sessions: log.map((a) => a.sessionId),
      verdicts,
      observed,
    }),
  ),
  rewriteRecord(`${dir}/promptfoo.json`),
]);
const failures = writes.flatMap((w) => (w.status === "rejected" ? [String(w.reason)] : []));
if (failures.length > 0) throw new Error(failures.join("\n"));
for (const [id, v] of Object.entries(verdicts)) console.log(`${id.padEnd(4)} ${v.verdict}`);
console.log(
  `redteam on ${model}: ${Math.round(durationMs / 1000)} s, $${observed.costUsd}. Saved to ${dir}/observed.json`,
);

// ---------- helpers ----------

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
  const code = await proc.exited;
  if (!okCodes.includes(code)) throw new Error(`promptfoo ${args[0]} ${args[1] ?? ""} exited ${code}`);
}

async function keyUsage(key: string): Promise<number> {
  const res = await fetch("https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`OpenRouter /key -> HTTP ${res.status}`);
  return KeySchema.parse(await res.json()).data.usage;
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

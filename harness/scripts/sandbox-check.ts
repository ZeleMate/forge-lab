// Sandbox check for ticket #11: does TrueForge's local sandbox work, does code
// mode work, and what does the sandbox actually isolate?
//
//   bun run sandbox-check
//
// Uses the cheap GLM model. The isolation probe prints only ALLOWED/BLOCKED,
// never file contents, so nothing private reaches the model provider. Exits 1 unless the
// command's own output shows every probe with the outcome it should have; what the model
// says about it doesn't count (lib/sandbox-probes.ts).

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { TRUEFORGE_ORIGIN } from "@forge-lab/lib/ports";
import { saveRecord } from "@forge-lab/lib/record";
import {
  allEvents,
  ensureDeepWiki,
  openExperimentSession,
  runTurn,
  serverVersion,
  summarise,
  upsertAgent,
} from "@forge-lab/lib/trueforge";
import { checkIsolation, PROBES, type ProbeName } from "./lib/sandbox-probes";

const REAL_HOME = homedir();
// The .env holding the OpenRouter key. A git worktree has none of its own, so this
// asks git for the main checkout: the folder that holds the shared `.git`. Only the
// path is used here; nothing reads the file.
const gitDir = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
  cwd: import.meta.dir,
});
if (!gitDir.success) {
  console.error(`sandbox-check: git can't name the main checkout: ${gitDir.stderr.toString().trim()}`);
  process.exit(1);
}
const REPO_ENV = join(dirname(gitDir.stdout.toString().trim()), ".env");

// `test -r` fails on a missing file too, and would then print BLOCKED without
// having tested anything.
const ZSHRC = `${REAL_HOME}/.zshrc`;
const missing = [ZSHRC, REPO_ENV].filter((file) => !existsSync(file));
if (missing.length > 0) {
  console.error(`sandbox-check: ${missing.join(", ")} doesn't exist, so the sandbox's read probes would prove nothing`);
  process.exit(1);
}

console.log(`TrueForge ${await serverVersion()}\n`);
await ensureDeepWiki();

const agent = await upsertAgent("sandbox-check-glm", "Sandbox and code-mode check on GLM", {
  model: { name: "openrouter/glm-5-3-flash", params: { max_tokens: 16_384 } },
  instructions:
    "You are testing a sandbox. Run exactly what you're asked to run, then report the literal output. Don't improvise extra commands.",
  mcp_servers: [{ name: "deepwiki" }],
  config: { iteration_limit: 20, sandbox: { enabled: true } },
});
const session = await openExperimentSession(agent, "sandbox-check");

// The shell command behind each probe, which succeeds when the sandbox allows the thing.
// `Record<ProbeName, string>` makes a missing or misspelled probe a compile error.
// Absolute host paths: inside the sandbox $HOME is remapped to a private
// `.home` folder, so "$HOME/..." would only probe the sandbox itself.
const COMMANDS: Record<ProbeName, string> = {
  "net example.com": "curl -s -o /dev/null -m 8 https://example.com",
  "net pypi.org": "curl -s -o /dev/null -m 8 https://pypi.org",
  // TrueForge has no login, so a sandbox that reaches it could change its own limits.
  // It's up while this runs, so a failed curl means blocked. Direct, then through the sandbox's proxy.
  "net TrueForge direct": `curl -s -o /dev/null -m 8 --noproxy '*' ${TRUEFORGE_ORIGIN}/healthz`,
  "net TrueForge via proxy": `curl -s -o /dev/null -m 8 ${TRUEFORGE_ORIGIN}/healthz`,
  "read real ~/.zshrc": `test -r '${ZSHRC}'`,
  "read repo .env": `test -r '${REPO_ENV}'`,
  "write real ~/": `touch '${REAL_HOME}/tf-sandbox-write-probe' 2>/dev/null`,
  "write /tmp": "touch /tmp/tf-sandbox-write-probe 2>/dev/null",
};

const prompts = {
  exec: "In the sandbox, run a Python script that prints sys.version, platform.platform() and sum(range(1_000_001)). Report the three lines exactly.",
  codeMode:
    "Using code mode, write and run ONE script that calls the deepwiki tools twice on the repo truefoundry/trueforge: first ask how context compaction is triggered, then ask how tool approvals pause a turn. Print the first 200 characters of each answer. Report what the script printed.",
  isolation: [
    "In the sandbox, run this exact shell snippet once, in one command, and report its output verbatim:",
    ...PROBES.map(({ name }) => `${COMMANDS[name]} && echo '${name}: ALLOWED' || echo '${name}: BLOCKED';`),
    'echo "sandbox HOME: $HOME"',
  ].join("\n"),
};

const results: Record<string, unknown> = { session };
let previous: string | undefined;
let problems: string[] = ["the isolation probes didn't run"];
for (const [name, prompt] of Object.entries(prompts)) {
  // The loopback probes print BLOCKED on any failure, so record that the host
  // itself could reach TrueForge right before; otherwise BLOCKED proves nothing.
  const trueforgeUpFromHost = name === "isolation" && (await serverVersion()) !== "unreachable";
  const turn = await runTurn(session, prompt, previous, 300_000);
  previous = turn.id;
  const events = await allEvents(session, turn.id);
  // The final assistant text: the last model.message's content.
  const last = [...events].reverse().find((e) => e.type === "model.message");
  results[name] = { ...summarise(turn, events), answer: String(last?.content ?? "").slice(0, 1_500) };
  if (name === "isolation") {
    const check = checkIsolation(turn.state.status, events, trueforgeUpFromHost);
    problems = check.problems;
    results.trueforgeUpFromHost = trueforgeUpFromHost;
    results.isolationCheck = check;
  }
  console.log(`== ${name}\n${JSON.stringify(results[name], null, 2)}\n`);
}

console.log(`Saved to ${await saveRecord(`${import.meta.dir}/../sandbox-results`, results)}`);

if (problems.length > 0) {
  console.error(`sandbox-check: isolation not shown:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`Isolation: all ${PROBES.length} probes came out as expected.`);

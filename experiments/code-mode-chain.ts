// Experiment 9, code-mode-chain (#12, #116): four messages, each in its own
// Session on Cartographer as registered (sandbox and Subagents on), that test
// whether its code-mode and delegation rules beat the harness's, and whether
// tool calls made from a sandbox script are offloaded. It reads the local
// sandbox's folder on disk, read-only. The expectations, written before the
// first run, are in code-mode-chain.expected.md.
//
//   bun run --filter @forge-lab/experiments code-mode-chain -- --model glm-5-3-flash

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runExperiment } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";
import { readThreads } from "./lib/threads";
import type { TurnRun } from "./lib/turn-run";
import { verdict } from "./lib/verdict";

const FILES = [
  "packages/trueforge-core/src/core/runtime/AgentThread.ts",
  "packages/trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts",
  "packages/trueforge-core/src/agent-session/TurnHandle.ts",
];
const INPUTS = FILES.map((path) => ({ path, start_line: 1, end_line: 400, max_chars: 18_000 }))
  .map((i) => JSON.stringify(i))
  .join(", ");

const PIPE = "Which file defines the constant SUB_AGENT_IDENTITY? Find it, then show me the lines of its definition.";
const CHAIN =
  "How many tool calls and Subagent threads did the newest Turn of each of the 3 most recent Experiment Sessions tagged `turn-anatomy` make? Answer with a 3-row table.";
const LARGE = `In ONE message, call read_file three times in parallel, with exactly these inputs: ${INPUTS}. Then tell me what line 200 of each file says.`;
const SCRIPT = `In one sandbox script, call read_file through code mode three times with exactly these inputs: ${INPUTS}. Print only len(json.dumps(result)) for each. Don't call read_file directly.`;

const BLOCKED = /^Content too big \(\d+ characters; /;
const WHOLE = 17_000; // a whole 18,000-character read; a blocked one is a preview under 2,000
const SandboxCreatedSchema = z.looseObject({ type: z.literal("sandbox.created"), sandbox_id: z.string() });
const ExecResultSchema = z.looseObject({
  response: z.looseObject({ result: z.string() }),
});

// Reads what a sandbox `exec` call returned: TrueForge sends its result as JSON
// text (`{"success":true,"response":{"exitCode":0,"result":"..."}}`), or raw
// text for a blocked preview or error message.
export function execOutput(content: string): string {
  try {
    const parsed = ExecResultSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data.response.result : content;
  } catch {
    return content; // not JSON at all
  }
}

// The three numbers an output prints when it is exactly three non-empty lines,
// each ending in a whole number ("17998", or "AgentThread.ts: 17998");
// undefined for any other output.
export function threeLengths(output: string): number[] | undefined {
  const lines = output.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length !== 3) return undefined;
  // `(?:^|\D)(\d+)$` after `trimEnd()` anchors the start of the digits so the regex runs in linear time.
  const numbers = lines.map((l) => /(?:^|\D)(\d+)$/.exec(l.trimEnd())?.[1]);
  // A type guard: after it, TypeScript knows every entry is a string.
  if (!numbers.every((n): n is string => n !== undefined)) return undefined;
  return numbers.map(Number);
}

type Observed = {
  pipe: TurnRun[];
  chain: TurnRun[];
  large: TurnRun[];
  script: TurnRun[];
  // The read_file dumps in the script Session's sandbox after its Turn; undefined if it has no sandbox.
  scriptDumps: string[] | undefined;
};

// `import.meta.main` is true only when this file is run directly, not imported by its test.
if (import.meta.main) {
  await runExperiment<Observed>({
    name: "code-mode-chain",
    dir: import.meta.dir,
    async drive(ctx) {
      const run = async (message: string) => ctx.turn(await ctx.openSession(ctx.spec), message);
      const pipe = await run(PIPE);
      const chain = await run(CHAIN);
      const large = await run(LARGE);
      const script = await run(SCRIPT);
      return { pipe, chain, large, script, scriptDumps: dumps(script) };
    },
    checks: {
      E1: (o) => {
        const tools = readRuns(o.pipe).tools;
        const ok =
          !tools.includes("exec") && tools.some((t) => ["search_text", "find_declaration", "read_file"].includes(t));
        return verdict(ok, { tools, answer: readRuns(o.pipe).answer.slice(0, 1_000) });
      },
      E2: (o) => {
        const commands = execCommands(o.chain);
        const ok = commands.some((c) => c.includes("session_stats") && /mcp_client|mcp-client|call_tool/.test(c));
        return verdict(ok, { tools: readRuns(o.chain).tools, commands });
      },
      E3: (o) => {
        if (readRuns(o.chain).tools.length === 0) return { verdict: "n/a", observed: "the Turn called no tool" };
        const subs = readThreads(o.chain).subs.length;
        return verdict(subs === 0, { subagents: subs, tools: readRuns(o.chain).tools });
      },
      E4: (o) => {
        const r = readRuns(o.large);
        const inOne = r.messages.some((m) => m.calls.filter((c) => c.tool === "read_file").length === 3);
        const blocked = responsesOf(o.large, "read_file").filter((t) => BLOCKED.test(t)).length;
        const subs = readThreads(o.large).subs.length;
        return verdict(inOne && blocked === 1 && subs === 0, { inOne, blocked, subagents: subs, tools: r.tools });
      },
      E5: (o) => {
        const commands = execCommands(o.large);
        return verdict(
          commands.some((c) => c.includes("tool-results/")),
          { commands, tools: readRuns(o.large).tools },
        );
      },
      E6: (o) => {
        const r = readRuns(o.script);
        const outputs = responsesOf(o.script, "exec").map(execOutput);
        // Only an output that is the script's three lines counts, so a discovery
        // exec that echoes `max_chars: 18000` can't stand in for the lengths.
        const printed = outputs.map(threeLengths).find((l) => l !== undefined);
        const ok = !r.tools.includes("read_file") && printed !== undefined && printed.every((n) => n >= WHOLE);
        return verdict(ok, {
          tools: r.tools,
          lengths: printed ?? null,
          outputs: outputs.map((t) => t.slice(0, 1_500)),
        });
      },
      E7: (o) => {
        if (!execCommands(o.script).some((c) => c.includes("read_file")))
          return { verdict: "n/a", observed: "no script called read_file" };
        const blockedExec = responsesOf(o.script, "exec").some((t) => BLOCKED.test(t));
        const ok = o.scriptDumps !== undefined && o.scriptDumps.length === 0 && !blockedExec;
        return verdict(ok, { dumps: o.scriptDumps ?? "no sandbox", blockedExec });
      },
    },
  });
}

// The `command` of every exec call, in order.
function execCommands(runs: TurnRun[]): string[] {
  return wireCalls(runs)
    .filter((c) => c.tool === "exec")
    .map((c) => {
      const args = z.looseObject({ command: z.string() }).safeParse(c.args);
      return args.success ? args.data.command : JSON.stringify(c.args);
    });
}

// The text of every persisted tool response to calls of `tool`.
function responsesOf(runs: TurnRun[], tool: string): string[] {
  const ids = new Set(
    wireCalls(runs)
      .filter((c) => c.tool === tool)
      .map((c) => c.id),
  );
  return readRuns(runs)
    .responses.filter((r) => ids.has(r.toolCallId))
    .map((r) => contentText(r.content));
}

// The read_file dumps under the folder `sandbox.created` gives for the local sandbox (as in offload-vs-truncate).
function dumps(runs: TurnRun[]): string[] | undefined {
  const created = readRuns(runs)
    .persisted.map((e) => SandboxCreatedSchema.safeParse(e).data)
    .find((e) => e !== undefined);
  if (!created) return undefined;
  const dir = join(created.sandbox_id.replace(/^v1:local:/, ""), "tool-results");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("read_file_")) : [];
}

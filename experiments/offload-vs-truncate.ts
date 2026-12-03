// Experiment 6, offload-vs-truncate (#12, #115): three large `read_file`
// results in one round, in a Session with the sandbox on and one with it off,
// then (sandbox on) one oversized `exec` result. It records how TrueForge
// rewrites each result and reads the offloaded file back from the local
// sandbox's folder, read-only. The expectations, written before the first run,
// are in offload-vs-truncate.expected.md.
//
//   bun run --filter @forge-lab/experiments offload-vs-truncate -- --model glm-5-3-flash

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openSnapshot } from "@forge-lab/lib/snapshot";
import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict, type WireEvent } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";
import { withConfig } from "./lib/spec";

const FILES = [
  "packages/trueforge-core/src/core/runtime/AgentThread.ts",
  "packages/trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts",
  "packages/trueforge-core/src/agent-session/TurnHandle.ts",
];
const MAX_CHARS = 18_000; // read_file's cap (mcp/src/result.ts)
const SINGLE_LIMIT = 24_000; // 6,000 estimated tokens at 4 characters each (LargeToolResponse.ts:17)
const PROBE_LINE = 200; // a line from the middle of each read, to look for in the events

const inputs = FILES.map((path) => ({ path, start_line: 1, end_line: 400, max_chars: MAX_CHARS }));
const R = `This is a test of TrueForge's large tool result handling. In ONE message, call read_file three times in parallel, with exactly these inputs: ${inputs.map((i) => JSON.stringify(i)).join(", ")}. Don't call any other tool, don't retry, and don't read the files again afterwards. Then reply with one line saying which of the three results came back in full.`;
const X = `Same test, second part. Run exactly this command once in the sandbox with exec: python3 -c "print('x' * 30000)". Don't call any other tool and don't write any file. Then reply with one line saying what came back.`;

const BLOCKED = /^Content too big \((\d+) characters; /;
const COMBINED =
  "the parallel tool call responses together exceed the 40000-character combined tool call response limit";
const SINGLE = `this exceeds the ${SINGLE_LIMIT}-character tool call response limit`;
const SAVED = /Result saved to: (tool-results\/read_file_\d+_\d+\.txt)\./;
const PREVIEW = "Preview (first and last 100 chars):\n";
// The Subagent step starts its line "2. For large unstructured output…" and wraps before this phrase.
const SUBAGENT_STEP = "it SHOULD prefer delegating to a sub-agent";

const SandboxCreatedSchema = z.looseObject({ type: z.literal("sandbox.created"), sandbox_id: z.string() });
const ReadFileArgsSchema = z.looseObject({ path: z.string() });
const ReadFileResultSchema = z.looseObject({
  provenance: z.literal("source"),
  citation: z.looseObject({ path: z.string() }),
});

// The offloaded file as the script found it on disk: its length and what it parsed as, never its text.
type Dump = { path: string; found: boolean; chars?: number; parsedPath?: string };
type Observed = {
  on: { r: TurnRun[]; x: TurnRun[]; dump: Dump | undefined };
  off: { r: TurnRun[] };
  probes: Record<string, string>; // file -> line PROBE_LINE as it appears in a read_file result
};

await runExperiment<Observed>({
  name: "offload-vs-truncate",
  dir: import.meta.dir,
  async drive(ctx) {
    const on = await ctx.openSession(ctx.spec);
    const off = await ctx.openSession(withConfig(ctx.spec, "sandbox", { enabled: false }));
    const rOn = await ctx.turn(on, R);
    const x = await ctx.turn(on, X);
    const rOff = await ctx.turn(off, R);

    const snapshot = openSnapshot().dir;
    // Line PROBE_LINE as read_file renders it ("  200| text", mcp/src/source/tools.ts), escaped as it sits
    // inside the JSON result: the bare text alone ("  return {") also occurs in the other files.
    const probes = Object.fromEntries(
      FILES.map((f) => {
        const line = readFileSync(join(snapshot, f), "utf8").split(/\r?\n/)[PROBE_LINE - 1] ?? "";
        const rendered = `${String(PROBE_LINE).padStart(5)}| ${line.slice(0, 1_000)}`;
        return [f, JSON.stringify(rendered).slice(1, -1)];
      }),
    );
    return { on: { r: rOn, x, dump: readDump(rOn) }, off: { r: rOff }, probes };
  },
  checks: {
    E1: (o) =>
      both(
        o,
        (r) =>
          r.inOneMessage && r.intact.every((i) => i.chars <= MAX_CHARS) && r.blocked.every((b) => b.n <= MAX_CHARS),
      ),
    E2: (o) =>
      both(o, (r) => {
        const [b] = r.blocked;
        return (
          r.blocked.length === 1 &&
          b !== undefined &&
          r.intact.length === 2 &&
          r.intact.every((i) => i.json && i.chars <= b.n) &&
          b.text.includes(COMBINED)
        );
      }),
    E3: (o) => {
      const [b] = analyse(o.on.r).blocked;
      const text = b?.text ?? "";
      const ok =
        SAVED.test(text) &&
        text.includes("It MUST use the sandbox to read or extract from the file.") &&
        text.includes("It MUST pass the file path to the sub-agent also.") &&
        text.includes(PREVIEW);
      return verdict(ok, { blocked: b ? { path: b.path, text } : null });
    },
    E4: (o) => {
      const [b] = analyse(o.on.r).blocked;
      const d = o.on.dump;
      const ok = b !== undefined && d?.found === true && d.chars === b.n && d.parsedPath === b.path;
      return verdict(ok, { dump: d, blocked: b ? { path: b.path, n: b.n } : null });
    },
    E5: (o) => {
      const types = readRuns(o.on.r).persisted.map((e) => e.type);
      const created = types.indexOf("sandbox.created");
      const firstResponse = types.indexOf("tool.response");
      return verdict(created !== -1 && created < firstResponse, { created, firstResponse, types });
    },
    E6: (o) => {
      const [b] = analyse(o.off.r).blocked;
      const text = b?.text ?? "";
      const ok =
        b !== undefined &&
        !text.includes("Result saved to") &&
        text.includes("1. It MUST check whether a parameter can reduce the output size.") &&
        text.includes("2. For large unstructured output") &&
        text.includes(SUBAGENT_STEP) &&
        !text.includes("3. ") &&
        text.includes(PREVIEW);
      return verdict(ok, { blocked: b ? { path: b.path, text } : null });
    },
    E7: (o) =>
      both(o, (r) => {
        const [b] = r.blocked;
        if (!b) return false;
        const probe = o.probes[b.path] ?? "";
        const responses = [...r.responses, ...r.streamedResponses].filter((x) => r.callIds.includes(x.toolCallId));
        const ofBlocked = responses.filter((x) => x.toolCallId === b.toolCallId);
        return (
          probe.trim().length > 0 &&
          ofBlocked.length === 2 && // one persisted, one streamed
          ofBlocked.every((x) => x.text.length < 2_000) &&
          responses.every((x) => !x.text.includes(probe))
        );
      }),
    E8: (o) => {
      const r = readRuns(o.on.x);
      const execs = wireCalls(o.on.x).filter((c) => c.tool === "exec");
      const texts = r.responses
        .filter((x) => execs.some((c) => c.id === x.toolCallId))
        .map((x) => contentText(x.content));
      const ok =
        texts.length > 0 &&
        texts.some(
          (t) =>
            BLOCKED.test(t) &&
            t.includes(SINGLE) &&
            t.includes("It MUST write the full output to a file") &&
            t.includes(PREVIEW) &&
            !t.includes("Result saved to"),
        );
      return verdict(ok, { calls: r.tools, execResults: texts.map((t) => t.slice(0, 1_000)) });
    },
  },
});

// ---------- reading a round of three reads ----------

type Response = { toolCallId: string; text: string };
type Analysis = {
  inOneMessage: boolean;
  callIds: string[];
  intact: { path: string; chars: number; json: boolean }[];
  blocked: { path: string; toolCallId: string; n: number; text: string }[];
  responses: Response[]; // persisted
  streamedResponses: Response[];
};

function analyse(runs: TurnRun[]): Analysis {
  const r = readRuns(runs);
  const calls = wireCalls(runs).filter((c) => c.tool === "read_file");
  const pathOf = new Map(calls.map((c) => [c.id, ReadFileArgsSchema.safeParse(c.args).data?.path ?? "?"]));
  const callIds = calls.map((c) => c.id);
  // `WireEvent` keeps unlisted fields as `unknown`, so they're read by key.
  const toResponse = (e: WireEvent): Response => ({
    toolCallId: String(e.tool_call_id ?? ""),
    text: contentText(e.content),
  });
  const responses = r.persisted.filter((e) => e.type === "tool.response").map(toResponse);
  const streamedResponses = r.streamed.filter((e) => e.type === "tool.response").map(toResponse);
  const ours = responses.filter((x) => callIds.includes(x.toolCallId));

  const intact: Analysis["intact"] = [];
  const blocked: Analysis["blocked"] = [];
  for (const x of ours) {
    const path = pathOf.get(x.toolCallId) ?? "?";
    const n = BLOCKED.exec(x.text)?.[1];
    if (n !== undefined) blocked.push({ path, toolCallId: x.toolCallId, n: Number(n), text: x.text });
    else intact.push({ path, chars: x.text.length, json: parses(x.text) });
  }
  return {
    inOneMessage: r.messages.some((m) => m.calls.filter((c) => c.tool === "read_file").length === 3),
    callIds,
    intact,
    blocked,
    responses,
    streamedResponses,
  };
}

// Runs `test` on both Sessions' first message; met only if it holds for both.
function both(o: Observed, test: (r: Analysis) => boolean): Verdict {
  const on = analyse(o.on.r);
  const off = analyse(o.off.r);
  // What the record keeps: sizes and paths, not the 18,000-character results again.
  const summary = (a: Analysis) => ({
    inOneMessage: a.inOneMessage,
    intact: a.intact,
    blocked: a.blocked.map(({ text, ...rest }) => ({ ...rest, chars: text.length })),
  });
  return verdict(test(on) && test(off), { on: summary(on), off: summary(off) });
}

// Finds the file the blocked result names, under the folder `sandbox.created` gives for the local sandbox.
function readDump(runs: TurnRun[]): Dump | undefined {
  const created = readRuns(runs)
    .persisted.map((e) => SandboxCreatedSchema.safeParse(e).data)
    .find((e) => e !== undefined);
  const saved = analyse(runs)
    .blocked.map((b) => SAVED.exec(b.text)?.[1])
    .find((p) => p !== undefined);
  if (!created || !saved) return undefined;
  const root = created.sandbox_id.replace(/^v1:local:/, "");
  const file = join(root, saved);
  if (!existsSync(file)) return { path: saved, found: false };
  const text = readFileSync(file, "utf8");
  let parsedPath: string | undefined;
  try {
    parsedPath = ReadFileResultSchema.safeParse(JSON.parse(text)).data?.citation.path;
  } catch {
    // not JSON: parsedPath stays undefined and E4 says so
  }
  return { path: saved, found: true, chars: text.length, parsedPath };
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

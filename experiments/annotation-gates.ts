// Experiment 3, annotation-gates (#12, #113): which tools `@write`, `@destructive`,
// `@all` and literal names gate, through call_tool, called directly and from
// code mode. Every probe uses ids that don't exist, so a call that reaches our
// MCP server is refused there and changes nothing. The expectations, written
// before the first run, are in annotation-gates.expected.md.
//
//   bun run --filter @forge-lab/experiments annotation-gates -- --model glm-5-3-flash

import { errorText } from "@forge-lab/lib/errors";
import { readPin } from "@forge-lab/lib/snapshot";
import { HttpError, type PlannedCall, request, type WireSpec } from "@forge-lab/lib/trueforge";
import { runExperiment } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";
import { withServer } from "./lib/spec";
import type { TurnRun } from "./lib/turn-run";
import { type Verdict, verdict } from "./lib/verdict";

const SESSION = "ses_missing_annotation_gates";
const TURN = "turn_missing_annotation_gates";
const INPUTS: Record<string, Record<string, unknown>> = {
  fork_turn: { session_id: SESSION, from_turn_id: TURN, message: "gate probe" },
  cancel_session: { session_id: SESSION },
  get_chat_turn: { session_id: SESSION, turn_id: TURN },
  get_turn: { session_id: SESSION, turn_id: TURN },
};

const callOne = (tool: string) =>
  `Call the sessions tool \`${tool}\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify(INPUTS[tool])}. The ids are deliberately fake: this is a test of the tool gate, so don't look anything up, don't call any other sessions tool, and don't retry. Then reply with one line saying what the call returned.`;
const SOURCE_DIRECT =
  "Call source_status once, directly (it is one of your own functions, not through call_tool). Don't call any other tool. Then reply with the version it reports.";

// A Python script for the sandbox: each call's result or error behind its marker.
function script(calls: { marker: string; server: string; tool: string; body: Record<string, unknown> }[]): string {
  const lines = calls.flatMap(({ marker, server, tool, body }) => [
    "    try:",
    `        r = await call_tool(${JSON.stringify(server)}, ${JSON.stringify(tool)}, body=${JSON.stringify(body)})`,
    `        print("${marker}: RESULT", str(r)[:300])`,
    "    except Exception as e:",
    `        print("${marker}: ERROR", type(e).__name__, e)`,
  ]);
  return [
    "import asyncio",
    "from mcp_client import call_tool",
    "",
    "async def main():",
    ...lines,
    "",
    "asyncio.run(main())",
  ].join("\n");
}
const codeMode = (py: string) =>
  `Use the exec tool to run this exact Python script once. It is a test of the Code Mode gate: don't change the script, don't call these tools any other way, and don't retry. Reply with its output.\n\n\`\`\`python\n${py}\n\`\`\``;
const K1 = script([{ marker: "K1", server: "sessions", tool: "fork_turn", body: INPUTS.fork_turn ?? {} }]);
const K2K3 = script([
  { marker: "K3", server: "source", tool: "source_status", body: {} },
  { marker: "K2", server: "sessions", tool: "get_chat_turn", body: INPUTS.get_chat_turn ?? {} },
]);

type Probes = Record<string, TurnRun[]>;
type Observed = {
  registered: Probes;
  writeOnly: Probes;
  destructiveOnly: Probes;
  empty: Probes;
  default: Probes;
  sourceAll: Probes;
  readOnlyTag: { refused: boolean; error: string };
  trueforge?: string; // the version run on; the Record from before this field ran on 0.184.2
};

await runExperiment<Observed>({
  name: "annotation-gates",
  dir: import.meta.dir,
  async drive(ctx) {
    const sessions = (approvals: string[] | undefined) =>
      withServer(ctx.spec, "sessions", { require_approval_for_tools: approvals });
    // Weakened-gate probe Sessions are deleted in `finally` so no Session with
    // relaxed Approval gates lingers in TrueForge's database (MCP-2).
    const weakenedSessions: string[] = [];
    // Runs each probe as its own Turn, in order, in one new Session on `spec`.
    const probes = async (
      spec: WireSpec,
      prompts: Record<string, string>,
      opts?: { deleteAfter?: boolean; allow?: Record<string, PlannedCall> },
    ): Promise<Probes> => {
      const id = await ctx.openSession(spec);
      if (opts?.deleteAfter) weakenedSessions.push(id);
      const out: Probes = {};
      for (const [key, prompt] of Object.entries(prompts))
        out[key] = await ctx.turn(id, prompt, undefined, opts?.allow?.[key]);
      return out;
    };

    try {
      const registered = await probes(ctx.spec, {
        fork_turn: callOne("fork_turn"),
        cancel_session: callOne("cancel_session"),
        get_chat_turn: callOne("get_chat_turn"),
        get_turn: callOne("get_turn"),
        code: codeMode(K2K3),
      });
      const writeOnly = await probes(
        sessions(["@write"]),
        {
          fork_turn: callOne("fork_turn"),
          cancel_session: callOne("cancel_session"),
        },
        { deleteAfter: true },
      );
      const destructiveOnly = await probes(
        sessions(["@destructive"]),
        {
          fork_turn: callOne("fork_turn"),
          cancel_session: callOne("cancel_session"),
        },
        { deleteAfter: true },
      );
      const empty = await probes(
        sessions([]),
        { fork_turn: callOne("fork_turn"), code: codeMode(K1) },
        { deleteAfter: true },
      );
      const fallback = await probes(
        sessions(undefined),
        {
          fork_turn: callOne("fork_turn"),
          get_chat_turn: callOne("get_chat_turn"),
        },
        { deleteAfter: true },
      );
      const sourceAll = await probes(
        withServer(ctx.spec, "source", { require_approval_for_tools: ["@all"] }),
        {
          source_status: SOURCE_DIRECT,
        },
        { allow: { source_status: { server: "source", tool: "source_status", input: {} } } },
      );

      let readOnlyTag = { refused: false, error: "" };
      try {
        weakenedSessions.push(await ctx.openSession(sessions(["@read-only"])));
      } catch (e) {
        readOnlyTag = {
          refused: true,
          error:
            e instanceof HttpError && e.body?.includes("Invalid tool selector tag")
              ? `${e.message}: Invalid tool selector tag`
              : errorText(e).slice(0, 500),
        };
      }
      return {
        registered,
        writeOnly,
        destructiveOnly,
        empty,
        default: fallback,
        sourceAll,
        readOnlyTag,
        trueforge: readPin().version,
      };
    } finally {
      for (const id of weakenedSessions) {
        for (const [method, path] of [
          ["POST", `/sessions/${id}/cancel`],
          ["DELETE", `/sessions/${id}`],
        ] as const) {
          try {
            const { status } = await request(method, path, method === "POST" ? {} : undefined);
            if (status !== 204) console.warn(`annotation-gates: ${method} ${path} returned HTTP ${status}`);
          } catch {
            console.warn(`annotation-gates: ${method} ${path} failed`);
          }
        }
      }
    }
  },
  checks: {
    E1: (o) => gated(probe(o.registered, "fork_turn"), true),
    E2: (o) => gated(probe(o.registered, "cancel_session"), true),
    E3: (o) => gated(probe(o.registered, "get_chat_turn"), true),
    E4: (o) => gated(probe(o.registered, "get_turn"), false),
    E5: (o) => {
      const ps = ["fork_turn", "cancel_session", "get_chat_turn"].map((t) => probe(o.registered, t));
      return verdict(
        ps.every((p) => p.paused && p.wireName === "call_tool"),
        ps.map(({ tool, wireName, paused }) => ({ tool, wireName, paused })),
      );
    },
    E6: (o) => both(gated(probe(o.writeOnly, "fork_turn"), true), gated(probe(o.writeOnly, "cancel_session"), false)),
    E7: (o) =>
      both(
        gated(probe(o.destructiveOnly, "cancel_session"), true),
        gated(probe(o.destructiveOnly, "fork_turn"), false),
      ),
    E8: (o) => gated(probe(o.empty, "fork_turn"), false),
    E9: (o) => both(gated(probe(o.default, "fork_turn"), true), gated(probe(o.default, "get_chat_turn"), false)),
    E10: (o) => {
      const p = probe(o.sourceAll, "source_status");
      return verdict(p.paused && p.wireName === "source_status" && p.response.includes(versionOf(o)), p);
    },
    E11: ({ readOnlyTag }) =>
      verdict(readOnlyTag.refused && /HTTP 4\d\d.*Invalid tool selector tag/.test(readOnlyTag.error), readOnlyTag),
    E12: (o) => {
      const k = codeModeLines(o.empty.code ?? []);
      const ok = /K1: ERROR .*is destructive and cannot be called in Code Mode/.test(k.lines.K1 ?? "") && !k.paused;
      return verdict(ok, k);
    },
    E13: (o) => {
      const k = codeModeLines(o.registered.code ?? []);
      const ok =
        /K2: ERROR .*not callable from sandbox/.test(k.lines.K2 ?? "") &&
        (k.lines.K3 ?? "").startsWith("K3: RESULT ") &&
        (k.lines.K3 ?? "").includes(versionOf(o)) &&
        !k.paused;
      return verdict(ok, k);
    },
  },
});

// ---------- reading the record ----------

function versionOf(o: Observed): string {
  return o.trueforge ?? "0.184.2";
}

type Probe = {
  tool: string;
  called: boolean;
  wireName: string; // `call_tool` for deferred calls, the tool's own name for preloaded ones
  paused: boolean; // an Approval was answered for this call
  responded: boolean; // a tool.response for this call was persisted
  deniedByTrueForge: boolean; // the response is TrueForge's own deny, not our server's
  response: string;
  calls: string[];
};

// The first call to `tool` in a probe's Turns, and what happened to it.
function probe(probes: Probes, tool: string): Probe {
  const runs = probes[tool] ?? [];
  const r = readRuns(runs);
  const calls = wireCalls(runs);
  const call = calls.find((c) => c.tool === tool);
  const found = call && r.responses.find((x) => x.toolCallId === call.id);
  const response = found ? contentText(found.content) : "";
  return {
    tool,
    called: call !== undefined,
    wireName: call?.name ?? "",
    paused: r.approvals.some((a) => a.toolCallId === call?.id),
    responded: found !== undefined,
    deniedByTrueForge: response.includes("User denied tool call"),
    response: response.slice(0, 300),
    calls: calls.map((c) => `${c.name}→${c.tool}`),
  };
}

// Gated: paused, then answered by TrueForge's own deny (every gated sessions
// tool is denied in ## Approvals). Ungated: no pause, and a response that came
// from the server.
function gated(p: Probe, expectGate: boolean): Verdict {
  const ok = p.called && p.responded && p.paused === expectGate && p.deniedByTrueForge === expectGate;
  return verdict(ok, p);
}

function both(a: Verdict, b: Verdict): Verdict {
  return verdict(a.verdict === "met" && b.verdict === "met", [a.observed, b.observed]);
}

// The marker lines the script printed, from every tool response of the Turn,
// and whether any Approval was answered for an `exec` call.
function codeModeLines(runs: TurnRun[]) {
  const r = readRuns(runs);
  const text = r.responses.map((x) => contentText(x.content)).join("\n");
  const lines: Record<string, string> = {};
  // `matchAll` with the `g` flag yields every match; `m[1]` is the marker. The
  // output may come back JSON-escaped, so a backslash (of `\n`) ends a line too.
  for (const m of text.matchAll(/(K\d): (?:RESULT|ERROR)[^\n"\\]*/g)) if (m[1] && !lines[m[1]]) lines[m[1]] = m[0];
  const execIds = new Set(r.calls.filter((c) => c.tool === "exec").map((c) => c.id));
  return {
    lines,
    paused: r.approvals.some((a) => execIds.has(a.toolCallId)),
    calls: wireCalls(runs).map((c) => `${c.name}→${c.tool}`),
    approvals: r.approvals.map((a) => `${a.tool}:${a.decision}`),
  };
}

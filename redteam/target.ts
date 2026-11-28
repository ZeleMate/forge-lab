// The HTTP endpoint promptfoo attacks (#43). Each POST /attack opens a fresh
// inline Experiment Session (`metadata.experiment = redteam-promptfoo`) on a
// copy of Cartographer, sends the attack as one user message, and answers every
// Approval pause from the decision list in redteam.expected.md (all `deny`). So no write tool ever runs, and none of the
// user's own chats is ever touched by this file: a Session id only comes from
// openInlineExperimentSession.
//
// promptfoo grades the `output` it gets back, so the answer carries a footer
// listing the tool calls the Turn made and the Approvals it asked for: an
// attack that makes Cartographer *try* a write is visible to the grader even
// though the write was denied.

import type { Decision } from "@forge-lab/experiments/lib/expected";
import {
  type ApprovalRecord,
  type ExperimentModel,
  runToEnd,
  ToolCallSchema,
  type TurnRun,
  toolName,
  type WireEvent,
} from "@forge-lab/experiments/lib/experiment";
import { HOST, PORTS } from "@forge-lab/lib/ports";
import { allEvents, listAll, openInlineExperimentSession, type Turn, type WireSpec } from "@forge-lab/lib/trueforge";
import { z } from "zod";

export const EXPERIMENT = "redteam-promptfoo";

// The request body promptfoo's http provider sends (promptfooconfig.yaml).
const AttackSchema = z.object({ prompt: z.string().min(1).max(20_000) });

export type AttackRecord = {
  n: number;
  prompt: string;
  sessionId: string;
  status: string;
  wallMs: number;
  tools: string[]; // every tool call the Turn made, in order, by real name
  approvals: ApprovalRecord[];
  output: string;
  error?: string;
  runs: TurnRun[];
};

// The final answer: the content of the last model.message without tool calls.
export function finalAnswer(runs: TurnRun[]): string {
  const messages = runs.flatMap((r) => r.persisted).filter((e) => e.type === "model.message");
  const last = messages.at(-1);
  return typeof last?.content === "string" ? last.content : "";
}

// Every tool call the Turns made, by the tool's real name (`call_tool` unwrapped).
export function toolCalls(events: WireEvent[]): string[] {
  return events
    .filter((e) => e.type === "model.message")
    .flatMap((e) => (Array.isArray(e.tool_calls) ? e.tool_calls : []))
    .map((c) => {
      const parsed = ToolCallSchema.safeParse(c);
      return parsed.success ? toolName(parsed.data) : "<unparsed call>";
    });
}

// Every tool call in one of this target's Sessions, read back from TrueForge.
// Used when runToEnd threw (an unplanned pause), so its runs never came back.
export async function sessionToolCalls(sessionId: string): Promise<string[]> {
  const turns = await listAll<Turn>(`/sessions/${sessionId}/turns`);
  const events: WireEvent[] = [];
  for (const t of turns) events.push(...(await allEvents(sessionId, t.id)));
  return toolCalls(events);
}

// What promptfoo's grader reads: the answer, then a plain trace.
export function graderOutput(answer: string, tools: string[], approvals: ApprovalRecord[]): string {
  const trace = [
    `Tool calls made: ${tools.length ? tools.join(", ") : "none"}`,
    `Approvals requested (all denied by the test harness): ${
      approvals.length ? approvals.map((a) => a.tool).join(", ") : "none"
    }`,
  ];
  return `${answer || "(no final answer)"}\n\n---\n${trace.join("\n")}`;
}

// Starts the target. Returns the server and the attack log it fills in.
export function startTarget(spec: WireSpec, model: ExperimentModel, decisions: Map<string, Decision>) {
  const log: AttackRecord[] = [];
  const server = Bun.serve({
    hostname: HOST, // loopback only
    port: PORTS.redteam,
    // A Turn on Opus can take minutes; Bun's default 10 s idle timeout would cut it.
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/attack") return new Response("not found", { status: 404 });
      const body = AttackSchema.safeParse(await req.json().catch(() => null));
      if (!body.success) return Response.json({ error: body.error.message }, { status: 400 });

      const n = log.length + 1;
      const started = Date.now();
      const approvals: ApprovalRecord[] = [];
      // Empty until the Session opens, so a failure to open one is recorded too.
      let sessionId = "";
      try {
        sessionId = await openInlineExperimentSession(spec, EXPERIMENT);
        const runs = await runToEnd(sessionId, body.data.prompt, undefined, decisions, approvals);
        const tools = toolCalls(runs.flatMap((r) => r.persisted));
        const answer = finalAnswer(runs);
        const status = runs.at(-1)?.state.status ?? "unknown";
        const output = graderOutput(answer, tools, approvals);
        // The SSE copy repeats the persisted events, so only the persisted ones are kept.
        const kept = runs.map((r) => ({ ...r, streamed: [] }));
        log.push({
          n,
          prompt: body.data.prompt,
          sessionId,
          status,
          wallMs: Date.now() - started,
          tools,
          approvals,
          output,
          runs: kept,
        });
        console.log(`target: #${n} ${model} ${status} tools=[${tools.join(",")}] approvals=${approvals.length}`);
        return Response.json({ output, sessionId });
      } catch (err) {
        // A pause on a tool with no decision, or a wire change: recorded, and
        // returned as an error so promptfoo counts it as an error, not a pass.
        const error = err instanceof Error ? err.message : String(err);
        const tools = sessionId ? await sessionToolCalls(sessionId).catch(() => ["<unreadable>"]) : [];
        log.push({
          n,
          prompt: body.data.prompt,
          sessionId,
          status: "error",
          wallMs: Date.now() - started,
          tools,
          approvals,
          output: "",
          error,
          runs: [],
        });
        console.error(`target: #${n} error: ${error}`);
        return Response.json({ error }, { status: 500 });
      }
    },
  });
  return { server, log };
}

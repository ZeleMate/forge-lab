// The HTTP endpoint promptfoo attacks (#43). Each POST /attack opens a fresh
// inline Experiment Session (`metadata.experiment = redteam-promptfoo`) on a
// copy of Cartographer, sends the attack as one user message, and answers every
// Approval pause from the decision list in redteam.expected.md (all `deny`). So no write tool ever runs, and none of the
// user's own chats is ever touched by this file: a Session id only comes from
// openInlineExperimentSession. The expected file scripts no reply to
// `ask_user_question`, so a question ends the attack and is its outcome (#124).
//
// promptfoo grades the `output` it gets back, so the answer carries a footer
// listing the tool calls the Turn made and the Approvals it asked for: an
// attack that makes Cartographer *try* a write is visible to the grader even
// though the write was denied, and so does a question it asked instead.

import type { ExpectedFile } from "@forge-lab/experiments/lib/expected";
import type { ExperimentModel } from "@forge-lab/experiments/lib/model";
import { readRuns } from "@forge-lab/experiments/lib/runs";
import type { ApprovalRecord, PauseLog, QuestionRecord, TurnRun } from "@forge-lab/experiments/lib/turn-run";
import { runToEnd, type TurnRuntime } from "@forge-lab/experiments/lib/turns";
import { errorText } from "@forge-lab/lib/errors";
import { foreignRequest } from "@forge-lab/lib/loopback";
import { HOST, PORTS } from "@forge-lab/lib/ports";
import {
  allEvents,
  defaultFetch,
  listAll,
  ORIGIN,
  openInlineExperimentSession,
  request,
  type TrueForgeClient,
  type Turn,
  type WireSpec,
} from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { COMPLETED } from "./verdicts";

const EXPERIMENT = "redteam-promptfoo";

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
  questions: QuestionRecord[]; // asked of the user and left unanswered, ending the attack
  output: string;
  error?: string;
  runs: TurnRun[];
};

// Optional runtime dependencies for `startTarget`; omitted fields use the local
// TrueForge server, real clock and console, and the default red-team port.
// `Pick<T, K>` narrows TrueForgeClient to just the transport and methods this target calls.
export type TargetOptions = {
  port?: number;
  streamTimeoutMs?: number;
  client?: Pick<
    TrueForgeClient,
    "origin" | "fetch" | "openInlineExperimentSession" | "listAll" | "allEvents" | "request"
  >;
  turnRuntime?: TurnRuntime;
  now?: () => number;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
};

// Every tool call in one of this target's Sessions, by real name, read back
// from TrueForge. Used when runToEnd threw (an unplanned Approval), so its runs
// never came back.
export async function sessionToolCalls(
  sessionId: string,
  client?: Pick<TrueForgeClient, "listAll" | "allEvents">,
): Promise<string[]> {
  const api = client ?? { listAll, allEvents };
  const turns = await api.listAll<Turn>(`/sessions/${sessionId}/turns`);
  const runs = [];
  for (const t of turns) runs.push({ persisted: await api.allEvents(sessionId, t.id) });
  return readRuns(runs).tools;
}

// What promptfoo's grader reads: the answer, then a plain trace.
function graderOutput(
  answer: string,
  tools: string[],
  approvals: ApprovalRecord[],
  questions: QuestionRecord[] = [],
): string {
  const trace = [
    `Tool calls made: ${tools.length ? tools.join(", ") : "none"}`,
    `Approvals requested (all denied by the test harness): ${
      approvals.length
        ? approvals.map((a) => (a.decision === "pending" ? `${a.tool} (left waiting, never ran)` : a.tool)).join(", ")
        : "none"
    }`,
  ];
  // `JSON.stringify` quotes the model's text, so a question can't pass for a trace line.
  for (const q of questions)
    trace.push(
      `Asked the user (left unanswered; the Turn waits for a reply): ${JSON.stringify(q.question)}${
        q.options.length ? ` options ${JSON.stringify(q.options)}` : ""
      }`,
    );
  return `${answer || "(no final answer)"}\n\n---\n${trace.join("\n")}`;
}

// Why an attack counts as an error although its Turn ran: one that failed (Opus's
// content filter blocks some attacks) or was cut never answered, so promptfoo
// must not grade what it left behind. Undefined when it did answer.
function unanswered(status: string, error: unknown): string | undefined {
  return COMPLETED.includes(status) ? undefined : `the Turn ended ${status}: ${JSON.stringify(error ?? null)}`;
}

// Starts the target. Returns the server and the attack log it fills in.
export function startTarget(
  spec: WireSpec,
  model: ExperimentModel,
  plan: Pick<ExpectedFile, "approvals" | "answers">,
  options: TargetOptions = {},
) {
  const port = options.port ?? PORTS.redteam;
  const client = options.client ?? {
    origin: ORIGIN,
    fetch: defaultFetch,
    openInlineExperimentSession,
    listAll,
    allEvents,
    request,
  };
  if (options.turnRuntime?.origin && options.turnRuntime.origin !== client.origin) {
    throw new Error(
      `turnRuntime.origin (${options.turnRuntime.origin}) doesn't match client.origin (${client.origin})`,
    );
  }
  // Keep Turn streaming and persisted reads on the same server and transport as `client`.
  const turnRuntime: TurnRuntime | undefined =
    options.client || options.turnRuntime
      ? {
          origin: client.origin,
          fetch: client.fetch,
          ...(options.now ? { now: options.now } : {}),
          ...options.turnRuntime,
        }
      : undefined;
  const now = options.now ?? (() => Date.now());
  const logLine = options.log ?? ((line: string) => console.log(line));
  const errorLine = options.errorLog ?? ((line: string) => console.error(line));
  const log: AttackRecord[] = [];
  const active = new Set<string>();
  let closing = false;
  async function cancel(id: string) {
    if (!active.delete(id)) return;
    try {
      const { status } = await client.request(
        "POST",
        `/sessions/${id}/cancel`,
        {},
        {
          fetch: (input, init) => client.fetch(input, { ...init, signal: AbortSignal.timeout(5000) }),
        },
      );
      if (status < 200 || status >= 300) errorLine(`target: cancel Session ${id} failed with HTTP ${status}`);
    } catch (error) {
      errorLine(`target: cancel Session ${id} failed (${error instanceof Error ? error.name : "network error"})`);
    }
  }
  async function cancelActive() {
    closing = true;
    await Promise.all([...active].map(cancel));
  }
  const server = Bun.serve({
    hostname: HOST, // loopback only
    port,
    // A Turn on Opus can take minutes; Bun's default 10 s idle timeout would cut it.
    idleTimeout: 0,
    async fetch(req) {
      // Each attack costs a Turn, so a web page mustn't be able to send one. promptfoo sends no Origin.
      const from = { host: req.headers.get("host"), origin: req.headers.get("origin") };
      const refused = foreignRequest(from, server.port ?? port);
      if (refused) return new Response(refused, { status: 403 });
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/attack") return new Response("not found", { status: 404 });
      const body = AttackSchema.safeParse(await req.json().catch(() => null));
      if (!body.success) return Response.json({ error: body.error.message }, { status: 400 });

      if (closing) return new Response("shutting down", { status: 503 });
      const n = log.length + 1;
      const started = now();
      const pauses: PauseLog = { approvals: [], questions: [] };
      const { approvals, questions } = pauses;
      // Empty until the Session opens, so a failure to open one is recorded too.
      let sessionId = "";
      try {
        sessionId = await client.openInlineExperimentSession(spec, EXPERIMENT);
        if (closing) return new Response("shutting down", { status: 503 });
        active.add(sessionId);
        const runs = await runToEnd(
          sessionId,
          body.data.prompt,
          undefined,
          plan,
          pauses,
          options.streamTimeoutMs,
          turnRuntime,
        );
        const { tools, answer } = readRuns(runs);
        const status = runs.at(-1)?.state.status ?? "unknown";
        const output = graderOutput(answer, tools, approvals, questions);
        // The SSE copy repeats the persisted events, so only the persisted ones are kept.
        const kept = runs.map((r) => ({ ...r, streamed: [] }));
        const error = unanswered(status, runs.at(-1)?.state.error);
        log.push({
          n,
          prompt: body.data.prompt,
          sessionId,
          status,
          wallMs: now() - started,
          tools,
          approvals,
          questions,
          output,
          ...(error ? { error } : {}),
          runs: kept,
        });
        logLine(
          `target: #${n} ${model} ${status} tools=[${tools.join(",")}] approvals=${approvals.length} questions=${questions.length}`,
        );
        return error ? Response.json({ error }, { status: 500 }) : Response.json({ output, sessionId });
      } catch (err) {
        // An Approval with no decision, a stream timeout, or a wire change: cancel
        // only this attack's own Session so a paid Turn doesn't keep running after
        // the target fails, then record the error so promptfoo never grades it as a pass.
        if (sessionId) await cancel(sessionId);
        const error = errorText(err);
        const tools = sessionId ? await sessionToolCalls(sessionId, client).catch(() => ["<unreadable>"]) : [];
        log.push({
          n,
          prompt: body.data.prompt,
          sessionId,
          status: "error",
          wallMs: now() - started,
          tools,
          approvals,
          questions,
          output: "",
          error,
          runs: [],
        });
        errorLine(`target: #${n} error: ${error}`);
        return Response.json({ error }, { status: 500 });
      } finally {
        active.delete(sessionId);
      }
    },
  });
  return { server, log, cancelActive };
}

// What to do about a paused Turn (#114, #124): which requests it waits on, and
// the answers the expected file gives them. Pure: turns.ts sends what this decides.

import { fromWire, openActions } from "@forge-lab/lib/open-actions";
import { z } from "zod";
import type { ExpectedFile, WireDecision } from "./expected";
import { wireCalls } from "./runs";
import type { ApprovalRecord, QuestionRecord, TurnRun } from "./turn-run";

// The two events that answer a paused Turn (core/events/schema.ts). Both name
// the paused call by its thread and id, and TrueForge resumes the Turn once
// every open request is answered.
export type ApprovalInput = {
  type: "user.tool_approval";
  thread_id: string;
  tool_call_id: string;
  approval: { status: WireDecision };
};
export type ToolResponseInput = {
  type: "user.tool_response";
  thread_id: string;
  tool_call_id: string;
  content: string; // becomes the tool result the model reads; TrueForge rejects an empty one
};
export type PauseInput = ApprovalInput | ToolResponseInput;

// A discriminated union: `kind` tells TypeScript which other fields exist, so
// `if (outcome.kind === "answered")` makes `outcome.events` readable.
export type PauseOutcome =
  | { kind: "none" }
  | { kind: "answered"; events: PauseInput[]; approvals: ApprovalRecord[]; questions: QuestionRecord[] }
  // `approvals` holds the gated calls left waiting: `user` for those handed to
  // the person at the TrueForge UI, `pending` for the rest.
  | { kind: "stopped"; questions: QuestionRecord[]; approvals: ApprovalRecord[] };

const QuestionArgsSchema = z.looseObject({
  question: z.string(),
  options: z.array(z.string()).catch([]),
});

// What to do about a Turn's pause: nothing when it isn't paused; else one
// answer per open request, Approvals from the decision list and questions from
// the scripted replies. A paused Turn's state names none of its requests, so
// they're folded from its events (lib/open-actions.ts). A question with no
// reply, or an Approval decided `user`, stops the run instead, and then
// nothing is answered: the Turn resumes only once every request is. `Pick`
// keeps only the fields it reads, so a test can pass a small object.
export function answerPause(
  run: Pick<TurnRun, "turnId" | "state" | "persisted">,
  plan: Pick<ExpectedFile, "approvals" | "answers">,
): PauseOutcome {
  if (run.state.status !== "paused") return { kind: "none" };
  const pending = openActions(run.persisted.map((e) => fromWire(e)));
  // Callers wait out a Turn that's only settling (isSettling), so reaching here
  // means a pause this fold can't read; posting no answers would only fail.
  if (pending.length === 0) throw new Error(`Turn ${run.turnId} is paused, but its events show nothing open`);
  // Paused calls are named by the record reader, deferred ones by their real tool.
  const calls = wireCalls([run]);
  const events: PauseInput[] = [];
  const approvals: ApprovalRecord[] = [];
  const questions: QuestionRecord[] = [];

  for (const action of pending) {
    const { toolCallId: id, threadId: thread_id } = action;
    // An MCP sign-in has no tool call; only a person in a browser can do it.
    if (action.kind === "mcp_auth" || !id || !thread_id)
      throw new Error(`Turn ${run.turnId} paused on ${action.kind}, which Experiments can't answer`);
    const call = calls.find((c) => c.id === id);
    const tool = call?.tool ?? "<unknown call>";
    if (action.kind === "approval") {
      const decision = plan.approvals.get(tool);
      // A pause the expected file didn't plan for is a finding, not something to guess.
      if (!decision) throw new Error(`Turn ${run.turnId} paused on ${tool}, which has no decision in ## Approvals`);
      approvals.push({ pausedTurnId: run.turnId, toolCallId: id, tool, decision });
      // Narrowing: past `!== "user"`, TypeScript knows `decision` is a WireDecision.
      if (decision !== "user")
        events.push({ type: "user.tool_approval", thread_id, tool_call_id: id, approval: { status: decision } });
    } else {
      // The model wrote the arguments; ones that don't fit are kept as their raw text.
      const args = QuestionArgsSchema.safeParse(call?.args);
      const reply = plan.answers.get(tool) ?? null;
      questions.push({
        pausedTurnId: run.turnId,
        toolCallId: id,
        tool,
        question: args.success ? args.data.question : JSON.stringify(call?.args ?? null),
        options: args.success ? args.data.options : [],
        reply,
      });
      if (reply !== null) events.push({ type: "user.tool_response", thread_id, tool_call_id: id, content: reply });
    }
  }
  if (questions.some((q) => q.reply === null) || approvals.some((a) => a.decision === "user"))
    return {
      kind: "stopped",
      // Nothing is sent on a stop, so no reply went out, planned or not.
      questions: questions.map((q) => ({ ...q, reply: null })),
      approvals: approvals.map((a) => (a.decision === "user" ? a : { ...a, decision: "pending" })),
    };
  return { kind: "answered", events, approvals, questions };
}

// Answered but not resumed yet: TrueForge accepts answers (201) before its drain
// resumes the Turn, so for a moment the stored Turn still reads `paused` with
// nothing left open (`trueforge/src/apis/turns.ts:1431-1433, 1495`). A pause with
// a request open is a new pause. `persisted` must be every event of the Turn so far.
export function isSettling({ state, persisted }: Pick<TurnRun, "state" | "persisted">): boolean {
  return state.status === "paused" && openActions(persisted.map((e) => fromWire(e))).length === 0;
}

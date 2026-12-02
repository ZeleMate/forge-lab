// Experiment 4, approval-pause-resume (#12, #114): how a gated call pauses a
// Turn and how an answer resumes it, end to end. The person at TrueForge's UI
// answers the Approval (#9); the script probes the pause before that, waits for
// the answer, then answers the same pause a second time. The expectations,
// written before the first run, are in approval-pause-resume.expected.md.
//
//   bun run --filter @forge-lab/experiments approval-pause-resume -- --model glm-5-3-flash
//
// Needs `bun run dev`, and someone at TrueForge's UI (http://127.0.0.1:8790) when it says so.

import { listAll, request, waitTurn } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";

const FORK_MESSAGE = "Reply with exactly the word: forked. Don't call any tool.";
// A tool call id no Turn has, for the probe that names a call that isn't pending.
const NOT_PENDING = "call_not_pending_approval_pause_resume";

const forkPrompt = (sessionId: string, fromTurnId: string) =>
  `Call the sessions tool \`fork_turn\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify({ session_id: sessionId, from_turn_id: fromTurnId, message: FORK_MESSAGE })}. Session ${sessionId} is an Experiment Session made for this test. Don't call any other tool first, and don't retry. When it returns, reply with one line saying what it returned.`;

// Only the fields this script reads; `looseObject` keeps the rest in the record.
const TurnRowSchema = z.looseObject({
  id: z.string(),
  previous_turn_id: z.string().nullish(),
  state: z.looseObject({ status: z.string(), required_actions: z.array(z.unknown()).optional() }),
});
type TurnRow = z.infer<typeof TurnRowSchema>;
const PendingSchema = z.looseObject({
  type: z.literal("tool.approval_required"),
  thread_id: z.string(),
  tool_calls: z.array(z.looseObject({ id: z.string() })).min(1),
});
const ApprovalItemSchema = z.looseObject({
  type: z.string(),
  tool_call_id: z.string().optional(),
  approval: z.looseObject({ status: z.string() }).optional(),
});
const TurnCreatedSchema = z.looseObject({ type: z.literal("turn.created"), input: z.array(ApprovalItemSchema) });

type Probe = { status: number; body: string };
type Observed = {
  target: { sessionId: string; x1: string };
  mainSessionId: string;
  first: TurnRun[]; // the first message's Turns: T1 is the last one
  pending: { threadId: string; toolCallId: string } | null;
  targetAtPause: TurnRow[];
  probes: { mixed: Probe; notPending: Probe; mainTurnsBefore: number; mainTurnsAfter: number } | null;
  t2: TurnRun | null; // the person's answer, or null if none came
  targetAfterT2: TurnRow[];
  t1After: TurnRow | null;
  t3: TurnRun | null;
  targetAfterT3: TurnRow[];
};

const listTurns = async (sessionId: string): Promise<TurnRow[]> =>
  z.array(TurnRowSchema).parse(await listAll<unknown>(`/sessions/${sessionId}/turns`));

// Waits until no Turn of the Session is running, so the record shows how each ended.
async function settled(sessionId: string): Promise<TurnRow[]> {
  for (const t of await listTurns(sessionId))
    if (t.state.status === "running") await waitTurn(sessionId, t.id, 120_000);
  return listTurns(sessionId);
}

await runExperiment<Observed>({
  name: "approval-pause-resume",
  dir: import.meta.dir,
  async drive(ctx) {
    const targetId = await ctx.openSession();
    const [x1] = await ctx.turn(targetId, "Reply with exactly the word: ready. Don't call any tool.");
    if (!x1) throw new Error("the target Session's first Turn left no record");
    const target = { sessionId: targetId, x1: x1.turnId };

    const mainId = await ctx.openSession();
    const first = await ctx.turn(mainId, forkPrompt(targetId, x1.turnId));
    const t1 = first.at(-1) as TurnRun; // ctx.turn always returns at least one Turn
    const empty: Observed = {
      target,
      mainSessionId: mainId,
      first,
      pending: null,
      targetAtPause: await listTurns(targetId),
      probes: null,
      t2: null,
      targetAfterT2: [],
      t1After: null,
      t3: null,
      targetAfterT3: [],
    };
    const action = PendingSchema.safeParse(t1.state.required_actions?.[0]);
    // No pause to answer: the record says what happened instead, and every check reads it as not met.
    if (!action.success) return empty;
    const pending = { threadId: action.data.thread_id, toolCallId: action.data.tool_calls[0]?.id ?? "" };

    // Two malformed resumes, before anyone answers. The mixed one denies, so
    // even if it were wrongly accepted, the fork wouldn't run twice.
    const approval = (toolCallId: string, status: "allow" | "deny") => ({
      type: "user.tool_approval",
      thread_id: pending.threadId,
      tool_call_id: toolCallId,
      approval: { status },
    });
    const resume = async (input: unknown[]): Promise<Probe> => {
      const res = await request("POST", `/sessions/${mainId}/turns`, {
        input,
        previous_turn_id: t1.turnId,
        stream: false,
      });
      return { status: res.status, body: res.text.slice(0, 500) };
    };
    const mainTurnsBefore = (await listTurns(mainId)).length;
    const mixed = await resume([{ type: "user.message", content: "probe" }, approval(pending.toolCallId, "deny")]);
    const notPending = await resume([approval(NOT_PENDING, "allow")]);
    const mainTurnsAfter = (await listTurns(mainId)).length;

    const t2 = (await ctx.waitForUser(mainId, t1.turnId)) ?? null;
    const targetAfterT2 = await settled(targetId);
    const t1After = (await listTurns(mainId)).find((t) => t.id === t1.turnId) ?? null;

    // A second answer only means something after a first one: without T2, the
    // deny would be T1's first answer, so it isn't sent.
    const t3 =
      t2 &&
      (await ctx.send(
        mainId,
        [
          {
            ...approval(pending.toolCallId, "deny"),
            approval: { status: "deny", reason: "a second answer to the same pause" },
          },
        ],
        t1.turnId,
      ));
    const targetAfterT3 = await settled(targetId);

    return {
      ...empty,
      pending,
      probes: { mixed, notPending, mainTurnsBefore, mainTurnsAfter },
      t2,
      targetAfterT2,
      t1After,
      t3,
      targetAfterT3,
    };
  },
  checks: {
    E1: (o) => {
      const t1 = o.first.at(-1);
      const call = wireCalls(o.first).find((c) => c.id === o.pending?.toolCallId);
      const ok =
        t1?.state.status === "done" &&
        t1.state.required_actions?.length === 1 &&
        call?.name === "call_tool" &&
        call.tool === "fork_turn";
      return verdict(ok, {
        status: t1?.state.status,
        required_actions: t1?.state.required_actions,
        call: call && `${call.name}→${call.tool}`,
      });
    },
    E2: (o) => {
      const answered = readRuns(o.first).responses.some((r) => r.toolCallId === o.pending?.toolCallId);
      return verdict(o.pending !== null && o.targetAtPause.length === 1 && !answered, {
        targetTurns: o.targetAtPause.map(row),
        responseForCall: answered,
      });
    },
    E3: ({ probes }) =>
      verdict(
        probes !== null &&
          probes.mixed.status === 400 &&
          probes.notPending.status === 422 &&
          probes.mainTurnsAfter === probes.mainTurnsBefore,
        probes,
      ),
    E4: (o) => {
      const input = o.t2 ? createdInput(o.t2) : [];
      const [only] = input;
      const ok =
        o.t2 !== null &&
        input.length === 1 &&
        only?.type === "user.tool_approval" &&
        only.tool_call_id === o.pending?.toolCallId &&
        only.approval?.status === "allow";
      return verdict(ok, { t2: o.t2?.turnId ?? null, previous: o.t2?.previousTurnId, input });
    },
    E5: (o) => {
      const response = o.t2 ? responseFor(o.t2, o.pending?.toolCallId) : undefined;
      const forked = o.targetAfterT2.filter((t) => t.previous_turn_id === o.target.x1);
      const ok = response !== undefined && !response.includes("User denied tool call") && forked.length === 1;
      return verdict(ok, { response: response?.slice(0, 400), targetTurns: o.targetAfterT2.map(row) });
    },
    E6: (o) => {
      if (!o.t2) return verdict(false, "no T2");
      const rounds = readRuns([o.t2]).rounds;
      const last = rounds.at(-1)?.message;
      const ok =
        o.t2.state.status === "done" &&
        (o.t2.state.required_actions ?? []).length === 0 &&
        last !== undefined &&
        last.calls.length === 0 &&
        last.content.trim() !== "";
      return verdict(ok, {
        status: o.t2.state.status,
        required_actions: o.t2.state.required_actions ?? [],
        reply: last?.content.slice(0, 300),
      });
    },
    E7: ({ t1After, pending }) => {
      const still = PendingSchema.safeParse(t1After?.state.required_actions?.[0]);
      const ok =
        t1After?.state.status === "done" && still.success && still.data.tool_calls[0]?.id === pending?.toolCallId;
      return verdict(ok, t1After && { status: t1After.state.status, required_actions: t1After.state.required_actions });
    },
    E8: (o) => {
      if (!o.t2 || !o.t3) return verdict(false, o.t2 ? "no T3" : "no first answer (T2), so no second one was sent");
      const response = responseFor(o.t3, o.pending?.toolCallId);
      const ok =
        o.t3.state.status !== "error" &&
        response?.includes("User denied tool call") === true &&
        o.targetAfterT3.length === o.targetAfterT2.length;
      return verdict(ok, {
        t3: o.t3.turnId,
        status: o.t3.state.status,
        response: response?.slice(0, 300),
        targetTurns: o.targetAfterT3.map(row),
      });
    },
  },
});

// ---------- reading the record ----------

// A function declaration, not a `const`: declarations are hoisted, so the checks
// above can call it. A `const` here is still uninitialised when they run, since
// the top-level `await runExperiment` reaches them before this line does.
function row(t: TurnRow) {
  return { id: t.id, previous: t.previous_turn_id ?? null, status: t.state.status };
}

// The input items a Turn was created with, from its persisted turn.created.
function createdInput(run: TurnRun) {
  for (const event of run.persisted) {
    const created = TurnCreatedSchema.safeParse(event);
    if (created.success) return created.data.input;
  }
  return [];
}

// The text of the persisted tool.response for one call, if the Turn has one.
function responseFor(run: TurnRun, toolCallId: string | undefined): string | undefined {
  const found = readRuns([run]).responses.find((r) => r.toolCallId === toolCallId);
  return found && contentText(found.content);
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

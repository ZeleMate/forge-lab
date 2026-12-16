// Experiment 4, approval-pause-resume (#12, #114): how a gated call pauses a
// Turn and how an answer resumes it, end to end. The person at TrueForge's UI
// answers the Approval (#9); the script probes the pause before that, waits for
// the answer, then tries to answer the same pause a second time. Rewritten for
// TrueForge 0.185+, where the answer resumes the paused Turn itself. The
// expectations, written before the run, are in approval-pause-resume.expected.md.
//
//   bun run --filter @forge-lab/experiments approval-pause-resume -- --model glm-5-3-flash
//
// Needs `bun run dev`, and someone at TrueForge's UI (http://127.0.0.1:8790) when it says so.

import { fromWire, openActions } from "@forge-lab/lib/open-actions";
import { listAll, request, waitTurn } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict, type WireEvent, wholeTurn } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";

const FORK_MESSAGE = "Reply with exactly the word: forked. Don't call any tool.";
// A tool call id no Turn has, for the probe that names a call that isn't pending.
const NOT_PENDING = "call_not_pending_approval_pause_resume";

// E7's story of one paused and resumed Turn, by event, with the two updates
// told apart. Declared above the top-level `await runExperiment`: a `const`
// can't be read before its line runs (unlike a `function`, which is hoisted).
const STORY = [
  "tool.approval_required",
  "turn.update:paused",
  "user.tool_approval",
  "turn.update:running",
  "tool.response",
  "turn.done",
];

const forkPrompt = (sessionId: string, fromTurnId: string) =>
  `Call the sessions tool \`fork_turn\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify({ session_id: sessionId, from_turn_id: fromTurnId, message: FORK_MESSAGE })}. Session ${sessionId} is an Experiment Session made for this test. Don't call any other tool first, and don't retry. When it returns, reply with one line saying what it returned.`;

// Only the fields this script reads; `looseObject` keeps the rest in the record.
const TurnRowSchema = z.looseObject({
  id: z.string(),
  previous_turn_id: z.string().nullish(),
  state: z.looseObject({ status: z.string(), required_actions: z.array(z.unknown()).optional() }),
});
type TurnRow = z.infer<typeof TurnRowSchema>;
const AnswerSchema = z.looseObject({
  type: z.literal("user.tool_approval"),
  tool_call_id: z.string(),
  approval: z.looseObject({ status: z.string() }),
});
const UpdateSchema = z.looseObject({ type: z.literal("turn.update"), state: z.looseObject({ status: z.string() }) });

type Probe = { status: number; body: string };
type Observed = {
  target: { sessionId: string; x1: string };
  mainSessionId: string;
  first: TurnRun[]; // T1 up to its pause (one segment, unless something else paused it first)
  pending: { threadId: string; toolCallId: string } | null;
  targetAtPause: TurnRow[];
  probes: {
    asNewTurn: Probe;
    notPending: Probe;
    mainTurnsBefore: number;
    mainTurnsAfter: number;
    statusAfter: string;
  } | null;
  t2: TurnRun | null; // T1 from the person's answer to its end, or null if no answer came
  targetAfterT2: TurnRow[];
  mainAfterT2: TurnRow[];
  second: Probe | null; // the second answer, posted after T1 ended
  targetAfterSecond: TurnRow[];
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
    const t1 = wholeTurn(first);
    const empty: Observed = {
      target,
      mainSessionId: mainId,
      first,
      pending: null,
      targetAtPause: await listTurns(targetId),
      probes: null,
      t2: null,
      targetAfterT2: [],
      mainAfterT2: [],
      second: null,
      targetAfterSecond: [],
    };
    // What T1 waits on is in its events: its state says only `paused`.
    const [open] = t1.state.status === "paused" ? openActions(t1.persisted.map((e) => fromWire(e))) : [];
    // No pause to answer: the record says what happened instead, and every check reads it as not met.
    if (!open?.toolCallId || !open.threadId) return empty;
    const pending = { threadId: open.threadId, toolCallId: open.toolCallId };

    const approval = (toolCallId: string, status: "allow" | "deny") => ({
      type: "user.tool_approval",
      thread_id: pending.threadId,
      tool_call_id: toolCallId,
      approval: { status },
    });
    const probe = async (path: string, body: unknown): Promise<Probe> => {
      const res = await request("POST", `/sessions/${mainId}${path}`, body);
      return { status: res.status, body: res.text.slice(0, 500) };
    };
    // Two malformed answers, before anyone answers. Both deny, so even if one
    // were wrongly accepted, the fork wouldn't run.
    const mainTurnsBefore = (await listTurns(mainId)).length;
    const asNewTurn = await probe("/turns", {
      input: [approval(pending.toolCallId, "deny")],
      previous_turn_id: t1.turnId,
      stream: false,
    });
    const notPending = await probe(`/turns/${t1.turnId}/events`, { events: [approval(NOT_PENDING, "deny")] });
    const mainAfterProbes = await listTurns(mainId);
    const statusAfter = mainAfterProbes.find((t) => t.id === t1.turnId)?.state.status ?? "missing";

    const t2 = (await ctx.waitForUser(mainId, first)) ?? null;
    const targetAfterT2 = await settled(targetId);
    const mainAfterT2 = await listTurns(mainId);

    // A second answer only means something after a first one, and once T1 has
    // ended: without T2, the deny would be T1's first answer, so it isn't sent.
    const ended = t2 !== null && t2.state.status !== "paused" && t2.state.status !== "running";
    const second = ended
      ? await probe(`/turns/${t1.turnId}/events`, {
          events: [
            { ...approval(pending.toolCallId, "deny"), approval: { status: "deny", reason: "a second answer" } },
          ],
        })
      : null;
    const targetAfterSecond = await settled(targetId);

    return {
      ...empty,
      pending,
      probes: { asNewTurn, notPending, mainTurnsBefore, mainTurnsAfter: mainAfterProbes.length, statusAfter },
      t2,
      targetAfterT2,
      mainAfterT2,
      second,
      targetAfterSecond,
    };
  },
  checks: {
    E1: (o) => {
      const t1 = o.first.at(-1);
      const events = o.first.flatMap((r) => r.persisted);
      const call = wireCalls(o.first).find((c) => c.id === o.pending?.toolCallId);
      const required = events.filter((e) => e.type === "tool.approval_required");
      const requiredAt = events.findIndex((e) => e.type === "tool.approval_required");
      const pausedAt = events.findIndex((e) => updateTo(e) === "paused");
      const ok =
        t1?.state.status === "paused" &&
        required.length === 1 &&
        requiredAt !== -1 &&
        pausedAt > requiredAt &&
        call?.name === "call_tool" &&
        call.tool === "fork_turn";
      return verdict(ok, {
        status: t1?.state.status,
        state: t1?.state,
        required: required.length,
        order: events.map((e) => e.type),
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
          probes.asNewTurn.status === 400 &&
          probes.notPending.status === 400 &&
          probes.mainTurnsAfter === probes.mainTurnsBefore &&
          probes.statusAfter === "paused",
        probes,
      ),
    E4: (o) => {
      const events = o.t2?.persisted ?? [];
      const answers = events.flatMap((e) => {
        const a = AnswerSchema.safeParse(e);
        return a.success ? [a.data] : [];
      });
      const [only] = answers;
      const policies = events.filter((e) => e.type === "user.tool_approval_policy").length;
      const ok =
        o.t2 !== null &&
        answers.length === 1 &&
        only?.tool_call_id === o.pending?.toolCallId &&
        only?.approval.status === "allow" &&
        policies === 0 &&
        o.mainAfterT2.length === 1;
      return verdict(ok, { answers, policies, mainTurns: o.mainAfterT2.map(row) });
    },
    E5: (o) => {
      const response = o.t2 ? responseFor(o.t2, o.pending?.toolCallId) : undefined;
      const forked = o.targetAfterT2.filter((t) => t.previous_turn_id === o.target.x1);
      const ok = response !== undefined && !response.includes("User denied tool call") && forked.length === 1;
      return verdict(ok, { response: response?.slice(0, 400), targetTurns: o.targetAfterT2.map(row) });
    },
    E6: (o) => {
      if (!o.t2) return verdict(false, "no answer, so T1 never resumed");
      const events = o.t2.persisted;
      const answerAt = events.findIndex((e) => e.type === "user.tool_approval");
      const resumedAt = events.findIndex((e) => updateTo(e) === "running");
      const last = readRuns([o.t2]).rounds.at(-1)?.message;
      const ok =
        resumedAt > answerAt &&
        answerAt !== -1 &&
        o.t2.state.status === "done" &&
        (o.t2.state.required_actions ?? []).length === 0 &&
        last !== undefined &&
        last.calls.length === 0 &&
        last.content.trim() !== "";
      return verdict(ok, {
        status: o.t2.state.status,
        required_actions: o.t2.state.required_actions ?? [],
        resumedAfterAnswer: resumedAt > answerAt && answerAt !== -1,
        reply: last?.content.slice(0, 300),
      });
    },
    E7: (o) => {
      const t1 = o.first.at(-1)?.turnId;
      const order = [...o.first, ...(o.t2 ? [o.t2] : [])]
        .flatMap((r) => r.persisted)
        .flatMap((e) => (STORY.includes(label(e)) ? [label(e)] : []));
      const ok =
        o.t2?.turnId === t1 && inOrder(order, STORY) && o.mainAfterT2.length === 1 && o.mainAfterT2[0]?.id === t1;
      return verdict(ok, { t1, t2: o.t2?.turnId ?? null, order, mainTurns: o.mainAfterT2.map(row) });
    },
    E8: (o) => {
      if (!o.second) return verdict(false, o.t2 ? "T1 hadn't ended, so no second answer was sent" : "no first answer");
      // A finished Turn's 409 has two wordings, one per server path, from the same
      // terminal-state check (trueforge/src/apis/turns.ts:1756-1762 for a Turn this
      // server owns, 1843-1851 for one forwarded to a peer), so the body isn't matched.
      const ok = o.second.status === 409 && o.targetAfterSecond.length === o.targetAfterT2.length;
      return verdict(ok, { second: o.second, targetTurns: o.targetAfterSecond.map(row) });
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

// The state a `turn.update` moved the Turn to, or undefined for any other event.
function updateTo(event: WireEvent): string | undefined {
  const update = UpdateSchema.safeParse(event);
  return update.success ? update.data.state.status : undefined;
}

function label(event: WireEvent): string {
  const to = updateTo(event);
  return to ? `turn.update:${to}` : event.type;
}
// Whether `story` happens in `labels` in order: each step after the one before.
// Other events may come between (a meta-tool's response before the gate, say).
function inOrder(labels: string[], story: string[]): boolean {
  let at = -1;
  for (const step of story) {
    at = labels.indexOf(step, at + 1);
    if (at === -1) return false;
  }
  return true;
}

// The text of the persisted tool.response for one call, if the Turn has one.
function responseFor(run: TurnRun, toolCallId: string | undefined): string | undefined {
  const found = readRuns([run]).responses.find((r) => r.toolCallId === toolCallId);
  return found && contentText(found.content);
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

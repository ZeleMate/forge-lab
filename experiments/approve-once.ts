// Experiment 15, approve-once (#9, #12, #114): does `user.tool_approval_policy`
// with `allow_session` work end to end? It sends the policy every way the API
// offers, answers a paused Turn with the policy alone, then checks whether the
// same gated read still pauses. Every call uses ids that don't exist, so an
// allowed call only reaches our server's not-found refusal. Rewritten for
// TrueForge 0.185+, where a paused Turn takes its answers as events. The
// expectations, written before the run, are in approve-once.expected.md.
//
//   bun run --filter @forge-lab/experiments approve-once -- --model glm-5-3-flash

import { fromWire, openActions } from "@forge-lab/lib/open-actions";
import { allEvents, listAll, matchesCall, type PlannedCall, request } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";
import { lastRun, type TurnRun } from "./lib/turn-run";
import type { Answered } from "./lib/turns";
import { verdict } from "./lib/verdict";

const TOOL = "get_chat_turn";
const PLANNED_CALL: PlannedCall = {
  server: "sessions",
  tool: TOOL,
  input: { session_id: "ses_missing_approve_once", turn_id: "turn_missing_approve_once" },
};
// 0.184 named the inner object `action`; since 0.185 it is `policy` (core/events/schema.ts).
const POLICY = {
  type: "user.tool_approval_policy",
  policies: [{ server_name: "sessions", name: TOOL, policy: { type: "allow_session" } }],
};
const CALL = `Call the sessions tool \`${TOOL}\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify(PLANNED_CALL.input)}. The ids are deliberately fake: this is a test of the tool gate, so don't look anything up, don't call any other sessions tool, and don't retry. Then reply with one line saying what the call returned.`;

const TurnRowSchema = z.looseObject({ id: z.string() });

type Probe = { status: number; body: string; turnsAfter: number };
type Observed = {
  p1: Probe; // the policy as the whole input of POST /turns
  t0: TurnRun[];
  p2: Probe; // the policy with a user.message
  p3: Probe & { storedInT0: number }; // POST /turns/{T0}/events after T0 ended
  t1: TurnRun[]; // the first call, up to its pause, then the segment the policy resumed
  answer: Omit<Answered, "run"> | null; // the policy posted to T1's events, if T1 paused
  t3: TurnRun[]; // the same call in the next message
  // Every Turn's persisted events, read again at the end.
  eventTypes: Record<string, string[]>;
  // The policy event's id, and every mcp.initialize stored after it.
  policyEventId: string | null;
  mcpInitializeAfter: unknown[];
};

await runExperiment<Observed>({
  name: "approve-once",
  dir: import.meta.dir,
  async drive(ctx) {
    // Experiment 15 is historical. The guard blocks Session-wide policies on sessions tools.
    // Keep offline Record checks available and require explicit opt-in for an isolated unguarded fixture.
    if (process.env.FORGE_LAB_UNGUARDED_FIXTURE !== "1")
      throw new Error(
        "Experiment 15 requires an isolated unguarded fixture with FORGE_LAB_UNGUARDED_FIXTURE=1. The guard blocks user.tool_approval_policy on sessions tools.",
      );
    const id = await ctx.openSession();
    const turnIds = async () => z.array(TurnRowSchema).parse(await listAll<unknown>(`/sessions/${id}/turns`));
    const probe = async (path: string, body: unknown): Promise<Probe> => {
      const res = await request("POST", `/sessions/${id}${path}`, body);
      return { status: res.status, body: res.text.slice(0, 500), turnsAfter: (await turnIds()).length };
    };

    const p1 = await probe("/turns", { input: [POLICY], stream: false });
    const t0 = await ctx.turn(id, "Reply with exactly the word: ready. Don't call any tool.");
    const t0Id = lastRun(t0).turnId;
    const p2 = await probe("/turns", {
      input: [{ type: "user.message", content: "probe" }, POLICY],
      previous_turn_id: t0Id,
      stream: false,
    });
    const p3 = await probe(`/turns/${t0Id}/events`, { events: [POLICY] });
    const storedInT0 = (await allEvents(id, t0Id)).filter((e) => e.type === POLICY.type).length;

    // T1 is sent, not run to its end, so its pause is answered with the policy
    // alone instead of the decision list. Verify the single pending call matches
    // the fake ids before posting any approval policy so a steered model can't
    // pivot onto a real Chat Session.
    const first = await ctx.send(id, [{ type: "user.message", content: CALL }], t0Id);
    const t1: TurnRun[] = [first];
    let answer: Omit<Answered, "run"> | null = null;
    if (first.state.status === "paused") {
      const pending = openActions(first.persisted.map((e) => fromWire(e)));
      const calls = wireCalls([first]);
      const matched =
        pending.length === 1 &&
        pending[0]?.kind === "approval" &&
        calls.some((c) => c.id === pending[0]?.toolCallId && matchesCall(c.name, c.args, c.toolInfo, PLANNED_CALL));
      if (!matched) throw new Error(`Turn ${first.turnId} paused on unexpected Approval before posting policy`);
      const { run, ...rest } = await ctx.answer(id, t1, [POLICY]);
      answer = rest;
      if (run) t1.push(run);
    }
    const t3 = await ctx.turn(id, CALL, first.turnId, PLANNED_CALL);

    const eventTypes: Record<string, string[]> = {};
    const all: { id?: unknown; type: string }[] = [];
    for (const { id: turnId } of await turnIds()) {
      const events = await allEvents(id, turnId);
      eventTypes[turnId] = events.map((e) => e.type);
      all.push(...events);
    }
    // Event ids are ULIDs, so they sort in time order across Turns.
    const policyEventId = all.find((e) => e.type === POLICY.type)?.id;
    const after = typeof policyEventId === "string" ? policyEventId : null;
    const mcpInitializeAfter = all.filter(
      (e) => e.type === "mcp.initialize" && after !== null && typeof e.id === "string" && e.id > after,
    );
    return {
      p1,
      t0,
      p2,
      p3: { ...p3, storedInT0 },
      t1,
      answer,
      t3,
      eventTypes,
      policyEventId: after,
      mcpInitializeAfter,
    };
  },
  checks: {
    E1: ({ p1 }) => verdict(p1.status === 400 && p1.turnsAfter === 0, p1),
    E2: ({ p2 }) => verdict(p2.status === 400 && p2.turnsAfter === 1, p2),
    E3: ({ p3 }) => verdict(p3.status === 409 && p3.storedInT0 === 0, p3),
    E4: ({ t1, answer }) => {
      const r = readRuns(t1);
      const events = r.persisted;
      const call = r.calls.find((c) => c.tool === TOOL);
      const policies = events.filter((e) => e.type === POLICY.type).length;
      const allowed = r.approvals.filter((a) => a.toolCallId === call?.id && a.decision === "allow");
      const response = r.responses.find((x) => x.toolCallId === call?.id);
      const text = response ? contentText(response.content) : undefined;
      const ok =
        answer?.status === 201 &&
        policies === 1 &&
        allowed.length === 1 &&
        text !== undefined &&
        !text.includes("User denied tool call") &&
        t1.at(-1)?.state.status === "done";
      return verdict(ok, {
        answer,
        policies,
        approvals: r.approvals,
        response: text?.slice(0, 300),
        status: t1.at(-1)?.state.status,
      });
    },
    E5: ({ t1 }) => {
      const [first] = t1;
      const r = readRuns(first ? [first] : []);
      const calls = r.calls.filter((c) => c.tool === TOOL).map((c) => c.id);
      const asked = new Set(openRequests(first?.persisted ?? []));
      const ok = first?.state.status === "paused" && calls.length > 0 && calls.every((c) => asked.has(c));
      return verdict(ok, { status: first?.state.status, calls, asked: [...asked] });
    },
    E6: ({ t3 }) => {
      const r = readRuns(t3);
      const calls = r.calls.filter((c) => c.tool === TOOL);
      const asked = r.persisted.filter((e) => e.type === "tool.approval_required").length;
      const answered = calls.filter((c) => r.responses.some((x) => x.toolCallId === c.id));
      return verdict(calls.length > 0 && asked === 0 && answered.length === calls.length, {
        calls: calls.length,
        approvalRequests: asked,
        answered: answered.length,
        turns: t3.map((t) => `${t.turnId}:${t.state.status}`),
      });
    },
    E7: ({ policyEventId, mcpInitializeAfter }) => {
      if (policyEventId === null) return verdict(false, "no policy event was stored");
      if (mcpInitializeAfter.length === 0)
        return { verdict: "n/a", observed: "no mcp.initialize was stored after the policy" };
      const listing = mcpInitializeAfter.filter((e) => JSON.stringify(e).includes(`"${TOOL}"`));
      return verdict(listing.length > 0, { after: mcpInitializeAfter.length, listing });
    },
  },
});

// The tool call ids a Turn's approval requests asked about.
function openRequests(events: readonly { type: string; tool_calls?: unknown }[]): string[] {
  return events.flatMap((e) =>
    e.type === "tool.approval_required" && Array.isArray(e.tool_calls)
      ? e.tool_calls.flatMap((c: unknown) =>
          typeof c === "object" && c !== null && "id" in c && typeof c.id === "string" ? [c.id] : [],
        )
      : [],
  );
}

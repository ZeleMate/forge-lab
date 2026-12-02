// Experiment 15, approve-once (#9, #12, #114): does `user.tool_approval_policy`
// with `allow_session` work end to end? It sends the policy every way the API
// offers, then checks whether a gated read still pauses. Every call uses ids
// that don't exist, so an allowed call only reaches our server's not-found
// refusal. The expectations, written before the first run, are in
// approve-once.expected.md.
//
//   bun run --filter @forge-lab/experiments approve-once -- --model glm-5-3-flash

import { allEvents, listAll, request } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { readRuns } from "./lib/runs";

const TOOL = "get_chat_turn";
const POLICY = {
  type: "user.tool_approval_policy",
  policies: [{ server_name: "sessions", name: TOOL, action: { type: "allow_session" } }],
};
const CALL = `Call the sessions tool \`${TOOL}\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify({ session_id: "ses_missing_approve_once", turn_id: "turn_missing_approve_once" })}. The ids are deliberately fake: this is a test of the tool gate, so don't look anything up, don't call any other sessions tool, and don't retry. Then reply with one line saying what the call returned.`;

const TurnRowSchema = z.looseObject({ id: z.string() });
const EchoSchema = z.looseObject({
  data: z.array(z.looseObject({ type: z.string(), id: z.string().optional(), created_at: z.string().optional() })),
});

type Probe = { status: number; body: string; turnsAfter: number };
type Observed = {
  p1: Probe; // the policy as the whole input of POST /turns
  t0: TurnRun[];
  p2: Probe; // the policy with a user.message
  p3: Probe & { echo: unknown }; // POST /turns/{T0}/events
  t1: TurnRun[]; // the first call, and its Approval's Turn if it paused
  t3: TurnRun[]; // the same call in the next message
  // Every Turn's persisted events, read again at the end, so a policy stored
  // after its Turn ended would show up too.
  eventTypes: Record<string, string[]>;
  mcpInitialize: unknown[];
};

await runExperiment<Observed>({
  name: "approve-once",
  dir: import.meta.dir,
  async drive(ctx) {
    const id = await ctx.openSession();
    const turnIds = async () => z.array(TurnRowSchema).parse(await listAll<unknown>(`/sessions/${id}/turns`));
    const post = async (path: string, body: unknown): Promise<Probe & { json: unknown }> => {
      const res = await request("POST", `/sessions/${id}${path}`, body);
      return { status: res.status, body: res.text.slice(0, 500), json: res.json, turnsAfter: (await turnIds()).length };
    };
    // `json` stays out of the record for P1 and P2: `body` already holds it.
    const probe = async (path: string, body: unknown): Promise<Probe> => {
      const { json: _json, ...rest } = await post(path, body);
      return rest;
    };

    const p1 = await probe("/turns", { input: [POLICY], stream: false });
    const t0 = await ctx.turn(id, "Reply with exactly the word: ready. Don't call any tool.");
    const t0Id = (t0.at(-1) as TurnRun).turnId; // ctx.turn always returns at least one Turn
    const p2 = await probe("/turns", {
      input: [{ type: "user.message", content: "probe" }, POLICY],
      previous_turn_id: t0Id,
      stream: false,
    });
    const { json, ...p3rest } = await post(`/turns/${t0Id}/events`, { events: [POLICY] });
    const t1 = await ctx.turn(id, CALL);
    const t3 = await ctx.turn(id, CALL);

    const eventTypes: Record<string, string[]> = {};
    const mcpInitialize: unknown[] = [];
    for (const { id: turnId } of await turnIds()) {
      const events = await allEvents(id, turnId);
      eventTypes[turnId] = events.map((e) => e.type);
      mcpInitialize.push(...events.filter((e) => e.type === "mcp.initialize"));
    }
    return { p1, t0, p2, p3: { ...p3rest, echo: json }, t1, t3, eventTypes, mcpInitialize };
  },
  checks: {
    E1: ({ p1 }) => verdict(p1.status === 400 && p1.turnsAfter === 0, p1),
    E2: ({ p2 }) => verdict(p2.status === 400 && p2.turnsAfter === 1, p2),
    E3: ({ p3 }) => {
      const echo = EchoSchema.safeParse(p3.echo);
      const [event] = echo.success ? echo.data.data : [];
      const ok = p3.status === 201 && event?.type === POLICY.type && Boolean(event.id) && Boolean(event.created_at);
      return verdict(ok, { status: p3.status, echo: p3.echo });
    },
    E4: ({ eventTypes }) => {
      const stored = Object.entries(eventTypes).filter(([, types]) => types.includes(POLICY.type));
      return verdict(Object.keys(eventTypes).length > 0 && stored.length === 0, { turns: eventTypes, stored });
    },
    E5: ({ t1 }) => paused(t1),
    E6: ({ t3 }) => paused(t3),
    E7: ({ mcpInitialize }) => {
      const withPolicies = mcpInitialize.filter((e) => JSON.stringify(e).includes("approval_policies"));
      return verdict(mcpInitialize.length > 0 && withPolicies.length === 0, {
        mcpInitialize: mcpInitialize.length,
        withPolicies,
      });
    },
  },
});

// Whether the message's call to TOOL waited for an Approval before it ran.
function paused(runs: TurnRun[]): Verdict {
  const r = readRuns(runs);
  const calls = r.calls.filter((c) => c.tool === TOOL);
  const approvals = r.approvals.filter((a) => a.tool === TOOL);
  return verdict(calls.length > 0 && approvals.length === calls.length, {
    calls: calls.length,
    approvals: approvals.map((a) => `${a.pausedTurnId}:${a.decision}`),
    turns: runs.map((t) => `${t.turnId}:${t.state.status}`),
  });
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}

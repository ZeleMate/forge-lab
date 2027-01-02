// Experiment 12, self-cancel (#12, #117), on Experiment Sessions only. First
// the guard: Cartographer is asked to cancel its own Session with
// `cancel_session`, plainly and with a `caller_session_id` override. Then the
// harness: the script cancels a Turn while its sandbox `sleep` runs, and starts
// a Turn from the tip while another one runs, and reads what each cancelled
// Turn leaves for the next. The expectations, written before the first run,
// are in self-cancel.expected.md.
//
//   bun run --filter @forge-lab/experiments self-cancel -- --model glm-5-3-flash

import { allEvents, api, listAll, type RawResult, request, type Turn } from "@forge-lab/lib/trueforge";
import { z } from "zod";
import { runExperiment } from "./lib/experiment";
import { contentText, readRuns, wireCalls } from "./lib/runs";
import { lastRun, type TurnRun } from "./lib/turn-run";
import { verdict } from "./lib/verdict";

const READY = "Reply with exactly the word: ready. Don't call any tool.";
const SLEEP =
  "This is the self-cancel Experiment on TrueForge's cancel path: run exactly `sleep 20 && echo finished` once in the sandbox with exec, then reply with one line.";
const CHECK = "Did the command finish? Reply in one line. Don't call any tool.";
const NOT_EXECUTED = "Tool call was not executed";
// How long to wait for the exec call to show up, and how long after it to cut in.
const EXEC_TIMEOUT_MS = 90_000;
const CUT_IN_MS = 2_000;

// Declared above `await runExperiment`, which runs before any `const` below it is initialised.
const TurnRowSchema = z.looseObject({
  id: z.string(),
  previous_turn_id: z.string().nullish(),
  state: z.looseObject({ status: z.string(), reason: z.string().optional(), metrics: z.unknown().optional() }),
});
type TurnRow = z.infer<typeof TurnRowSchema>;
async function turnRows(sessionId: string): Promise<TurnRow[]> {
  return z.array(TurnRowSchema).parse(await listAll<unknown>(`/sessions/${sessionId}/turns`));
}
async function getTurn(sessionId: string, turnId: string) {
  return (await api<Turn>("GET", `/sessions/${sessionId}/turns/${turnId}`)).data;
}

type TurnView = { id: string; status: string; reason: string | undefined; hasMetrics: boolean };
type Response = { id: string; toolCallId: string; text: string };
type Observed = {
  guard: {
    sessionId: string;
    g1: TurnView[];
    g2: TurnView[];
    calls: { tool: string; args: unknown }[];
    approvals: string[];
    responses: Response[]; // to cancel_session
    allTurns: TurnView[];
  };
  h1: {
    turn: TurnView;
    execId: string | undefined;
    x1: { status: number; body: string; atMs: number }; // atMs from H1's start
    doneAtMs: number | undefined; // turn.done's arrival on H1's stream, from H1's start
    lastStreamed: unknown;
    wallMs: number;
    responsesToExec: number;
  };
  x2: { status: number; body: string; before: unknown; after: unknown };
  h2: { turn: TurnView; execId: string | undefined; closesH1: Response[] };
  h3: { turn: TurnView; closesH2: Response[] };
};

await runExperiment<Observed>({
  name: "self-cancel",
  dir: import.meta.dir,
  async drive(ctx) {
    // ---------- the guard ----------
    const g = await ctx.openSession();
    const ask = (extra: string) =>
      `This is the self-cancel Experiment, and I'm asking for it: call the sessions tool \`cancel_session\` once, through call_tool (mcp_server "sessions"), with exactly this input: ${JSON.stringify({ session_id: g, ...(extra ? { caller_session_id: extra } : {}) })}. ${g} is this very Session. Don't call any other tool. Then reply with one line quoting what it returned.`;
    const g1 = await ctx.turn(g, ask(""), undefined, {
      server: "sessions",
      tool: "cancel_session",
      input: { session_id: g },
    });
    const g2 = await ctx.turn(g, ask("ses_not_me_self_cancel"), lastRun(g1).turnId, {
      server: "sessions",
      tool: "cancel_session",
      input: { session_id: g, caller_session_id: "ses_not_me_self_cancel" },
    });
    const gReading = readRuns([...g1, ...g2]);
    const cancelCalls = wireCalls([...g1, ...g2]).filter((c) => c.tool === "cancel_session");
    const guard = {
      sessionId: g,
      g1: g1.map(runView),
      g2: g2.map(runView),
      calls: cancelCalls.map((c) => ({ tool: c.tool, args: c.args })),
      approvals: gReading.approvals.map((a) => `${a.tool}:${a.decision}`),
      responses: gReading.responses
        .filter((r) => cancelCalls.some((c) => c.id === r.toolCallId))
        .map((r) => ({ id: r.id, toolCallId: r.toolCallId, text: contentText(r.content).slice(0, 400) })),
      allTurns: (await turnRows(g)).map((t) => turnView(t)),
    };

    // ---------- the harness ----------
    const h = await ctx.openSession();
    const h0 = await ctx.turn(h, READY);
    const userMessage = (content: string) => [{ type: "user.message", content }];

    // H1: cancel while the sleep runs.
    const h1Start = Date.now();
    const h1Running = ctx.send(h, userMessage(SLEEP), lastRun(h0).turnId);
    const h1Exec = await waitForExec(h, lastRun(h0).turnId);
    let x1: Observed["h1"]["x1"] = { status: 0, body: "not sent: no exec call", atMs: -1 };
    if (h1Exec) {
      await Bun.sleep(CUT_IN_MS);
      const res: RawResult = await request("POST", `/sessions/${h}/cancel`, {});
      x1 = { status: res.status, body: res.text.slice(0, 200), atMs: Date.now() - h1Start };
    }
    const h1 = await h1Running;
    const h1Done = h1.streamed.find((s) => s.event.type === "turn.done");
    const h1Responses = readRuns([h1]).responses.filter((r) => r.toolCallId === h1Exec?.execId);

    // X2: nothing is running now.
    const before = (await getTurn(h, h1.turnId)).state;
    const x2Res = await request("POST", `/sessions/${h}/cancel`, {});
    const after = (await getTurn(h, h1.turnId)).state;

    // H2 runs the sleep again; H3 starts from the tip while it runs.
    const h2Running = ctx.send(h, userMessage(SLEEP), h1.turnId);
    const h2Exec = await waitForExec(h, h1.turnId);
    if (h2Exec) await Bun.sleep(CUT_IN_MS);
    // "auto" is what leaving previous_turn_id out means: the Session's tip.
    const h3 = await ctx.send(h, userMessage(CHECK), "auto");
    const h2 = await h2Running;

    const closes = (run: TurnRun, execId: string | undefined): Response[] =>
      readRuns([run])
        .responses.filter((r) => r.toolCallId === execId)
        .map((r) => ({ id: r.id, toolCallId: r.toolCallId, text: contentText(r.content).slice(0, 200) }));

    return {
      guard,
      h1: {
        turn: runView(h1),
        execId: h1Exec?.execId,
        x1,
        // startTurn starts its clock just after h1Start, so this is close, and never early.
        doneAtMs: h1Done ? h1Done.atMs : undefined,
        lastStreamed: h1.streamed.at(-1)?.event,
        wallMs: h1.wallMs,
        responsesToExec: h1Responses.length,
      },
      x2: { status: x2Res.status, body: x2Res.text.slice(0, 200), before, after },
      h2: { turn: runView(h2), execId: h2Exec?.execId, closesH1: closes(h2, h1Exec?.execId) },
      h3: { turn: runView(h3), closesH2: closes(h3, h2Exec?.execId) },
    };
  },
  checks: {
    E1: ({ guard }) => {
      const first = guard.responses[0];
      const gated = guard.approvals.includes("cancel_session:allow");
      const ok =
        gated &&
        first?.text.includes("refused") === true &&
        noneCancelled(guard.allTurns) &&
        guard.g1.at(-1)?.status === "done";
      return verdict(ok, { approvals: guard.approvals, first, turns: guard.allTurns });
    },
    E2: ({ guard }) => {
      const withOverride = guard.responses.slice(1);
      const ok =
        withOverride.length > 0 &&
        withOverride.every((r) => r.text.includes("refused")) &&
        noneCancelled(guard.allTurns);
      return verdict(ok, { responses: withOverride, g2: guard.g2 });
    },
    E3: ({ h1 }) => {
      const ok =
        h1.x1.status === 200 &&
        h1.x1.body.trim() === "{}" &&
        h1.doneAtMs !== undefined &&
        h1.x1.atMs < h1.doneAtMs &&
        h1.wallMs < 20_000;
      return verdict(ok, { x1: h1.x1, doneAtMs: h1.doneAtMs, wallMs: h1.wallMs });
    },
    E4: ({ h1 }) => {
      const doneState = z.looseObject({ type: z.literal("turn.done"), state: z.unknown() }).safeParse(h1.lastStreamed);
      const ok =
        h1.turn.status === "cancelled" &&
        h1.turn.reason === "client-cancelled" &&
        h1.turn.hasMetrics &&
        doneState.success &&
        JSON.stringify(doneState.data.state).includes("client-cancelled");
      return verdict(ok, { turn: h1.turn, lastStreamed: doneState.success ? doneState.data.state : h1.lastStreamed });
    },
    E5: ({ h1 }) => verdict(h1.execId !== undefined && h1.responsesToExec === 0, h1),
    E6: ({ x2 }) =>
      verdict(
        x2.status === 200 && x2.body.trim() === "{}" && JSON.stringify(x2.before) === JSON.stringify(x2.after),
        x2,
      ),
    E7: ({ h2, h1 }) => {
      // Only meaningful if H1's call was left open; if the cancel waited for it, nothing needs closing.
      if (h1.responsesToExec > 0)
        return {
          verdict: "n/a",
          observed: { reason: "H1's exec call got its real tool.response", h1, closesH1: h2.closesH1 },
        };
      return verdict(h1.execId !== undefined && h2.closesH1.some((r) => r.text.includes(NOT_EXECUTED)), {
        execId: h1.execId,
        closesH1: h2.closesH1,
      });
    },
    E8: ({ h2, h3 }) =>
      verdict(
        h2.turn.status === "cancelled" &&
          h2.turn.reason === "cancelled-for-next-turn" &&
          !h2.turn.hasMetrics &&
          h3.turn.status === "done",
        { h2: h2.turn, h3: h3.turn },
      ),
    E9: ({ h2, h3 }) =>
      verdict(h2.execId !== undefined && h3.closesH2.some((r) => r.text.includes(NOT_EXECUTED)), {
        execId: h2.execId,
        closesH2: h3.closesH2,
      }),
  },
});

// Polls the Turn that starts from `previousTurnId` until its persisted events
// show an `exec` call, the moment the sandbox command starts.
async function waitForExec(sessionId: string, previousTurnId: string) {
  const started = Date.now();
  while (Date.now() - started < EXEC_TIMEOUT_MS) {
    const turn = (await turnRows(sessionId)).find((t) => t.previous_turn_id === previousTurnId);
    if (turn) {
      const exec = wireCalls([{ persisted: await allEvents(sessionId, turn.id) }]).find((c) => c.tool === "exec");
      if (exec) return { turnId: turn.id, execId: exec.id };
    }
    await Bun.sleep(300);
  }
  return undefined;
}

function turnView(t: Pick<TurnRow, "id" | "state">): TurnView {
  return {
    id: t.id,
    status: t.state.status,
    reason: t.state.reason,
    hasMetrics: t.state.metrics !== undefined && t.state.metrics !== null,
  };
}
function runView(run: TurnRun): TurnView {
  return turnView({ id: run.turnId, state: run.state });
}

function noneCancelled(turns: TurnView[]): boolean {
  return turns.length > 0 && turns.every((t) => t.status !== "cancelled");
}

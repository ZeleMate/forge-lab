// The sessions server's three write tools (#8, amended by #9 and #24): fork,
// re-run and cancel. Each is Approval-gated through its annotations, runs the
// caller and Turn checks in checks.ts first, then asks the access policy
// (access.ts) about the target, so it acts only on Experiment Sessions.

import { withReplay } from "@forge-lab/lib/experiment-tags";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { guarded, ok, refuse } from "../result";
import { classify, refusalFor, replayTags } from "./access";
import type { CreateTurnBody, Session, Turn, UserMessage } from "./api";
import { checkSourceTurn, checkTurnId, isRefusal, ownOrRefuse } from "./checks";
import type { FindOwn } from "./own";
import { SessionCitation } from "./project";
import { branchTo, replayRunner, userMessagesOf } from "./replay";
import { DESTRUCTIVE_ANNOTATIONS, type SessionsDeps, sessionId, sum, WRITE_ANNOTATIONS } from "./shared";
import { applyConfigPatch, ConfigPatch } from "./spec";
import { costOf, isPaused, isRunning, isUnfinished } from "./turns";
import type { WriteGate } from "./write-gate";

export const MAX_REPLAY = 5;
// A replay's cost estimate may be rough, but not hide most of the real cost.
const MIN_ESTIMATE_SHARE = 0.5;

const turnIdInput = z.string().min(1).describe("A Turn id, as get_turn returns it. Never `auto` or `none`.");
const callerSessionId = z
  .string()
  .min(1)
  .optional()
  .describe("The Session you are running in. Only needed when the tool says it can't tell.");
const experimentName = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "kebab-case, e.g. compaction-trigger")
  .max(60);

export function registerWriteTools(server: McpServer, deps: SessionsDeps, findOwn: FindOwn, gate: WriteGate): void {
  const { api, clock } = deps;
  const replay = replayRunner(api, clock);
  const spawn =
    deps.spawn ??
    ((task: Promise<void>) => {
      // A background replay has nobody to report to, so a failure is logged.
      task.catch((error) => console.error("replay failed:", error));
    });

  // A write's handler, run while no other write touches the same Session. A call
  // can be cancelled while it waits its turn; it must then change nothing,
  // because the client has already been told it didn't happen.
  const oneAtATime = <A extends { session_id: string }>(write: (args: A) => Promise<CallToolResult>) =>
    guarded((args: A, signal) =>
      gate.exclusive(args.session_id, async () =>
        signal.aborted
          ? refuse("the call was cancelled before its turn came", "call the tool again if you still want it")
          : write(args),
      ),
    );

  // Between two replayed Turns nothing is running, but the replay is about to
  // chain its next Turn, so an in-place write would end up beside it.
  const replayRefusal = (id: string): CallToolResult | undefined =>
    gate.isReplaying(id)
      ? refuse(`Session ${id} is still replaying`, "wait until its `replay` tag is done, or cancel_session it first")
      : undefined;

  const WriteResult = z.object({
    provenance: z.literal("observed"),
    citation: SessionCitation,
    mode: z.enum(["in-place", "replay", "cancel"]),
    context: z.enum(["kept", "replayed"]).optional(),
    status: z.string(),
    note: z.string(),
  });

  server.registerTool(
    "fork_turn",
    {
      title: "Fork from a Turn",
      description: `Sends a new message from a finished Turn. In an Experiment Session the fork happens in place. From the user's chat it never touches the chat: it opens a new inline Experiment Session (tagged experiment, depth, origin) and replays up to ${MAX_REPLAY} user messages up to that Turn, then your message, in the background. Give the replay's cost estimate (session_stats) in estimated_cost_usd. Needs the user's Approval.`,
      inputSchema: z.object({
        session_id: sessionId,
        from_turn_id: turnIdInput,
        message: z.string().min(1),
        experiment: experimentName
          .optional()
          .describe("Name for the new Experiment Session; required when forking from the user's chat."),
        estimated_cost_usd: z
          .number()
          .min(0)
          .optional()
          .describe("Estimated cost of the replay; required when forking from the user's chat."),
        config_patch: ConfigPatch.optional(),
        caller_session_id: callerSessionId,
      }),
      outputSchema: WriteResult,
      annotations: WRITE_ANNOTATIONS,
    },
    oneAtATime(async (args) => {
      const loaded = await loadSource(args.session_id, args.from_turn_id, args.caller_session_id);
      if (isRefusal(loaded)) return loaded;
      const { own, session, turns, source } = loaded;
      const message: UserMessage = { type: "user.message", content: args.message };
      const target = await classify(api, session);

      // An Experiment Session, Replays included, is forked in place.
      if (target.kind !== "chat") {
        const refused = refusalFor(target, {
          action: "fork in place",
          caller: own,
          running: turns.some(isRunning),
          paused: turns.some(isPaused),
        });
        if (refused) return refused;
        const replaying = replayRefusal(session.id);
        if (replaying) return replaying;
        return startInPlace(
          session,
          { input: [message], previousTurnId: source.id },
          args.config_patch,
          "wait_turn to follow it",
        );
      }

      // The user's chat: replay into a new inline Experiment Session.
      const refused = refusalFor(target, { action: "replay", caller: own });
      if (refused) return refused;
      if (!args.experiment)
        return refuse(
          "forking the user's chat opens a new Experiment Session, which needs an experiment name",
          "set experiment, e.g. compaction-trigger",
        );
      const path = branchTo(turns, source.id);
      const replayed = path.filter((t) => (t.input ?? []).some((i) => i.type === "user.message"));
      if (replayed.length > MAX_REPLAY)
        return refuse(
          `the replay would be ${replayed.length} user Turns, more than ${MAX_REPLAY}`,
          "fork from an earlier Turn",
        );
      const cost = sum(replayed.map(costOf));
      if (args.estimated_cost_usd === undefined || args.estimated_cost_usd < cost * MIN_ESTIMATE_SHARE)
        return refuse(
          `estimated_cost_usd must show the replay's cost: the replayed Turns cost $${cost.toFixed(4)} last time`,
          `set estimated_cost_usd to at least ${(cost * MIN_ESTIMATE_SHARE).toFixed(4)} (session_stats has the figures)`,
        );
      const base = session.agent.type === "inline" ? session.agent.spec : await api.getAgentSpec(session.agent.id);
      const spec = args.config_patch ? applyConfigPatch(base, args.config_patch) : { ok: true as const, spec: base };
      if (!spec.ok) return refuse(`config_patch doesn't fit the spec: ${spec.reason}`, "fix the patch's values");

      const tags = withReplay(replayTags(session.id, source.id, own, args.experiment), { status: "running" });
      const created = await api.createSession({ spec: spec.spec, metadata: tags });
      const inputs = [...replayed.map(userMessagesOf), [message]];
      const stop = gate.startReplay(created.id);
      // `finally` runs however the replay ends, and passes its result or error on.
      spawn(replay(created.id, tags, inputs, stop).finally(() => gate.endReplay(created.id)));
      return ok({
        provenance: "observed" as const,
        citation: { session_id: created.id },
        mode: "replay" as const,
        context: "replayed" as const,
        status: "replaying",
        note: `replaying ${replayed.length} user Turns, then your message, one at a time. Its tag \`replay\` becomes done or failed:<reason>; it stays running if the MCP server stops mid-replay. wait_turn on ${created.id} to follow it; it holds the chat's messages, so reading them takes get_chat_turn, which asks the user.`,
      });
    }),
  );

  server.registerTool(
    "rerun_turn",
    {
      title: "Re-run a Turn",
      description:
        "Runs a finished Turn's input again from the same parent, in place, in an Experiment Session only, optionally after a config_patch to its spec. Needs the user's Approval.",
      inputSchema: z.object({
        session_id: sessionId,
        turn_id: turnIdInput,
        config_patch: ConfigPatch.optional(),
        caller_session_id: callerSessionId,
      }),
      outputSchema: WriteResult,
      annotations: WRITE_ANNOTATIONS,
    },
    oneAtATime(async (args) => {
      const loaded = await loadSource(args.session_id, args.turn_id, args.caller_session_id);
      if (isRefusal(loaded)) return loaded;
      const { own, session, turns, source } = loaded;
      const target = await classify(api, session);
      const refused = refusalFor(target, {
        action: "re-run",
        caller: own,
        running: turns.some(isRunning),
        paused: turns.some(isPaused),
      });
      if (refused) return refused;
      const replaying = replayRefusal(session.id);
      if (replaying) return replaying;
      // Only a Turn from before TrueForge 0.185 can hold anything else: an Approval answer.
      const input = userMessagesOf(source);
      if (!input.length || input.length !== (source.input ?? []).length)
        return refuse(
          `Turn ${source.id} wasn't started by a user message (it answered an Approval)`,
          "re-run the Turn before it",
        );
      return startInPlace(
        session,
        { input, previousTurnId: source.previousTurnId ?? "none" },
        args.config_patch,
        `re-runs ${source.id}'s input from ${source.previousTurnId ?? "the root"}; wait_turn to follow it`,
      );
    }),
  );

  server.registerTool(
    "cancel_session",
    {
      title: "Cancel an Experiment Session's running or paused Turn",
      description:
        "Cancels the running or paused Turn at an Experiment Session's tip (TrueForge cancels per Session, not per Turn). Never the user's chat or this Session. Needs the user's Approval.",
      inputSchema: z.object({ session_id: sessionId, caller_session_id: callerSessionId }),
      outputSchema: WriteResult,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    oneAtATime(async (args) => {
      const own = await ownOrRefuse(findOwn, args.caller_session_id);
      if (isRefusal(own)) return own;
      const session = await api.getSession(args.session_id);
      // A cancel only ever acts on a running Session.
      const refused = refusalFor(await classify(api, session), { action: "cancel", caller: own, running: true });
      if (refused) return refused;
      const tip = await api.tipTurnId(session.id);
      const tipTurn = tip ? await api.getTurn(session.id, tip) : undefined;
      // A replay is stopped first, so it can't start its next Turn after the cancel below.
      const stoppedReplay = gate.stopReplay(session.id);
      if (stoppedReplay && !(tipTurn && isUnfinished(tipTurn)))
        return ok({
          provenance: "observed" as const,
          citation: { session_id: session.id },
          mode: "cancel" as const,
          status: "cancelled",
          note: "the replay was between Turns, and starts no other",
        });
      // A paused Turn waits on an answer nobody may give, so it can be cancelled too.
      if (!tipTurn || !isUnfinished(tipTurn))
        return refuse(
          `nothing to cancel: the tip Turn ${tip ?? "(none)"} is ${tipTurn?.state.status ?? "missing"}`,
          "list_sessions to find a running or paused Experiment Session",
        );
      await api.cancel(session.id);
      // Cancel returns before the Turn winds down (#21 4.3), so read it once more.
      const after = await api.getTurn(session.id, tipTurn.id);
      return ok({
        provenance: "observed" as const,
        citation: { session_id: session.id, turn_id: tipTurn.id },
        mode: "cancel" as const,
        status: after.state.status,
        note: after.state.status === "running" ? "cancel requested; wait_turn to see it end" : "cancelled",
      });
    }),
  );

  // Checks 1 to 3 of tools.ts, which every write that starts from a Turn opens
  // with: the caller's own Session, an explicit Turn id, and a finished source
  // Turn. Returns a refusal, or what the rest of the write needs.
  async function loadSource(sessionId: string, turnId: string, override?: string) {
    const own = await ownOrRefuse(findOwn, override);
    if (isRefusal(own)) return own;
    const bad = checkTurnId(turnId);
    if (bad) return bad;
    const [session, turns] = await Promise.all([api.getSession(sessionId), api.listTurns(sessionId)]);
    const source = turns.find((t) => t.id === turnId);
    if (!source) return refuse(`no Turn ${turnId} in Session ${sessionId}`, "get_turn for the ids");
    // `??` returns the refusal if there is one, otherwise the loaded parts.
    return checkSourceTurn(source) ?? { own, session, turns, source };
  }

  // Patches an inline Experiment Session's spec before an in-place write.
  async function patchInPlace(session: Session, patch?: ConfigPatch): Promise<CallToolResult | undefined> {
    if (!patch) return undefined;
    if (session.agent.type !== "inline")
      return refuse(
        `Session ${session.id} runs the named Agent, which no tool edits`,
        "fork the user's chat into an inline Experiment Session and patch that",
      );
    const patched = applyConfigPatch(session.agent.spec, patch);
    if (!patched.ok) return refuse(`config_patch doesn't fit the spec: ${patched.reason}`, "fix the patch's values");
    await api.updateSession(session.id, { spec: patched.spec });
    return undefined;
  }

  // The end of every in-place write: patch the spec if asked, create the Turn,
  // and say where it is.
  async function startInPlace(
    session: Session,
    body: CreateTurnBody,
    patch: ConfigPatch | undefined,
    note: string,
  ): Promise<CallToolResult> {
    const patched = await patchInPlace(session, patch);
    if (isRefusal(patched)) return patched;
    const turn = await createAfterPatch(session.id, body, patch);
    return ok({
      provenance: "observed" as const,
      citation: { session_id: session.id, turn_id: turn.id },
      mode: "in-place" as const,
      context: "kept" as const,
      status: turn.state.status,
      note,
    });
  }

  // Creates the Turn after a patch. The patch can't be undone atomically, so if
  // the create fails the error says the spec already changed.
  async function createAfterPatch(id: string, body: CreateTurnBody, patch?: ConfigPatch): Promise<Turn> {
    try {
      return await api.createTurn(id, body);
    } catch (error) {
      if (!patch) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message} (Session ${id}'s spec was already patched with config_patch; no Turn was created)`);
    }
  }
}

// The sessions server's three write tools (#8, amended by #9 and #24): fork,
// re-run and cancel. Each is Approval-gated through its annotations and asks
// the Session policy (access.ts) before mutating, so it acts only on Experiment
// Sessions. Also owns `config_patch` merging and the background Replay runner.

import { errorText } from "@forge-lab/lib/errors";
import { withReplay } from "@forge-lab/lib/experiment-tags";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { serialization } from "@truefoundry/trueforge-sdk";
import { z } from "zod";
import type { Clock } from "../clock";
import { guarded, ok, refuse } from "../result";
import type { SessionPolicy } from "./access";
import type { AgentSpec, CreateTurnBody, Metadata, Session, SessionsApi, Turn, UserMessage } from "./api";
import { SessionCitation } from "./project";
import { DESTRUCTIVE_ANNOTATIONS, type SessionsDeps, sessionId, sum, WRITE_ANNOTATIONS } from "./shared";
import { costOf, isPaused, isUnfinished, waitForTurn } from "./turns";
import type { WriteGate } from "./write-gate";

export const MAX_REPLAY = 5;
// A replay's cost estimate may be rough, but not hide most of the real cost.
const MIN_ESTIMATE_SHARE = 0.5;
// A replayed Turn may take a while on Opus; TrueForge itself stops a Turn at 600 s.
const REPLAY_TURN_TIMEOUT_MS = 660_000;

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

// `config_patch` (#9, #24): an Experiment changes one thing about the inline
// copy of Cartographer's spec. TrueForge's PATCH replaces the whole spec, so the
// patch is merged here, client-side, and the full spec is sent back.
//
// The allowlist, in the wire's snake_case, since that's what the docs and the
// model see. `.strict()` makes zod reject any other key, so nothing outside it
// can be patched. The values' own shapes are checked by the SDK's schema below.
//
// Any JSON object; the SDK's schema checks what's inside.
const anyObject = z.record(z.string(), z.unknown());
const ConfigPatch = z
  .object({
    context_management: anyObject.optional(),
    iteration_limit: z.number().int().min(1).max(200).optional(),
    model: z.object({ params: anyObject }).strict().optional(),
    dynamic_sub_agents: anyObject.optional(),
    sandbox: z.object({ enabled: z.boolean() }).strict().optional(),
  })
  .strict()
  .describe(
    "Changes to the Experiment Session's own copy of the spec. Only these keys; nested objects are merged, other values replaced.",
  );
type ConfigPatch = z.infer<typeof ConfigPatch>;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

// Objects merge key by key; anything else (numbers, arrays) is replaced whole.
function deepMerge(base: Json, patch: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] = isObject(current) && isObject(value) ? deepMerge(current, value) : value;
  }
  return out;
}

// `unrecognizedObjectKeys: "fail"` makes the SDK's schema reject a key it
// doesn't know, so a typo inside an allowed object is refused, not dropped.
const strict = { unrecognizedObjectKeys: "fail" } as const;

type Patched = { ok: true; spec: AgentSpec } | { ok: false; refusal: CallToolResult };

function applyConfigPatch(spec: AgentSpec, patch?: ConfigPatch): Patched {
  if (!patch) return { ok: true, spec };
  // The SDK types the wire form as its own `Raw` interface; going through
  // `unknown` tells TypeScript we mean to treat it as plain JSON.
  const wire = serialization.AgentSpec.jsonOrThrow(spec) as unknown as Json;
  // `model.params` sits on the model; everything else sits under `config`.
  const { model, ...config } = patch;
  let merged = deepMerge(wire, { config });
  if (model) merged = deepMerge(merged, { model });
  const parsed = serialization.AgentSpec.parse(merged, strict);
  if (!parsed.ok) {
    const reason = parsed.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ");
    return { ok: false, refusal: refuse(`config_patch doesn't fit the spec: ${reason}`, "fix the patch's values") };
  }
  return { ok: true, spec: parsed.value };
}

// The background Replay behind `fork_turn` from the user's chat (#9): the
// chat's user messages are sent again, one Turn at a time, into a new inline
// Experiment Session, and the Session's `replay` tag records how it ended.
function replayRunner(api: SessionsApi, clock: Clock) {
  // Runs the replayed Turns one after another: each must finish before the next
  // chains on it, or creating the next would cancel it (#21 6.2). When `stop`
  // aborts (cancel_session), it cancels the Turn it's on and starts no other.
  return async function replay(newSessionId: string, tags: Metadata, inputs: UserMessage[][], stop?: AbortSignal) {
    const markFailed = (reason: string) =>
      api.updateSession(newSessionId, { metadata: withReplay(tags, { status: "failed", reason }) });
    // Set once a Turn has failed, so an error while writing that down can't
    // replace it as the reason in the tag.
    let turnFailure: string | undefined;
    // True from the moment a Turn may exist until it's known to have ended.
    let turnOpen = false;
    try {
      let previous = "none";
      for (const [index, input] of inputs.entries()) {
        if (stop?.aborted) {
          turnFailure = `cancelled before turn ${index + 1}`;
          await markFailed(turnFailure);
          return;
        }
        // Set before the call: a create that times out may still have started the Turn.
        turnOpen = true;
        const created = await api.createTurn(newSessionId, { input, previousTurnId: previous });
        const { turn } = await waitForTurn(api, clock, newSessionId, created.id, REPLAY_TURN_TIMEOUT_MS, stop);
        turnOpen = false; // from here on, the lines below deal with an unfinished one
        const failed = isPaused(turn)
          ? `turn ${index + 1} wants an Approval or answer`
          : turn.state.status === "done"
            ? undefined
            : stop?.aborted
              ? `cancelled during turn ${index + 1}`
              : `turn ${index + 1} ended ${turn.state.status}`;
        if (failed) {
          turnFailure = failed;
          // A Turn that timed out is still running, and a paused one would wait
          // for an answer nobody gives; stop it so it isn't left unattended.
          if (isUnfinished(turn)) await api.cancel(newSessionId).catch(() => undefined);
          await markFailed(failed);
          return;
        }
        previous = turn.id;
      }
      await api.updateSession(newSessionId, { metadata: withReplay(tags, { status: "done" }) });
    } catch (error) {
      // A failed read says nothing about the Turn, which may still be running
      // and spending with nobody following it.
      if (turnOpen) await api.cancel(newSessionId).catch(() => undefined);
      // Best effort: if TrueForge is unreachable the tag can't be written either.
      // If a Turn had failed, writing its reason is what threw: try that again.
      // `??` falls back only when the left side is undefined (or null).
      const reason = turnFailure ?? errorText(error);
      await markFailed(reason).catch(() => undefined);
      throw error;
    }
  };
}

// The Turns from the root down to `turnId`, following `previousTurnId`.
function branchTo(turns: Turn[], turnId: string): Turn[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const path: Turn[] = [];
  for (let t = byId.get(turnId); t; t = t.previousTurnId ? byId.get(t.previousTurnId) : undefined) path.unshift(t);
  return path;
}

// Only a Turn's user messages are replayed. A Turn from before 0.185 could
// also carry Approval answers, which belong to the original Turn's pending
// calls; the replay doesn't have those, and a new Turn takes only messages.
function userMessagesOf(t: Turn): UserMessage[] {
  // `i is UserMessage` is a type predicate: `filter` then returns only that member's type.
  return (t.input ?? []).filter((i): i is UserMessage => i.type === "user.message");
}

export function registerWriteTools(
  server: McpServer,
  deps: SessionsDeps,
  policy: SessionPolicy,
  gate: WriteGate,
): void {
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
      const decision = await policy.authorizeTurnWrite(
        args.session_id,
        args.from_turn_id,
        "fork",
        args.caller_session_id,
      );
      if (!decision.ok) return decision.refusal;
      const { session, turns, source } = decision;
      const message: UserMessage = { type: "user.message", content: args.message };

      // An Experiment Session, Replays included, is forked in place.
      if (decision.mode === "in-place") {
        return startInPlace(
          session,
          { input: [message], previousTurnId: source.id },
          args.config_patch,
          "wait_turn to follow it",
        );
      }

      // The user's chat: replay into a new inline Experiment Session.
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
      const patched = applyConfigPatch(base, args.config_patch);
      if (!patched.ok) return patched.refusal;

      const tags = withReplay(decision.replayTags(args.experiment), { status: "running" });
      const created = await api.createSession({ spec: patched.spec, metadata: tags });
      const inputs = [...replayed.map(userMessagesOf), [message]];
      spawn(gate.trackReplay(created.id, (stop) => replay(created.id, tags, inputs, stop)));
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
      const decision = await policy.authorizeTurnWrite(args.session_id, args.turn_id, "re-run", args.caller_session_id);
      if (!decision.ok) return decision.refusal;
      const { session, source } = decision;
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
      const decision = await policy.authorizeCancel(args.session_id, args.caller_session_id);
      if (!decision.ok) return decision.refusal;
      const { session } = decision;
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

  // Patches an inline Experiment Session's spec before an in-place write.
  async function patchInPlace(session: Session, patch?: ConfigPatch): Promise<CallToolResult | undefined> {
    if (!patch) return undefined;
    if (session.agent.type !== "inline")
      return refuse(
        `Session ${session.id} runs the named Agent, which no tool edits`,
        "fork the user's chat into an inline Experiment Session and patch that",
      );
    const patched = applyConfigPatch(session.agent.spec, patch);
    if (!patched.ok) return patched.refusal;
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
    if (patched) return patched;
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
      throw new Error(
        `${errorText(error)} (Session ${id}'s spec was already patched with config_patch; no Turn was created)`,
      );
    }
  }
}

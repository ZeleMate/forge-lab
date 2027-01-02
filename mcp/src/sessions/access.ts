// The Session access and write policy (#8, #9, #24, #57): everything that
// decides which Session is calling, what kind of Session a target is, and
// whether a read, triage judge call, Turn write, or cancel may proceed.
//
// One `createSessionPolicy` per MCP connection shares the cached own-Session
// lookup across reads and writes, runs every write check in one fixed order
// (caller -> Turn id -> source Turn -> target classification, replay gate & Approval gates),
// and returns a discriminated union (`{ ok: true, ... } | { ok: false, refusal }`)
// so callers cannot confuse a refusal with an allowed action. Read-only callers
// (like the triage server) use `createReadPolicy`, which exposes no write methods
// and cannot bypass `WriteGate`.

import { decodeExperimentTags, encodeExperimentTags } from "@forge-lab/lib/experiment-tags";
import { PORTS } from "@forge-lab/lib/ports";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { refuse } from "../result";
import { type AgentSpec, type Metadata, type Session, type SessionsApi, TooManyTurnsError, type Turn } from "./api";
import { CHAT_READ_TOOLS } from "./shared";
import { findSession, isPaused, isRunning, legacyRequiredActions } from "./turns";
import type { WriteGate } from "./write-gate";

// - chat: one of the user's Chat Sessions (untagged);
// - replay: a Replay, an Experiment Session forked from a Chat Session (or from
//   a Replay), so it holds that chat's messages;
// - experiment: any other Experiment Session.
type SessionKind = "chat" | "replay" | "experiment";

type Classified = {
  id: string;
  kind: SessionKind;
  depth: number;
  // The raw tags, for refusal texts: a malformed depth shows as it was written.
  depthTag: string | undefined;
  origin: string | undefined;
  holdsChat: boolean;
};

// The caller's own Session. `detected`: found by the `mcp.initialize` scan;
// otherwise it came only from `caller_session_id`, which nothing confirms, so
// the read and write checks distrust it.
type Caller = { sessionId: string; depth: number; detected: boolean };

type InPlaceWrite = "fork in place" | "re-run" | "cancel";

type Refused = { ok: false; refusal: CallToolResult };

// Every policy method returns either `{ ok: true, ... }` with any data the
// caller may act on, or `{ ok: false, refusal }`.
export type PolicyDecision = { ok: true } | Refused;
export type PolicyResult<T extends object> = ({ ok: true } & T) | Refused;

export type TurnWriteAction = "fork" | "re-run";

const IN_PLACE_LABEL: Record<TurnWriteAction, InPlaceWrite> = {
  fork: "fork in place",
  "re-run": "re-run",
};

type InPlaceAllowed = { ok: true; mode: "in-place"; session: Session; turns: Turn[]; source: Turn };
type ReplayAllowed = {
  ok: true;
  mode: "replay";
  session: Session;
  turns: Turn[];
  source: Turn;
  // Builds the tags for the new Replay Experiment Session one level below the caller.
  replayTags: (experiment: string) => Metadata;
};

export type SessionReadPolicy = {
  authorizeRead(session: Session): Promise<PolicyDecision>;
  authorizeJudge(session: Session): Promise<PolicyDecision>;
};

export type SessionPolicy = SessionReadPolicy & {
  // Overloads narrow the return type by `action`: a `"re-run"` never replays,
  // while `"fork"` may act in place or open a Replay of a Chat Session.
  authorizeTurnWrite: {
    (
      sessionId: string,
      turnId: string,
      action: "fork",
      callerOverride?: string,
    ): Promise<InPlaceAllowed | ReplayAllowed | Refused>;
    (sessionId: string, turnId: string, action: "re-run", callerOverride?: string): Promise<InPlaceAllowed | Refused>;
  };
  authorizeCancel(sessionId: string, callerOverride?: string): Promise<PolicyResult<{ session: Session }>>;
};

// Writes stop here: no Experiment Session at this depth or deeper is written to or made.
const MAX_DEPTH = 2;
// How many forks back `classify` follows an origin chain. Depth tags stop at 9,
// so a longer chain is a loop or a forgery, and it counts as holding a Chat Session.
const MAX_ORIGIN_HOPS = 10;
// `mcp.initialize` comes right after `turn.created` on the Turn that connected,
// so the first few events of a Turn are enough to look at.
const EVENTS_SCANNED = 10;
// The caller's Session was updated when its Turn started, so it's near the top
// of the most-recently-updated list; 4 pages leave room for a long Turn while
// other Sessions keep updating.
const SESSION_PAGES = 4;

const refused = (reason: string, hint: string): Refused => ({ ok: false, refusal: refuse(reason, hint) });

export const isExperiment = (s: Session) => s.metadata.experiment !== undefined;

// Whether a Session might hold the user's chat text, judged from its tags alone,
// with no lookups, so a list of 25 rows costs nothing more: a Chat Session, or
// an Experiment Session with any `origin` (only a Replay gets one; a malformed
// origin counts too). It fails closed where `classify` would follow the chain.
// Used to hide a Session's title, which TrueForge takes from its first user message (#122).
export const mayHoldChat = (s: Session) => !isExperiment(s) || s.metadata.origin !== undefined;

// The tag codec (@forge-lab/lib/experiment-tags) parses; the policy picks the
// fallbacks. `switch` on `kind` narrows the union, so `value` exists only when valid.
function depthOf(metadata: Metadata): number {
  return depthFrom(decodeExperimentTags(metadata).depth);
}

// `ReturnType<typeof f>` names the type a function returns, so the decoded
// field's type comes straight from the codec without a second import.
function depthFrom(depth: ReturnType<typeof decodeExperimentTags>["depth"]): number {
  switch (depth.kind) {
    // An untagged Session (a Chat Session) is depth 0, like a script's root Experiment.
    case "absent":
      return 0;
    case "valid":
      return depth.value;
    // A tag that isn't one digit counts as too deep, so writes refuse it.
    case "malformed":
      return Number.POSITIVE_INFINITY;
  }
}

async function classify(api: SessionsApi, session: Session): Promise<Classified> {
  const tags = decodeExperimentTags(session.metadata);
  const base = { id: session.id, depth: depthFrom(tags.depth), depthTag: session.metadata.depth };
  const origin = session.metadata.origin;
  if (!isExperiment(session)) return { ...base, kind: "chat", origin, holdsChat: true };
  if (origin === undefined) return { ...base, kind: "experiment", origin, holdsChat: false };
  const replay = await reachesChat(api, session);
  return { ...base, kind: replay ? "replay" : "experiment", origin, holdsChat: replay };
}

// Whether an Experiment Session's origin chain leads back to a Chat Session: a
// fork of a Replay holds the chat's messages as much as the Replay does. The
// chain ends clean only at an Experiment Session without an origin. A link that
// can't be read (a malformed origin, a Session that's gone, a chain too long)
// counts as reaching a Chat Session, so the policy fails closed.
async function reachesChat(api: SessionsApi, session: Session): Promise<boolean> {
  let current = session;
  for (let hop = 0; hop < MAX_ORIGIN_HOPS; hop++) {
    if (!isExperiment(current)) return true;
    const origin = decodeExperimentTags(current.metadata).origin;
    if (origin.kind === "absent") return false;
    if (origin.kind === "malformed") return true;
    // `.catch` turns a failed lookup into `undefined` instead of an exception.
    const source = await api.getSession(origin.value.sessionId).catch(() => undefined);
    if (source === undefined) return true;
    current = source;
  }
  return true;
}

// A caller named only by `caller_session_id` might be deeper than the Session
// it names, so it counts as depth 1, and its Replays stop at MAX_DEPTH.
const callerDepth = (caller: Caller) => (caller.detected ? caller.depth : Math.max(caller.depth, 1));

// The tags of a new Experiment Session replayed from `chatId` at `turnId`: one
// level below its caller, with an origin `classify` reads back as a Replay.
function buildReplayTags(chatId: string, turnId: string, caller: Caller, experiment: string): Metadata {
  return encodeExperimentTags({
    experiment,
    depth: callerDepth(caller) + 1,
    origin: { sessionId: chatId, turnId },
  });
}

// Step 2 of the write order: every Turn is named explicitly; `auto` could chain
// onto the caller (#21 6.2).
function checkTurnId(id: string): Refused | undefined {
  if (id === "auto" || id === "none")
    return refused(`\`${id}\` isn't allowed: every write names an explicit Turn id`, "get_turn to find the Turn's id");
  return undefined;
}

// Step 3 of the write order: the source Turn must be finished, and not waiting
// on an Approval (#24).
function checkSourceTurn(turn: Turn): Refused | undefined {
  if (isRunning(turn))
    return refused(`Turn ${turn.id} is still running`, "wait_turn until it finishes, or pick a finished Turn");
  if (isPaused(turn))
    return refused(
      `Turn ${turn.id} is paused, waiting on an Approval or answer`,
      "pick an earlier Turn, or answer it in the UI first: the answer resumes that same Turn",
    );
  // A Turn from before 0.185 that ended on an Approval: its answer is the Turn
  // after it, and a fork from it would leave that call unanswered.
  const legacy = legacyRequiredActions(turn);
  if (legacy > 0)
    return refused(
      `Turn ${turn.id} is waiting on an Approval or answer (${legacy} pending, from before TrueForge 0.185)`,
      "pick an earlier Turn, or the Turn that answered it",
    );
  return undefined;
}

// What a Session holding a Chat Session's messages is, said the same way by every refusal about its content.
const chatSubject = (s: Classified) =>
  s.kind === "replay"
    ? `Session ${s.id} replays the user's chat (origin ${s.origin})`
    : `Session ${s.id} is the user's chat`;

// Free reads: a Session without chat content, or the caller's own Session (it's
// already in Cartographer's context), but only when the scan found it. A Replay
// counts as a Chat Session, since fork_turn's Approval reads as a write, not as
// opening the Chat Session.
function readRefusal(s: Classified, caller: Caller | undefined): Refused | undefined {
  if (!s.holdsChat) return undefined;
  if (caller?.detected === true && caller.sessionId === s.id) return undefined;
  return refused(
    `${chatSubject(s)}, and its messages are read only with the user's Approval`,
    `${CHAT_READ_TOOLS.join(" or ")}, which ask the user first`,
  );
}

// Event text goes to an outside API, so only Experiment Sessions without Chat Session
// content qualify, whoever asks.
function judgeRefusal(s: Classified): Refused | undefined {
  if (!s.holdsChat) return undefined;
  return refused(
    `${chatSubject(s)}, and its events aren't sent to the triage judge`,
    "use list_events and read the events yourself",
  );
}

// `hint` differs by ask: an in-place write needs a shallower target, a replay a
// shallower Session to fork from.
function depthRefusal(s: Classified, hint: string): Refused | undefined {
  if (s.depth < MAX_DEPTH) return undefined;
  return refused(`Session ${s.id} is at depth ${s.depthTag}; writes stop at depth ${MAX_DEPTH}`, hint);
}

// A replay never touches the Chat Session: it opens a new Replay one level
// below the caller. So both the Chat Session and that Replay must stay shallow.
function replayRefusal(s: Classified, caller: Caller): Refused | undefined {
  const deep = depthRefusal(s, `fork from a Session at depth 0 or ${MAX_DEPTH - 1}`);
  if (deep) return deep;
  const from = callerDepth(caller);
  const depth = from + 1;
  if (depth < MAX_DEPTH) return undefined;
  return refused(
    `I'm running at depth ${from}${caller.detected ? "" : " (assumed, since I couldn't confirm my Session)"}, so a new Experiment Session would be depth ${depth}; writes stop at depth ${MAX_DEPTH}`,
    "fork from inside the user's chat or a depth-0 Session",
  );
}

// The target of an in-place write, in this order: only an Experiment Session,
// never the caller's own, never depth 2 or more, and never one with a running
// Turn. Keeping the order in one place is the point: it's what makes the
// writes safe.
function inPlaceRefusal(
  s: Classified,
  action: InPlaceWrite,
  caller: Caller,
  running: boolean,
  paused: boolean,
): Refused | undefined {
  const cancel = action === "cancel";
  // A Replay is an Experiment Session, so it may be written to in place.
  if (s.kind === "chat")
    return refused(
      `Session ${s.id} is not an Experiment Session, so it's read-only`,
      cancel
        ? "the user can stop it in the UI"
        : "fork_turn from it instead, which replays into a new Experiment Session",
    );
  if (s.id === caller.sessionId)
    return refused(
      cancel
        ? "cancelling my own Session would end this Turn"
        : `a ${action} in my own Session would move its tip off this Turn`,
      cancel ? "the user can stop it in the UI" : "use another Experiment Session",
    );
  const deep = depthRefusal(s, "work in a shallower Experiment Session");
  if (deep) return deep;
  // A paused Turn can't be the caller, which is running; but a fork or re-run
  // would still move the tip off it, out of cancel_session's reach.
  if (!running)
    return paused && !cancel
      ? refused(
          `Session ${s.id} has a paused Turn waiting on the user; a ${action} would leave it where cancel_session can't reach`,
          "answer it in the UI, or cancel_session it first",
        )
      : undefined;
  // A caller named only by `caller_session_id` might really be any running
  // Session, so it may not touch one, not even to cancel it.
  if (!caller.detected)
    return refused(
      `I couldn't confirm which Session I'm in, and Session ${s.id} has a running Turn that could be mine`,
      cancel ? "the user can stop it in the UI" : "wait until it finishes, or ask the user to do this in the UI",
    );
  // A fork or re-run chains on a finished Turn, so the running one isn't
  // cancelled (#21 6.2), but the new Turn becomes the tip, and the running one
  // is left where cancel_session can't reach it.
  if (!cancel)
    return refused(
      `Session ${s.id} has a running Turn; a ${action} would run alongside it and leave it where cancel_session can't reach`,
      "wait_turn until it finishes, or cancel_session it first",
    );
  return undefined;
}

// The gates an attachment of this sessions server needs before a write may start
// a Turn in its Session: every write tool (by annotation) and both chat reads (by name).
const REQUIRED_GATES = ["@write", "@destructive", ...CHAT_READ_TOOLS] as const;
// What TrueForge applies when an attachment names no gates: the chat reads stay open.
const DEFAULT_GATES = ["@write", "@destructive"];

// `NonNullable<T>` drops `undefined` from an optional field's type, and `[number]` takes one element's type.
type McpAttachment = NonNullable<AgentSpec["mcpServers"]>[number];

function asksForApproval(attachment: McpAttachment): boolean {
  const gates: readonly string[] = attachment.requireApprovalForTools ?? DEFAULT_GATES;
  return gates.includes("@all") || REQUIRED_GATES.every((gate) => gates.includes(gate));
}

// Whether a registered MCP server is this one, whatever it's called. Only the
// port and path are compared, not the host: 127.0.0.1 has many spellings, and a
// wrong match only refuses a write.
function isSessionsServer(url: string): boolean {
  // `URL.parse` returns null for a malformed URL instead of throwing.
  const parsed = URL.parse(url);
  return parsed?.port === String(PORTS.mcp) && parsed.pathname.replace(/\/+$/, "") === "/mcp/sessions";
}

// A Turn started in a Session runs on that Session's own spec. If its copy of
// the sessions server doesn't ask for Approvals, the one Approval for the fork
// would also let the forked Turn read any chat, and list_events would hand the
// text back. So such a Session isn't written to. A name that isn't registered
// could be any server, so it's refused as well. If the spec or the server list
// can't be read, this throws and nothing is written.
async function gatesRefusal(api: SessionsApi, session: Session): Promise<Refused | undefined> {
  const spec = session.agent.type === "inline" ? session.agent.spec : await api.getAgentSpec(session.agent.id);
  const ungated = (spec.mcpServers ?? []).filter((attachment) => !asksForApproval(attachment));
  if (!ungated.length) return undefined;
  const registered = new Map((await api.listMcpServers()).map((server) => [server.name, server.url]));
  const hint = `an Experiment Session whose spec gates ${REQUIRED_GATES.join(", ")}`;
  for (const { name } of ungated) {
    const url = registered.get(name);
    if (name === "sessions" || (url !== undefined && isSessionsServer(url)))
      return refused(
        `Session ${session.id}'s spec attaches the sessions server (as ${name}) without an Approval on every write and chat read, so a Turn there could read the user's chats unasked`,
        hint,
      );
    if (url === undefined)
      return refused(
        `Session ${session.id}'s spec attaches an MCP server that isn't registered (${name}) without an Approval on every write and chat read, so I can't rule out that it's the sessions server`,
        hint,
      );
  }
  return undefined;
}

// Shared caller lookup and read/judge checks; write policies build on top of
// this so reads and writes share one cached own-Session lookup per connection.
function createReadSide(api: SessionsApi, mcpSessionId?: string) {
  // Which TrueForge Session is calling? (#24) No id arrives with a tool call,
  // but TrueForge opens one MCP connection per Session and persists its
  // `Mcp-Session-Id` in an `mcp.initialize` event. The mapping never changes
  // for a connection, so a found Session is kept; a miss is not, because
  // `mcp.initialize` isn't always readable by the first tool call.
  let cachedOwnId: string | undefined;

  async function scanOwn(): Promise<string | undefined> {
    if (!mcpSessionId) return undefined;
    // A scan cut at SESSION_PAGES is a miss like any other: the next call scans again.
    const { session } = await findSession(api, (s) => initializedHere(s.id), { maxPages: SESSION_PAGES });
    return session?.id;
  }

  // Whether this Session is running a Turn and was connected to us.
  async function initializedHere(sessionId: string): Promise<boolean> {
    // One oversized Session mustn't fail every write: it's skipped here, and a
    // caller that really is that Session goes undetected, so it's treated strictly.
    const turns = await api.listTurns(sessionId).catch((error) => {
      if (error instanceof TooManyTurnsError) return [];
      throw error;
    });
    if (!turns.some(isRunning)) return false;
    // Newest first: after an MCP server restart, the latest Turn re-initialized.
    // A restart between Turns is seen at the next Turn's start (`sessions` has a
    // preloaded tool, #131); a restart mid-Turn reconnects inside the next call,
    // whose event lands only after it returns, so that one call still misses.
    for (const turn of [...turns].reverse()) {
      const { items: events } = await api.listTurnEvents(sessionId, turn.id, { limit: EVENTS_SCANNED });
      const match = events.some(
        (e) => e.type === "mcp.initialize" && e.mcpServers.some((s) => s.sessionId === mcpSessionId),
      );
      if (match) return true;
    }
    return false;
  }

  // `override` is the tool's explicit `caller_session_id`; it only counts when the
  // scan finds nothing, so a model can't name another Session to dodge the refusals.
  async function findOwn(override?: string): Promise<Caller | undefined> {
    if (!cachedOwnId) cachedOwnId = await scanOwn();
    if (cachedOwnId) {
      const session = await api.getSession(cachedOwnId);
      return { sessionId: cachedOwnId, depth: depthOf(session.metadata), detected: true };
    }
    if (!override) return undefined;
    const [session, turns] = await Promise.all([api.getSession(override), api.listTurns(override)]);
    // An override only counts for a Session that is mid-Turn, as the caller's is.
    if (!turns.some(isRunning)) return undefined;
    return { sessionId: override, depth: depthOf(session.metadata), detected: false };
  }

  async function authorizeRead(session: Session): Promise<PolicyDecision> {
    const target = await classify(api, session);
    // The caller only matters for a Session holding chat content, so the scan
    // runs only then. No `caller_session_id` here: only a Session the scan found
    // counts as the caller's.
    const caller = target.holdsChat ? await findOwn() : undefined;
    return readRefusal(target, caller) ?? { ok: true };
  }

  async function authorizeJudge(session: Session): Promise<PolicyDecision> {
    return judgeRefusal(await classify(api, session)) ?? { ok: true };
  }

  return { findOwn, authorizeRead, authorizeJudge };
}

// Read-only policy for callers that never write (like the triage server's
// `authorizeJudge`); without `mcpSessionId`, caller detection fails closed.
export function createReadPolicy(api: SessionsApi, mcpSessionId?: string): SessionReadPolicy {
  const { authorizeRead, authorizeJudge } = createReadSide(api, mcpSessionId);
  return { authorizeRead, authorizeJudge };
}

// Creates one full read + write policy for an MCP connection. `gate` is
// required so active-replay checks can never be omitted on write paths.
export function createSessionPolicy(
  api: SessionsApi,
  mcpSessionId: string | undefined,
  gate: WriteGate,
): SessionPolicy {
  const { findOwn, authorizeRead, authorizeJudge } = createReadSide(api, mcpSessionId);

  // Step 1 of the write order: confirm the caller's own Session.
  async function ownOrRefuse(override?: string): Promise<PolicyResult<{ caller: Caller }>> {
    const caller = await findOwn(override);
    if (!caller)
      return refused(
        "can't tell which Session I'm running in, so I can't rule out acting on it",
        "pass caller_session_id (your Session's id)",
      );
    // The detected Session wins over the override (findOwn), so a different id
    // can only be a mistake or an attempt to dodge the own-Session refusals.
    if (override && override !== caller.sessionId)
      return refused(
        `caller_session_id ${override} isn't the Session I'm running in (${caller.sessionId})`,
        "leave caller_session_id out; it's only for when I can't tell",
      );
    return { ok: true, caller };
  }

  // Function overloads give `"fork"` and `"re-run"` separate return types while
  // sharing one implementation body below.
  async function authorizeTurnWrite(
    sessionId: string,
    turnId: string,
    action: "fork",
    callerOverride?: string,
  ): Promise<InPlaceAllowed | ReplayAllowed | Refused>;
  async function authorizeTurnWrite(
    sessionId: string,
    turnId: string,
    action: "re-run",
    callerOverride?: string,
  ): Promise<InPlaceAllowed | Refused>;
  async function authorizeTurnWrite(
    sessionId: string,
    turnId: string,
    action: TurnWriteAction,
    callerOverride?: string,
  ): Promise<InPlaceAllowed | ReplayAllowed | Refused> {
    // 1. Caller's own Session.
    const own = await ownOrRefuse(callerOverride);
    if (!own.ok) return own;
    // 2. Explicit Turn id (never `auto` or `none`).
    const badTurnId = checkTurnId(turnId);
    if (badTurnId) return badTurnId;
    // 3. Target Session and finished source Turn.
    const [session, turns] = await Promise.all([api.getSession(sessionId), api.listTurns(sessionId)]);
    const source = turns.find((t) => t.id === turnId);
    if (!source) return refused(`no Turn ${turnId} in Session ${sessionId}`, "get_turn for the ids");
    const badSource = checkSourceTurn(source);
    if (badSource) return badSource;
    // 4. Target Session policy (and, for in-place writes, the active-replay gate
    // and the target's own Approval gates).
    const target = await classify(api, session);
    if (action === "fork" && target.kind === "chat") {
      const blocked = replayRefusal(target, own.caller) ?? (await gatesRefusal(api, session));
      if (blocked) return blocked;
      return {
        ok: true,
        mode: "replay",
        session,
        turns,
        source,
        replayTags: (experiment) => buildReplayTags(session.id, source.id, own.caller, experiment),
      };
    }
    const blocked = inPlaceRefusal(
      target,
      IN_PLACE_LABEL[action],
      own.caller,
      turns.some(isRunning),
      turns.some(isPaused),
    );
    if (blocked) return blocked;
    // Between two replayed Turns nothing is running, but the replay is about to
    // chain its next Turn, so an in-place write would end up beside it.
    if (gate.isReplaying(session.id))
      return refused(
        `Session ${session.id} is still replaying`,
        "wait until its `replay` tag is done, or cancel_session it first",
      );
    return (await gatesRefusal(api, session)) ?? { ok: true, mode: "in-place", session, turns, source };
  }

  async function authorizeCancel(
    sessionId: string,
    callerOverride?: string,
  ): Promise<PolicyResult<{ session: Session }>> {
    const own = await ownOrRefuse(callerOverride);
    if (!own.ok) return own;
    const session = await api.getSession(sessionId);
    // A cancel only ever acts on a running Session, and reads no Turn list so a
    // runaway Experiment Session past MAX_TURNS can still be stopped.
    const blocked = inPlaceRefusal(await classify(api, session), "cancel", own.caller, true, false);
    if (blocked) return blocked;
    return { ok: true, session };
  }

  return { authorizeRead, authorizeJudge, authorizeTurnWrite, authorizeCancel };
}

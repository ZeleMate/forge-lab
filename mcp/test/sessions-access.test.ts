// The Session access and write policy at its public interface (access.ts):
// caller detection (`mcp.initialize` timing, caching, overrides), origin chains
// and malformed tags, free-read and triage-judge rules, Turn write checks
// (steps 1 to 4 plus WriteGate's active-replay check), and cancel authorization.
// The MCP-level tests (sessions-refusals, sessions-tools, write-gate,
// triage-tools) stay the end-to-end net.
import { describe, expect, test } from "bun:test";
import { PORTS } from "@forge-lab/lib/ports";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  createReadPolicy,
  createSessionPolicy,
  isExperiment,
  mayHoldChat,
  type PolicyDecision,
} from "../src/sessions/access";
import { type AgentSpec, type Metadata, type SessionEvent, TooManyTurnsError } from "../src/sessions/api";
import { WriteGate } from "../src/sessions/write-gate";
import { FakeSessionsApi } from "./sessions-fake";

// The model message that asked for the tool call: persisted before the call runs.
const modelMessage = (turnId: string) =>
  ({ type: "model.message", id: `${turnId}-mm`, createdAt: "2026-11-30T10:00:00.000Z" }) as SessionEvent;

function refusalText(r: CallToolResult): string {
  return r.content[0]?.type === "text" ? r.content[0].text : "";
}

function expectRefused(decision: PolicyDecision, pattern: RegExp) {
  expect(decision.ok).toBe(false);
  if (decision.ok) throw new Error("expected refusal");
  expect(decision.refusal.isError).toBe(true);
  expect(refusalText(decision.refusal)).toMatch(pattern);
}

// A world with every Session shape the policy distinguishes, plus a detected
// caller (`own`, with `mcp.initialize` for `"conn"`).
function world(opts: { ownTags?: Metadata; connected?: boolean } = {}) {
  const fake = new FakeSessionsApi();
  const gate = new WriteGate();

  fake.addSession("chat");
  fake.addTurn("chat", "c1");
  fake.addTurn("chat", "c2");

  fake.addSession("deep-chat", { metadata: { depth: "2" } });
  fake.addTurn("deep-chat", "dc1");

  fake.addSession("exp", { metadata: { experiment: "x", depth: "1" }, inline: true });
  fake.addTurn("exp", "e1");

  fake.addSession("deep", { metadata: { experiment: "x", depth: "2" }, inline: true });
  fake.addTurn("deep", "d1");

  fake.addSession("odd-depth", { metadata: { experiment: "x", depth: "one" }, inline: true });
  fake.addTurn("odd-depth", "od1");

  fake.addSession("two-digit-depth", { metadata: { experiment: "x", depth: "12" }, inline: true });
  fake.addTurn("two-digit-depth", "td1");

  fake.addSession("blank-depth", { metadata: { experiment: "x", depth: "" }, inline: true });
  fake.addTurn("blank-depth", "bd1");

  fake.addSession("replay", { metadata: { experiment: "x", depth: "1", origin: "chat:c1" }, inline: true });
  fake.addTurn("replay", "r1");

  fake.addSession("orphan", { metadata: { experiment: "x", depth: "1", origin: "gone:t1" }, inline: true });
  fake.addTurn("orphan", "or1");

  fake.addSession("blank-origin", { metadata: { experiment: "x", depth: "1", origin: "" }, inline: true });
  fake.addTurn("blank-origin", "bo1");

  // Names a readable Experiment Session before its extra colon, but the codec reads it as malformed.
  fake.addSession("bad-origin", { metadata: { experiment: "x", depth: "1", origin: "exp:e1:extra" }, inline: true });
  fake.addTurn("bad-origin", "bad1");

  fake.addSession("fork", { metadata: { experiment: "x", depth: "1", origin: "exp:e1" }, inline: true });
  fake.addTurn("fork", "f1");

  // Origin chains: a fork of a Replay still holds the chat; a fork of a fork of
  // an Experiment Session doesn't; a loop never reaches a root, so it counts as a chat.
  fake.addSession("replay-fork", { metadata: { experiment: "x", depth: "2", origin: "replay:r1" }, inline: true });
  fake.addTurn("replay-fork", "rf1");

  fake.addSession("fork-fork", { metadata: { experiment: "x", depth: "2", origin: "fork:f1" }, inline: true });
  fake.addTurn("fork-fork", "ff1");

  fake.addSession("loop-a", { metadata: { experiment: "x", depth: "1", origin: "loop-b:t1" }, inline: true });
  fake.addTurn("loop-a", "la1");
  fake.addSession("loop-b", { metadata: { experiment: "x", depth: "1", origin: "loop-a:t1" }, inline: true });
  fake.addTurn("loop-b", "lb1");

  const ownTags = opts.ownTags ?? {};
  fake.addSession("own", { metadata: ownTags, inline: Object.keys(ownTags).length > 0 });
  fake.addTurn("own", "o1");
  if (opts.connected ?? true) fake.addMcpInitialize("o1", "conn");
  fake.addTurn("own", "o2", { status: "running" });

  const policy = createSessionPolicy(fake, "conn", gate);
  return { fake, gate, policy };
}

// When the own-Session scan can see its `mcp.initialize` (#131). TrueForge
// persists that event at Turn start only for servers with something preloaded.
// A fully deferred server is first connected by the tool call itself, and its
// event lands only after that call returns (`AgentThread.ts:1343-1366@235518c`),
// so the call can't find itself.
describe("caller detection", () => {
  test("misses on the first call to a deferred server, doesn't cache the miss, then detects once the event lands", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "o1", { status: "running" });
    fake.addEvent("o1", modelMessage("o1"));
    const policy = createReadPolicy(fake, "conn");

    // During the first call: no `mcp.initialize` names this connection yet.
    expectRefused(await policy.authorizeRead(await fake.getSession("own")), /is the user's chat/);

    // TrueForge persists it after the call returns; the miss wasn't cached.
    fake.addMcpInitialize("o1", "conn");
    expect(await policy.authorizeRead(await fake.getSession("own"))).toEqual({ ok: true });
  });

  test("detects on the first call when initialized at Turn start, and caches the Session id", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "o1", { status: "running" });
    fake.addMcpInitialize("o1", "conn"); // right after `turn.created`, as a preloaded server's is
    fake.addEvent("o1", modelMessage("o1"));
    const policy = createReadPolicy(fake, "conn");
    const own = await fake.getSession("own");

    expect(await policy.authorizeRead(own)).toEqual({ ok: true });
    const scansAfterFirst = fake.calls.filter((c) => c.method === "listSessions").length;
    expect(scansAfterFirst).toBe(1);

    // Second call reuses the cached Session id without scanning listSessions again.
    expect(await policy.authorizeRead(own)).toEqual({ ok: true });
    expect(fake.calls.filter((c) => c.method === "listSessions")).toHaveLength(1);
  });

  test("detects its Session when a paused Turn resumes: the same Turn, with its own mcp.initialize", async () => {
    // Since 0.185 the answer resumes the paused Turn itself, so the event that
    // named this connection is on the Turn that's running again.
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "p1", { status: "running" });
    fake.addMcpInitialize("p1", "conn");
    fake.addEvent("p1", {
      type: "user.tool_approval",
      id: "p1-answer",
      createdAt: "x",
      threadId: "main",
      toolCallId: "call-0",
      approval: { status: "allow" },
    });
    const policy = createReadPolicy(fake, "conn");

    expect(await policy.authorizeRead(await fake.getSession("own"))).toEqual({ ok: true });
  });

  test("a paused Session isn't the caller: nothing in it is running a tool", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "p1", { status: "paused" });
    fake.addMcpInitialize("p1", "conn");
    const policy = createReadPolicy(fake, "conn");

    expectRefused(await policy.authorizeRead(await fake.getSession("own")), /is the user's chat/);
  });

  test("skips an oversized Session during caller scan so the real caller is still detected", async () => {
    const { fake, policy } = world();
    fake.addSession("huge"); // most recently updated, so scanned before `own`
    const listTurns = fake.listTurns.bind(fake);
    fake.listTurns = async (id) => {
      if (id === "huge") throw new TooManyTurnsError(id);
      return listTurns(id);
    };

    expect(await policy.authorizeRead(await fake.getSession("own"))).toEqual({ ok: true });
  });

  test("refuses writes when caller is unknown, idle, or contradicts the detected Session", async () => {
    const unknown = world({ connected: false });
    expectRefused(await unknown.policy.authorizeTurnWrite("exp", "e1", "fork"), /can't tell which Session/);
    expectRefused(await unknown.policy.authorizeCancel("exp"), /can't tell which Session/);

    // Idle or paused overrides (no running Turn) are ignored, so caller stays unknown.
    unknown.fake.addSession("idle");
    unknown.fake.addTurn("idle", "i1");
    expectRefused(await unknown.policy.authorizeTurnWrite("exp", "e1", "fork", "idle"), /can't tell which Session/);
    unknown.fake.addSession("paused-caller");
    unknown.fake.addTurn("paused-caller", "pc1", { status: "paused" });
    expectRefused(
      await unknown.policy.authorizeTurnWrite("exp", "e1", "fork", "paused-caller"),
      /can't tell which Session/,
    );

    // Contradicting override against a detected caller is refused; matching override is allowed.
    const detected = world();
    expectRefused(
      await detected.policy.authorizeTurnWrite("exp", "e1", "fork", "chat"),
      /caller_session_id chat isn't the Session I'm running in \(own\)/,
    );
    expectRefused(
      await detected.policy.authorizeCancel("exp", "chat"),
      /caller_session_id chat isn't the Session I'm running in \(own\)/,
    );
    expect((await detected.policy.authorizeTurnWrite("exp", "e1", "fork", "own")).ok).toBe(true);
  });
});

describe("origin chains, pure helpers, and lookup discipline", () => {
  const { fake, policy } = world();

  test.each([
    ["chat", true, /^refused: Session chat is the user's chat, and its events aren't sent to the triage judge/],
    ["exp", false, undefined],
    ["fork", false, undefined], // a fork of an Experiment Session holds no chat
    [
      "replay",
      true,
      /^refused: Session replay replays the user's chat \(origin chat:c1\), and its events aren't sent to the triage judge/,
    ],
    ["orphan", true, /replays the user's chat \(origin gone:t1\)/],
    ["blank-origin", true, /replays the user's chat/],
    ["bad-origin", true, /replays the user's chat/], // malformed origin fails closed without lookup
    ["replay-fork", true, /replays the user's chat \(origin replay:r1\)/], // reaches a Chat Session 2 hops back
    ["fork-fork", false, undefined], // reaches an originless Experiment Session 2 hops back
    ["loop-a", true, /replays the user's chat \(origin loop-b:t1\)/], // cycle hits hop cap and fails closed
  ] as const)("%s (holds chat: %p)", async (id, holdsChat, judgePattern) => {
    const session = await fake.getSession(id);
    const judge = await policy.authorizeJudge(session);
    const read = await policy.authorizeRead(session);
    if (judgePattern === undefined) {
      expect(judge).toEqual({ ok: true });
      expect(read).toEqual({ ok: true });
    } else {
      expectRefused(judge, judgePattern);
      expectRefused(read, /messages are read only with the user's Approval/);
    }
    // mayHoldChat uses tags only, so it must cover every Session that holds a chat (#122).
    if (holdsChat) expect(mayHoldChat(session)).toBe(true);
  });

  test("a Chat Session or originless Experiment Session does no extra getSession lookups, and free reads skip caller scan", async () => {
    const { fake: f, policy: p } = world();
    const chat = await f.getSession("chat");
    const exp = await f.getSession("exp");
    const before = f.calls.length;

    await p.authorizeJudge(chat);
    await p.authorizeJudge(exp);
    await p.authorizeRead(exp);

    expect(f.calls.slice(before)).toEqual([]);
  });

  test("isExperiment and mayHoldChat inspect tags without lookups", async () => {
    const { fake: f } = world();
    const chat = await f.getSession("chat");
    const exp = await f.getSession("exp");
    const fork = await f.getSession("fork");

    expect(isExperiment(chat)).toBe(false);
    expect(isExperiment(exp)).toBe(true);
    expect(isExperiment(fork)).toBe(true);
    // An Experiment Session without an origin keeps its title; a fork of one is hidden to be safe.
    expect(mayHoldChat(chat)).toBe(true);
    expect(mayHoldChat(exp)).toBe(false);
    expect(mayHoldChat(fork)).toBe(true);
  });
});

describe("authorizeRead", () => {
  test("refuses another Chat Session and Replays with the exact Approval hint", async () => {
    const { fake, policy } = world();
    expectRefused(
      await policy.authorizeRead(await fake.getSession("chat")),
      /^refused: Session chat is the user's chat, and its messages are read only with the user's Approval\. Try: get_chat_turn or list_chat_events, which ask the user first$/,
    );
    expectRefused(
      await policy.authorizeRead(await fake.getSession("replay")),
      /^refused: Session replay replays the user's chat \(origin chat:c1\), and its messages are read only/,
    );
  });

  test("allows the caller's own Chat Session only when detected, never without detection", async () => {
    const detected = world();
    expect(await detected.policy.authorizeRead(await detected.fake.getSession("own"))).toEqual({ ok: true });

    const undetected = world({ connected: false });
    expectRefused(await undetected.policy.authorizeRead(await undetected.fake.getSession("own")), /is the user's chat/);

    // A stateless read policy (no mcpSessionId) fails closed on Chat Sessions.
    const stateless = createReadPolicy(detected.fake);
    expectRefused(await stateless.authorizeRead(await detected.fake.getSession("own")), /is the user's chat/);
  });

  test("allows deep and originless Experiment Sessions", async () => {
    const { fake, policy } = world();
    expect(await policy.authorizeRead(await fake.getSession("deep"))).toEqual({ ok: true });
    expect(await policy.authorizeRead(await fake.getSession("exp"))).toEqual({ ok: true });
  });
});

describe("authorizeJudge", () => {
  test("works on a stateless read policy (no mcpSessionId or gate) and refuses even the caller's own chat", async () => {
    const { fake } = world();
    const stateless = createReadPolicy(fake);
    expectRefused(
      await stateless.authorizeJudge(await fake.getSession("own")),
      /^refused: Session own is the user's chat, and its events aren't sent to the triage judge\. Try: use list_events and read the events yourself$/,
    );
    expect(await stateless.authorizeJudge(await fake.getSession("exp"))).toEqual({ ok: true });
    expect(await stateless.authorizeJudge(await fake.getSession("fork"))).toEqual({ ok: true });
  });
});

describe("authorizeTurnWrite", () => {
  test("step 2: refuses `auto` and `none` Turn ids for fork and re-run", async () => {
    const { policy } = world();
    for (const turnId of ["auto", "none"]) {
      const pattern = new RegExp(`^refused: \`${turnId}\` isn't allowed: every write names an explicit Turn id`);
      expectRefused(await policy.authorizeTurnWrite("exp", turnId, "fork"), pattern);
      expectRefused(await policy.authorizeTurnWrite("exp", turnId, "re-run"), pattern);
    }
  });

  test("step 3: refuses missing, running, paused, and pre-0.185 Approval-waiting source Turns", async () => {
    const { fake, policy } = world();
    fake.addTurn("exp", "e-running", { status: "running" });
    fake.addTurn("exp", "e-paused", { status: "paused", pending: 1 });
    fake.addTurn("exp", "e-legacy", { requiredActions: 2 });

    expectRefused(await policy.authorizeTurnWrite("exp", "missing", "fork"), /no Turn missing in Session exp/);
    expectRefused(await policy.authorizeTurnWrite("exp", "e-running", "fork"), /Turn e-running is still running/);
    expectRefused(
      await policy.authorizeTurnWrite("exp", "e-paused", "re-run"),
      /Turn e-paused is paused, waiting on an Approval or answer/,
    );
    expectRefused(
      await policy.authorizeTurnWrite("exp", "e-legacy", "fork"),
      /Turn e-legacy is waiting on an Approval or answer \(2 pending, from before TrueForge 0\.185\)/,
    );
  });

  test("step 4 (in-place): enforces kind, own-Session, depth, malformed depth, paused, running, and active replay in order", async () => {
    // Re-running a Chat Session is refused by kind first (even if it's the caller's own chat).
    const base = world();
    expectRefused(
      await base.policy.authorizeTurnWrite("chat", "c1", "re-run"),
      /^refused: Session chat is not an Experiment Session, so it's read-only\. Try: fork_turn from it instead/,
    );
    expectRefused(
      await base.policy.authorizeTurnWrite("own", "o1", "re-run"),
      /^refused: Session own is not an Experiment Session, so it's read-only/,
    );

    // Own Experiment Session is refused for both fork and re-run.
    const selfExp = world({ ownTags: { experiment: "self", depth: "0" } });
    expectRefused(
      await selfExp.policy.authorizeTurnWrite("own", "o1", "fork"),
      /^refused: a fork in place in my own Session would move its tip off this Turn\. Try: use another Experiment Session$/,
    );
    expectRefused(
      await selfExp.policy.authorizeTurnWrite("own", "o1", "re-run"),
      /^refused: a re-run in my own Session would move its tip off this Turn\. Try: use another Experiment Session$/,
    );

    // Depth 2 and malformed depths (non-digit, two digits, blank) are refused with the raw tag.
    expectRefused(
      await base.policy.authorizeTurnWrite("deep", "d1", "re-run"),
      /^refused: Session deep is at depth 2; writes stop at depth 2/,
    );
    expectRefused(
      await base.policy.authorizeTurnWrite("odd-depth", "od1", "fork"),
      /^refused: Session odd-depth is at depth one; writes stop at depth 2/,
    );
    expectRefused(
      await base.policy.authorizeTurnWrite("two-digit-depth", "td1", "fork"),
      /^refused: Session two-digit-depth is at depth 12; writes stop at depth 2/,
    );
    expectRefused(
      await base.policy.authorizeTurnWrite("blank-depth", "bd1", "fork"),
      /^refused: Session blank-depth is at depth ; writes stop at depth 2/,
    );

    // A paused Turn on the target blocks in-place writes even for an unverified caller.
    const unverified = world({ connected: false });
    unverified.fake.addTurn("exp", "e-paused", { status: "paused", pending: 1 });
    expectRefused(
      await unverified.policy.authorizeTurnWrite("exp", "e1", "fork", "own"),
      /^refused: Session exp has a paused Turn waiting on the user; a fork in place would leave it where cancel_session can't reach/,
    );

    // A running Turn on the target: unverified caller gets `could be mine`, verified gets `run alongside it`.
    const busyUnverified = world({ connected: false });
    busyUnverified.fake.addTurn("exp", "e-run", { status: "running" });
    expectRefused(
      await busyUnverified.policy.authorizeTurnWrite("exp", "e1", "fork", "own"),
      /^refused: I couldn't confirm which Session I'm in, and Session exp has a running Turn that could be mine\. Try: wait until it finishes/,
    );
    const busyVerified = world();
    busyVerified.fake.addTurn("exp", "e-run", { status: "running" });
    expectRefused(
      await busyVerified.policy.authorizeTurnWrite("exp", "e1", "fork"),
      /^refused: Session exp has a running Turn; a fork in place would run alongside it and leave it where cancel_session can't reach/,
    );
    expectRefused(
      await busyVerified.policy.authorizeTurnWrite("exp", "e1", "re-run"),
      /a re-run would run alongside it/,
    );

    // A Session that WriteGate says is actively replaying refuses fork and re-run until trackReplay ends.
    const done = Promise.withResolvers<void>();
    const active = base.gate.trackReplay("replay", () => done.promise);
    expectRefused(await base.policy.authorizeTurnWrite("replay", "r1", "fork"), /Session replay is still replaying/);
    expectRefused(await base.policy.authorizeTurnWrite("replay", "r1", "re-run"), /Session replay is still replaying/);
    done.resolve();
    await active;
    const afterEnd = await base.policy.authorizeTurnWrite("replay", "r1", "fork");
    expect(afterEnd.ok).toBe(true);
    if (afterEnd.ok) expect(afterEnd.mode).toBe("in-place");
  });

  test("step 4 (in-place): allows idle Experiment Sessions and Replays, including for an unverified caller", async () => {
    const verified = world();
    const forked = await verified.policy.authorizeTurnWrite("exp", "e1", "fork");
    expect(forked.ok).toBe(true);
    if (forked.ok) {
      expect(forked.mode).toBe("in-place");
      expect(forked.session.id).toBe("exp");
      expect(forked.source.id).toBe("e1");
    }

    const rerun = await verified.policy.authorizeTurnWrite("replay", "r1", "re-run");
    expect(rerun.ok).toBe(true);
    if (rerun.ok) expect(rerun.mode).toBe("in-place");

    // An unverified caller can still re-run an idle Experiment Session.
    const unverified = world({ connected: false });
    const allowed = await unverified.policy.authorizeTurnWrite("exp", "e1", "re-run", "own");
    expect(allowed.ok).toBe(true);
  });

  test("step 4 (replay): forks a Chat Session into a Replay one level below the caller, and checks depth", async () => {
    const { fake, policy } = world();
    const auth = await policy.authorizeTurnWrite("chat", "c2", "fork");
    expect(auth.ok).toBe(true);
    if (!auth.ok || auth.mode !== "replay") throw new Error("expected replay mode");
    expect(auth.session.id).toBe("chat");
    expect(auth.source.id).toBe("c2");

    const tags = auth.replayTags("compaction-trigger");
    expect(tags).toEqual({ experiment: "compaction-trigger", depth: "1", origin: "chat:c2" });
    // A Session carrying those tags is classified back as a Replay by read and judge checks.
    fake.addSession("made", { metadata: tags, inline: true });
    const made = await fake.getSession("made");
    expectRefused(await policy.authorizeRead(made), /replays the user's chat \(origin chat:c2\)/);
    expectRefused(await policy.authorizeJudge(made), /replays the user's chat \(origin chat:c2\)/);

    // Forking the caller's own Chat Session is also allowed (it opens a new Replay, never touches the chat).
    const ownChat = await policy.authorizeTurnWrite("own", "o1", "fork");
    expect(ownChat.ok && ownChat.mode === "replay").toBe(true);

    // A Chat Session tagged at depth 2 is refused.
    expectRefused(
      await policy.authorizeTurnWrite("deep-chat", "dc1", "fork"),
      /^refused: Session deep-chat is at depth 2; writes stop at depth 2\. Try: fork from a Session at depth 0 or 1$/,
    );

    // A depth-1 caller would produce depth 2, so replay is refused.
    const depthOne = world({ ownTags: { experiment: "nested", depth: "1" } });
    expectRefused(
      await depthOne.policy.authorizeTurnWrite("chat", "c2", "fork"),
      /^refused: I'm running at depth 1, so a new Experiment Session would be depth 2; writes stop at depth 2\. Try: fork from inside the user's chat or a depth-0 Session$/,
    );

    // An unverified caller counts as depth 1, so replay is refused.
    const unverified = world({ connected: false });
    expectRefused(
      await unverified.policy.authorizeTurnWrite("chat", "c2", "fork", "own"),
      /^refused: I'm running at depth 1 \(assumed, since I couldn't confirm my Session\), so a new Experiment Session would be depth 2/,
    );
  });
});

// One approved fork must not start a Turn that reads the user's chats unasked.
describe("the target's own Approval gates", () => {
  const FULL = ["@write", "@destructive", "get_chat_turn", "list_chat_events"];
  type Attachments = NonNullable<AgentSpec["mcpServers"]>;

  function targetWith(mcpServers: Attachments) {
    const w = world();
    w.fake.addSession("target", { metadata: { experiment: "x", depth: "0" }, inline: true, mcpServers });
    w.fake.addTurn("target", "t1");
    return w;
  }
  const attach = (name: string, gates: string[] | undefined): Attachments => [
    { name, enableTools: ["@all"], ...(gates ? { requireApprovalForTools: gates } : {}) },
  ];

  const weak: (string[] | undefined)[] = [
    undefined, // TrueForge's default, which gates writes but not the chat reads
    [],
    ["@write"],
    ["@destructive"],
    ["@write", "@destructive"],
    // Each of the four missing in turn.
    ...FULL.map((gate) => FULL.filter((g) => g !== gate)),
  ];
  for (const gates of weak)
    test(`refuses fork and re-run when they are ${JSON.stringify(gates) ?? "unset"}`, async () => {
      const { policy } = targetWith(attach("sessions", gates));
      for (const action of ["fork", "re-run"] as const)
        expectRefused(
          // The overloads take one literal each, so the union is narrowed by hand.
          await (action === "fork"
            ? policy.authorizeTurnWrite("target", "t1", "fork")
            : policy.authorizeTurnWrite("target", "t1", "re-run")),
          /^refused: Session target's spec attaches the sessions server \(as sessions\) without an Approval/,
        );
    });

  for (const gates of [FULL, ["@all"], [...FULL].reverse()])
    test(`allows fork and re-run when they are ${JSON.stringify(gates)}`, async () => {
      const { policy } = targetWith(attach("sessions", gates));
      expect((await policy.authorizeTurnWrite("target", "t1", "fork")).ok).toBe(true);
      expect((await policy.authorizeTurnWrite("target", "t1", "re-run")).ok).toBe(true);
    });

  for (const url of [
    `http://127.0.0.1:${PORTS.mcp}/mcp/sessions`,
    `http://localhost:${PORTS.mcp}/mcp/sessions/`,
    `http://127.1:${PORTS.mcp}/mcp/sessions?x=1`,
  ])
    test(`knows the sessions server under another name by its address, ${url}`, async () => {
      const { fake, policy } = targetWith(attach("history", ["@write", "@destructive"]));
      fake.mcpServers.push({ name: "history", url });
      expectRefused(await policy.authorizeTurnWrite("target", "t1", "fork"), /\(as history\) without an Approval/);
    });

  test("a second, weaker attachment is refused next to a gated one", async () => {
    const { fake, policy } = targetWith([...attach("sessions", FULL), ...attach("history", [])]);
    fake.mcpServers.push({ name: "history", url: `http://127.0.0.1:${PORTS.mcp}/mcp/sessions` });
    expectRefused(await policy.authorizeTurnWrite("target", "t1", "fork"), /as history/);
  });

  test("refuses an under-gated server whose name isn't registered, and allows a gated one", async () => {
    const ungated = targetWith([...attach("source", []), ...attach("gone", ["@write", "@destructive"])]);
    for (const write of [
      ungated.policy.authorizeTurnWrite("target", "t1", "fork"),
      ungated.policy.authorizeTurnWrite("target", "t1", "re-run"),
    ])
      expectRefused(await write, /attaches an MCP server that isn't registered \(gone\) without an Approval/);
    const gated = targetWith(attach("gone", FULL));
    expect((await gated.policy.authorizeTurnWrite("target", "t1", "fork")).ok).toBe(true);
  });

  test("other servers need no chat-read gates", async () => {
    const { policy } = targetWith([...attach("source", []), ...attach("triage", undefined)]);
    expect((await policy.authorizeTurnWrite("target", "t1", "fork")).ok).toBe(true);
  });

  test("a Session on a named Agent is judged by that Agent's spec", async () => {
    const { fake, policy } = world();
    fake.addSession("named", { metadata: { experiment: "x", depth: "0" } });
    fake.addTurn("named", "n1");
    expect((await policy.authorizeTurnWrite("named", "n1", "fork")).ok).toBe(true);
    const spec = await fake.getAgentSpec("agent-cartographer");
    fake.getAgentSpec = async () => ({ ...spec, mcpServers: attach("sessions", []) });
    expectRefused(await policy.authorizeTurnWrite("named", "n1", "fork"), /without an Approval/);
  });

  test("a server list that can't be read stops the write", async () => {
    const { fake, policy } = targetWith(attach("history", []));
    fake.listMcpServers = () => Promise.reject(new Error("down"));
    await expect(policy.authorizeTurnWrite("target", "t1", "fork")).rejects.toThrow("down");
  });

  test("refuses forking a Chat Session whose spec has weak sessions gates", async () => {
    const { fake, policy } = world();
    const spec = await fake.getAgentSpec("agent-cartographer");
    fake.getAgentSpec = async () => ({ ...spec, mcpServers: attach("sessions", ["@write"]) });
    expectRefused(await policy.authorizeTurnWrite("chat", "c2", "fork"), /without an Approval/);
  });

  test("cancelling such a Session still works, since it starts nothing", async () => {
    const { policy } = targetWith(attach("sessions", []));
    expect((await policy.authorizeCancel("target")).ok).toBe(true);
  });
});

describe("authorizeCancel", () => {
  test("refuses chats, own Session, depth 2, malformed depth, and unverified callers", async () => {
    const base = world();
    expectRefused(
      await base.policy.authorizeCancel("chat"),
      /^refused: Session chat is not an Experiment Session, so it's read-only\. Try: the user can stop it in the UI$/,
    );
    expectRefused(await base.policy.authorizeCancel("deep"), /^refused: Session deep is at depth 2/);
    expectRefused(await base.policy.authorizeCancel("odd-depth"), /^refused: Session odd-depth is at depth one;/);

    const selfExp = world({ ownTags: { experiment: "self", depth: "0" } });
    expectRefused(
      await selfExp.policy.authorizeCancel("own"),
      /^refused: cancelling my own Session would end this Turn\. Try: the user can stop it in the UI$/,
    );

    const unverified = world({ connected: false });
    expectRefused(
      await unverified.policy.authorizeCancel("exp", "own"),
      /^refused: I couldn't confirm which Session I'm in, and Session exp has a running Turn that could be mine\. Try: the user can stop it in the UI$/,
    );
  });

  test("allows a verified caller on Experiment Sessions and active Replays without reading the target's Turn list", async () => {
    const { fake, gate, policy } = world();
    // Warm the caller cache first so we only observe calls made for the target.
    expect(await policy.authorizeRead(await fake.getSession("own"))).toEqual({ ok: true });
    const done = Promise.withResolvers<void>();
    const active = gate.trackReplay("replay", () => done.promise);
    const before = fake.calls.length;

    const auth = await policy.authorizeCancel("replay");
    expect(auth.ok).toBe(true);
    if (auth.ok) expect(auth.session.id).toBe("replay");
    // Cancel must not call listTurns on the target (a runaway Session past MAX_TURNS must still be stoppable).
    const targetCalls = fake.calls.slice(before).filter((c) => c.args[0] === "replay");
    expect(targetCalls.map((c) => c.method)).toEqual(["getSession"]);
    done.resolve();
    await active;
  });
});

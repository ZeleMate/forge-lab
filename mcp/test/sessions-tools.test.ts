// The sessions tools' working paths (#56), against the fake TrueForge: the
// reads' projections, wait_turn on the fake clock, and what each write sends.
import { beforeAll, describe, expect, test } from "bun:test";
import { serialization } from "@truefoundry/trueforge-sdk";
import { collectTurns, MAX_TURNS, type SessionEvent, TooManyTurnsError, type Turn } from "../src/sessions/api";
import type { SourceSnapshot } from "../src/source/snapshot";
import { call, connect, fakeClock, fixtureCopy, fixtureSnapshot, testDeps } from "./helpers";
import { FakeSessionsApi, MODEL_NAME, SPEC } from "./sessions-fake";

let source: SourceSnapshot;
beforeAll(() => {
  source = fixtureSnapshot(fixtureCopy().root);
});

async function setup() {
  const fake = new FakeSessionsApi();
  const clock = fakeClock();
  const tasks: Promise<void>[] = [];
  const { client, mcpSessionId } = await connect(
    testDeps(source, { api: fake, clock, spawn: (t) => tasks.push(t) }),
    "sessions",
  );
  fake.addSession("chat");
  fake.addTurn("chat", "c1", { text: "how does compaction fire?", costUsd: 0.02 });
  fake.addTurn("chat", "c2", { text: "show me the trigger", costUsd: 0.03 });
  fake.addSession("exp", { metadata: { experiment: "compaction", depth: "0" }, inline: true });
  fake.addTurn("exp", "e1");
  fake.addTurn("exp", "e2", { previous: "e1" });
  fake.addSession("own");
  fake.addTurn("own", "o1");
  fake.addMcpInitialize("o1", mcpSessionId ?? "");
  fake.addTurn("own", "o2", { status: "running" });
  return { fake, clock, client, tasks };
}

describe("reads", () => {
  test("list_sessions filters by experiment tag and labels Experiment Sessions", async () => {
    const { client } = await setup();
    const r = await call(client, "list_sessions", { experiment: "compaction" });
    expect(r.isError).toBe(false);
    expect(r.data.provenance).toBe("observed");
    expect(r.data.sessions.map((s: { citation: { session_id: string } }) => s.citation.session_id)).toEqual(["exp"]);
    expect(r.data.sessions[0]).toMatchObject({ agent: "inline", experiment: true });
  });

  test("list_sessions refuses an unknown Agent name", async () => {
    const { client } = await setup();
    const r = await call(client, "list_sessions", { agent_name: "nobody" });
    expect(r.isError).toBe(true);
  });

  test("get_chat_turn shows the newest Turn by default, and every Turn newest first", async () => {
    const { client } = await setup();
    const r = await call(client, "get_chat_turn", { session_id: "chat" });
    expect(r.data.turn.citation).toEqual({ session_id: "chat", turn_id: "c2" });
    expect(r.data.turn.input).toBe("show me the trigger");
    expect(r.data.turns.map((t: { citation: { turn_id: string } }) => t.citation.turn_id)).toEqual(["c2", "c1"]);
  });

  test("list_events cites every event and filters by type", async () => {
    const { client } = await setup();
    const r = await call(client, "list_events", { session_id: "own", turn_id: "o1", types: ["mcp.initialize"] });
    expect(r.data.events).toEqual([
      expect.objectContaining({
        type: "mcp.initialize",
        citation: { session_id: "own", turn_id: "o1", event_id: "o1-mcp" },
        servers: ["source", "sessions"],
      }),
    ]);
  });

  test("following next_cursor visits every event, even when max_chars cuts each page", async () => {
    const { fake, client } = await setup();
    const ids = ["e1-created"];
    for (let i = 0; i < 40; i++) {
      ids.push(`big-${i}`);
      // `noise` is filtered out below, so a row's place on the page isn't its place in the list.
      for (const id of [`noise-${i}`, `big-${i}`])
        fake.addEvent("e1", {
          type: id.startsWith("big") ? "tool.response" : "thread.done",
          id,
          createdAt: "2026-11-01T10:00:00.000Z",
          threadId: "main",
          toolCallId: "call",
          content: "x".repeat(400),
        } as unknown as SessionEvent);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await call(client, "list_events", {
        session_id: "exp",
        turn_id: "e1",
        types: ["turn.created", "tool.response"],
        max_chars: 2_000,
        ...(cursor ? { cursor } : {}),
      });
      expect(r.text.length).toBeLessThanOrEqual(2_000);
      seen.push(...r.data.events.map((e: { citation: { event_id: string } }) => e.citation.event_id));
      cursor = r.data.next_cursor;
    } while (cursor);
    expect(seen).toEqual(ids);
  });

  test("list_events says so when not even one event fits, instead of an empty page", async () => {
    const { fake, client } = await setup();
    fake.addEvent("e1", {
      type: "tool.response",
      id: "big",
      createdAt: "x",
      threadId: "main",
      toolCallId: "call",
      content: "x".repeat(2_000),
    } as unknown as SessionEvent);
    const args = { session_id: "exp", turn_id: "e1", types: ["tool.response"], excerpt_chars: 2_000, max_chars: 500 };
    const r = await call(client, "list_events", args);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not even one of the events fits in 500 characters/);
  });

  test("following next_cursor visits every Session, even when max_chars cuts each page", async () => {
    const { fake, client } = await setup();
    for (let i = 0; i < 12; i++) fake.addSession(`s${i}`, { metadata: { experiment: "many", depth: "0" } });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const args = { experiment: "many", max_chars: 1_000, ...(cursor ? { cursor } : {}) };
      const r = await call(client, "list_sessions", args);
      seen.push(...r.data.sessions.map((s: { citation: { session_id: string } }) => s.citation.session_id));
      cursor = r.data.next_cursor;
    } while (cursor);
    expect(seen.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `s${i}`).sort());
  });

  test("get_turn reads an Experiment Session without asking", async () => {
    const { client } = await setup();
    const r = await call(client, "get_turn", { session_id: "exp" });
    expect(r.isError).toBe(false);
    expect(r.data.turn.citation).toEqual({ session_id: "exp", turn_id: "e2" });
  });

  // The user's other chats need an Approval; the Session the tools run in is
  // already in the model's context, so reading it reveals nothing new.
  for (const [tool, args] of [
    ["get_turn", { session_id: "chat" }],
    ["list_events", { session_id: "chat", turn_id: "c1" }],
  ] as const) {
    test(`${tool} refuses the user's chat and points to the Approval-gated tools`, async () => {
      const { client } = await setup();
      const r = await call(client, tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/the user's chat/);
      expect(r.text).toMatch(/get_chat_turn/);
    });
  }

  // fork_turn's Approval reads as a write, so it mustn't open the chat to free reads.
  test("an Experiment Session that replays a chat is refused like the chat", async () => {
    const { fake, client } = await setup();
    fake.addSession("replay", { metadata: { experiment: "x", depth: "1", origin: "chat:c1" }, inline: true });
    fake.addTurn("replay", "r1", { text: "how does compaction fire?" });
    for (const [tool, args] of [
      ["get_turn", { session_id: "replay" }],
      ["list_events", { session_id: "replay", turn_id: "r1" }],
    ] as const) {
      const r = await call(client, tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/the user's chat/);
    }
  });

  test("a fork of an Experiment Session is read without asking", async () => {
    const { fake, client } = await setup();
    fake.addSession("fork", { metadata: { experiment: "x", depth: "1", origin: "exp:e1" }, inline: true });
    fake.addTurn("fork", "f1");
    const r = await call(client, "get_turn", { session_id: "fork" });
    expect(r.isError).toBe(false);
  });

  test("wait_turn follows the user's chat with status only, never its text", async () => {
    const { client } = await setup();
    const r = await call(client, "wait_turn", { session_id: "chat", turn_id: "c1", timeout_s: 1 });
    expect(r.isError).toBe(false);
    expect(r.data.turn.status).toBe("done");
    expect(JSON.stringify(r.data)).not.toContain("compaction");
    // Not even how long the message was.
    expect(r.data.turn.input).toBe("");
  });

  test("list_chat_events reads the user's chat", async () => {
    const { client } = await setup();
    const r = await call(client, "list_chat_events", { session_id: "chat", turn_id: "c1" });
    expect(r.isError).toBe(false);
    expect(r.data.provenance).toBe("observed");
  });

  test("session_stats takes a running Turn's figures from its events", async () => {
    const { client } = await setup();
    const r = await call(client, "session_stats", { session_id: "own" });
    const [running, done] = r.data.turns;
    expect(running).toMatchObject({ status: "running", metrics_from: "events" });
    expect(done).toMatchObject({ status: "done", metrics_from: "turn" });
  });

  test("session_stats says which Turn's figures stop at its first 500 events", async () => {
    const { fake, client } = await setup();
    // e2 gets 600 events in all (its `turn.created` plus 599 threads): 6 pages, one past the cap.
    for (let i = 0; i < 599; i++)
      fake.addEvent("e2", { type: "thread.created", id: `th-${i}`, createdAt: "x" } as SessionEvent);
    const r = await call(client, "session_stats", { session_id: "exp" });
    const [big, small] = r.data.turns;
    expect(big).toMatchObject({ citation: { turn_id: "e2" }, threads: 499, events_cut: true });
    expect(small.citation.turn_id).toBe("e1");
    expect(small.events_cut).toBeUndefined();
  });
});

// #122: no tool that runs without an Approval returns any text from the user's
// chats. TrueForge titles a Session with its first user message, so a chat's
// title is chat text, and so is a Replay's (it sends the chat's messages again).
describe("chat text stays behind an Approval", () => {
  const SECRET = "the launch codes are 0000";

  async function withChat() {
    const ctx = await setup();
    ctx.fake.addSession("secret");
    ctx.fake.addTurn("secret", "s1", { text: SECRET });
    ctx.fake.addTurn("secret", "s2", { status: "error" });
    ctx.fake.addSession("secret-replay", {
      metadata: { experiment: "probe", depth: "1", origin: "secret:s1" },
      inline: true,
    });
    ctx.fake.addTurn("secret-replay", "sr1", { text: SECRET });
    return ctx;
  }

  test("the fake titles Sessions as TrueForge does, so the leak is real", async () => {
    const { fake } = await withChat();
    expect((await fake.getSession("secret")).title).toBe(SECRET);
    expect((await fake.getSession("secret-replay")).title).toBe(SECRET);
  });

  test("list_sessions hides the titles of chats and Replays, and keeps Experiment Sessions'", async () => {
    const { client } = await withChat();
    const r = await call(client, "list_sessions", { limit: 25 });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain(SECRET);
    const byId = new Map(
      r.data.sessions.map((s: { citation: { session_id: string } }) => [s.citation.session_id, s] as const),
    );
    for (const id of ["secret", "secret-replay", "chat", "own"])
      expect(byId.get(id)).toMatchObject({ title: null, title_hidden: true });
    expect(byId.get("exp")).toMatchObject({ title: "question for e1" });
    expect(byId.get("exp")).not.toHaveProperty("title_hidden");
  });

  for (const [tool, args] of [
    ["session_stats", { session_id: "secret" }],
    ["session_stats", { session_id: "secret-replay" }],
    ["get_turn", { session_id: "secret" }],
    ["get_turn", { session_id: "secret-replay" }],
    ["list_events", { session_id: "secret", turn_id: "s1" }],
    ["list_events", { session_id: "secret-replay", turn_id: "sr1" }],
    ["wait_turn", { session_id: "secret", turn_id: "s1", timeout_s: 1 }],
    ["wait_turn", { session_id: "secret-replay", turn_id: "sr1", timeout_s: 1 }],
  ] as const) {
    test(`${tool} on ${args.session_id} returns none of the chat's text`, async () => {
      const { client } = await withChat();
      const r = await call(client, tool, args);
      expect(r.text).not.toContain(SECRET);
    });
  }

  // An error message or cancel reason is TrueForge's text, but a provider error
  // can quote the request, so a chat's Turn shows its status and nothing more.
  test("wait_turn shows a chat Turn's status without its error detail", async () => {
    const { client } = await withChat();
    const r = await call(client, "wait_turn", { session_id: "secret", turn_id: "s2", timeout_s: 1 });
    expect(r.data.turn.status).toBe("error");
    expect(r.data.turn).not.toHaveProperty("detail");
  });

  test("get_chat_turn, behind its Approval, still shows the title", async () => {
    const { client } = await withChat();
    const r = await call(client, "get_chat_turn", { session_id: "secret" });
    expect(r.data.session.title).toBe(SECRET);
  });
});

describe("wait_turn", () => {
  test("polls every 2 s until the Turn finishes", async () => {
    const { fake, clock, client } = await setup();
    // `own`'s Turn o2 stays running; make the fake finish it on the third read.
    let reads = 0;
    const getTurn = fake.getTurn.bind(fake);
    fake.getTurn = async (s, t) => {
      const turn = await getTurn(s, t);
      reads += 1;
      return reads >= 3
        ? { ...turn, state: { status: "cancelled", completedAt: "x", reason: "client-cancelled" } }
        : turn;
    };
    const r = await call(client, "wait_turn", { session_id: "own", turn_id: "o2", timeout_s: 30 });
    expect(r.data).toMatchObject({ still_running: false, needs_action: false, waited_ms: 4_000 });
    expect(clock.slept).toEqual([2_000, 2_000]);
  });

  test("returns at once with needs_action and what it waits on when the Turn is paused", async () => {
    const { fake, clock, client } = await setup();
    fake.addTurn("exp", "p1", { status: "paused", pending: 2 });
    const r = await call(client, "wait_turn", { session_id: "exp", turn_id: "p1", timeout_s: 60 });
    expect(r.data).toMatchObject({
      still_running: false,
      needs_action: true,
      waited_ms: 0,
      pending: [
        { kind: "approval", tool_call_id: "call-0", thread_id: "main" },
        { kind: "approval", tool_call_id: "call-1", thread_id: "main" },
      ],
      turn: { status: "paused", waiting_on_user: true },
    });
    expect(clock.slept).toEqual([]);
  });

  test("a paused chat Turn says it needs action, but not which calls", async () => {
    const { fake, client } = await setup();
    fake.addTurn("chat", "cp", { status: "paused" });
    const r = await call(client, "wait_turn", { session_id: "chat", turn_id: "cp", timeout_s: 60 });
    expect(r.data).toMatchObject({ needs_action: true });
    expect(r.data.pending).toBeUndefined();
  });

  test("gives up at timeout_s and says still_running", async () => {
    const { clock, client } = await setup();
    const r = await call(client, "wait_turn", { session_id: "own", turn_id: "o2", timeout_s: 5 });
    expect(r.data).toMatchObject({ still_running: true, needs_action: false, waited_ms: 5_000 });
    expect(clock.slept).toEqual([2_000, 2_000, 1_000]);
  });
});

describe("writes", () => {
  test("fork_turn in an Experiment Session forks in place from the named Turn", async () => {
    const { fake, client } = await setup();
    const r = await call(client, "fork_turn", { session_id: "exp", from_turn_id: "e1", message: "try again" });
    expect(r.data).toMatchObject({ mode: "in-place", context: "kept" });
    expect(fake.mutations()).toEqual([
      {
        method: "createTurn",
        args: ["exp", { input: [{ type: "user.message", content: "try again" }], previousTurnId: "e1" }],
      },
    ]);
  });

  // A Replay holds the chat's messages but is an Experiment Session, so writes
  // act on it in place, not by replaying it again. Finding that out reads the
  // Session its `origin` names.
  test("fork_turn and rerun_turn on a Replay act in place", async () => {
    const { fake, client } = await setup();
    fake.addSession("replay", { metadata: { experiment: "x", depth: "1", origin: "chat:c1" }, inline: true });
    fake.addTurn("replay", "r1", { text: "how does compaction fire?" });
    const forked = await call(client, "fork_turn", { session_id: "replay", from_turn_id: "r1", message: "and then?" });
    expect(forked.data).toMatchObject({ mode: "in-place", context: "kept" });
    const rerun = await call(client, "rerun_turn", { session_id: "replay", turn_id: "r1" });
    expect(rerun.data).toMatchObject({ mode: "in-place", context: "kept" });
    expect(fake.mutations().map((c) => [c.method, c.args[0]])).toEqual([
      ["createTurn", "replay"],
      ["createTurn", "replay"],
    ]);
    expect(fake.calls).toContainEqual({ method: "getSession", args: ["chat"] });
  });

  test("fork_turn from the user's chat replays into a new tagged inline Session", async () => {
    const { fake, client, tasks } = await setup();
    const r = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c2",
      message: "and with a lower trigger?",
      experiment: "compaction-trigger",
      estimated_cost_usd: 0.05,
      config_patch: { iteration_limit: 5 },
    });
    expect(r.data).toMatchObject({ mode: "replay", context: "replayed", status: "replaying" });
    const id: string = r.data.citation.session_id;
    await Promise.all(tasks);

    const [created, ...rest] = fake.mutations();
    expect(created?.method).toBe("createSession");
    const body = created?.args[0] as { spec: typeof SPEC; metadata: Record<string, string> };
    // JSON.stringify keeps key order, so this pins the tags' exact bytes on the wire.
    expect(JSON.stringify(body.metadata)).toBe(
      '{"experiment":"compaction-trigger","depth":"1","origin":"chat:c2","replay":"running"}',
    );
    expect(body.spec.config?.iterationLimit).toBe(5);
    // The chat itself is never written to.
    expect(fake.mutations().some((c) => c.args[0] === "chat")).toBe(false);

    // c1, c2, then the new message, each chained on the one before.
    const turns = rest.filter((c) => c.method === "createTurn").map((c) => c.args[1]);
    expect(turns).toEqual([
      { input: [{ type: "user.message", content: "how does compaction fire?" }], previousTurnId: "none" },
      { input: [{ type: "user.message", content: "show me the trigger" }], previousTurnId: `${id}-t1` },
      { input: [{ type: "user.message", content: "and with a lower trigger?" }], previousTurnId: `${id}-t2` },
    ]);
    expect(fake.session(id).metadata.replay).toBe("done");
  });

  test("rerun_turn patches the inline spec, then re-runs the input from the same parent", async () => {
    const { fake, client } = await setup();
    const r = await call(client, "rerun_turn", {
      session_id: "exp",
      turn_id: "e2",
      config_patch: { context_management: { compaction: { trigger: { value: 2_000 } } } },
    });
    expect(r.data).toMatchObject({ mode: "in-place" });
    const [update, create] = fake.mutations();
    expect(update?.method).toBe("updateSession");
    const spec = (update?.args[1] as { spec: typeof SPEC } | undefined)?.spec;
    // Merged, not replaced: the trigger's type survives next to the new value.
    expect(spec?.config?.contextManagement).toEqual({
      compaction: { trigger: { type: "input_tokens", value: 2_000 } },
    });
    expect(spec?.instructions).toBe(SPEC.instructions);
    expect(create?.args[1]).toEqual({
      input: [{ type: "user.message", content: "question for e2" }],
      previousTurnId: "e1",
    });
  });

  test("cancel_session cancels an Experiment Session whose tip is running", async () => {
    const { fake, client } = await setup();
    fake.addTurn("exp", "e3", { status: "running" });
    const r = await call(client, "cancel_session", { session_id: "exp" });
    expect(r.data).toMatchObject({ mode: "cancel", citation: { session_id: "exp", turn_id: "e3" } });
    expect(fake.mutations()).toEqual([{ method: "cancel", args: ["exp"] }]);
  });

  test("cancel_session cancels an Experiment Session whose tip is paused", async () => {
    const { fake, client } = await setup();
    fake.addTurn("exp", "ep", { status: "paused" });
    const r = await call(client, "cancel_session", { session_id: "exp" });
    expect(r.data).toMatchObject({ mode: "cancel", citation: { session_id: "exp", turn_id: "ep" } });
    expect(fake.mutations()).toEqual([{ method: "cancel", args: ["exp"] }]);
  });

  test("caller_session_id counts only when the Session can't be detected", async () => {
    const fake = new FakeSessionsApi();
    const { client } = await connect(testDeps(source, { api: fake }), "sessions");
    // No `mcp.initialize` names this connection, so the override is used.
    fake.addSession("exp", { metadata: { experiment: "x", depth: "0" }, inline: true });
    fake.addTurn("exp", "e1");
    fake.addSession("caller");
    fake.addTurn("caller", "k1", { status: "running" }); // the caller is mid-Turn
    const r = await call(client, "fork_turn", {
      session_id: "exp",
      from_turn_id: "e1",
      message: "x",
      caller_session_id: "caller",
    });
    expect(r.data).toMatchObject({ mode: "in-place" });
  });

  test("a failed create after config_patch says the spec already changed", async () => {
    const { fake, client } = await setup();
    fake.createTurn = async () => {
      throw new Error("HTTP 412");
    };
    const r = await call(client, "rerun_turn", {
      session_id: "exp",
      turn_id: "e2",
      config_patch: { iteration_limit: 5 },
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/HTTP 412.*already patched/);
  });
});

describe("config_patch", () => {
  test("merges nested objects key by key and replaces arrays whole", async () => {
    const { fake, client } = await setup();
    const first = await call(client, "rerun_turn", {
      session_id: "exp",
      turn_id: "e2",
      config_patch: { model: { params: { stop: ["a", "b"] } } },
    });
    expect(first.isError).toBe(false);
    const second = await call(client, "rerun_turn", {
      session_id: "exp",
      turn_id: "e2",
      config_patch: {
        model: { params: { stop: ["c"] } },
        context_management: { compaction: { trigger: { value: 4_000 } } },
      },
    });
    expect(second.isError).toBe(false);
    const updates = fake.mutations().filter((c) => c.method === "updateSession");
    const spec = (updates.at(-1)?.args[1] as { spec: typeof SPEC } | undefined)?.spec;
    // Nested objects kept untouched keys (`maxTokens`, `type`), while the array replaced whole.
    expect(spec?.model).toEqual({
      type: "fixed",
      name: MODEL_NAME,
      params: { maxTokens: 4096, stop: ["c"] },
    });
    expect(spec?.config?.contextManagement).toEqual({
      compaction: { trigger: { type: "input_tokens", value: 4_000 } },
    });
  });

  test("model.params lands on the model, the rest under config, and the result serializes", async () => {
    const { fake, client } = await setup();
    const r = await call(client, "fork_turn", {
      session_id: "exp",
      from_turn_id: "e1",
      message: "patched",
      config_patch: { model: { params: { max_tokens: 1_024 } }, sandbox: { enabled: false } },
    });
    expect(r.isError).toBe(false);
    const update = fake.mutations().find((c) => c.method === "updateSession");
    const spec = (update?.args[1] as { spec: typeof SPEC } | undefined)?.spec;
    if (!spec) throw new Error("expected updateSession with spec");
    expect(spec.model).toEqual({ type: "fixed", name: MODEL_NAME, params: { maxTokens: 1_024 } });
    expect(spec.config?.sandbox?.enabled).toBe(false);
    expect(spec.config?.iterationLimit).toBe(40);
    // Still a spec the SDK can send.
    expect(() => serialization.AgentSpec.jsonOrThrow(spec)).not.toThrow();
  });

  test("an unknown key inside an allowed object is refused for both in-place and replay writes", async () => {
    const { fake, client } = await setup();
    const inPlace = await call(client, "rerun_turn", {
      session_id: "exp",
      turn_id: "e2",
      config_patch: { dynamic_sub_agents: { enabeld: true } },
    });
    const replay = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c1",
      message: "try",
      experiment: "bad-patch",
      estimated_cost_usd: 0.02,
      config_patch: { dynamic_sub_agents: { enabeld: true } },
    });
    for (const r of [inPlace, replay]) {
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/config_patch doesn't fit the spec:/);
    }
    expect(fake.mutations()).toEqual([]);
  });
});

// `.strict()` on each level of the allowlist: without it zod drops an unknown
// key in silence, and the write would go ahead without saying so.
describe("config_patch's allowlist", () => {
  const rerun = async (config_patch: object) => {
    const { fake, client } = await setup();
    const r = await call(client, "rerun_turn", { session_id: "exp", turn_id: "e2", config_patch });
    const update = fake.mutations().find((c) => c.method === "updateSession");
    return { r, fake, spec: (update?.args[1] as { spec: typeof SPEC } | undefined)?.spec };
  };

  for (const patch of [
    { mcp_servers: [] },
    { instructions: "x" },
    { web_search: { enabled: true } },
    { model: { name: "other/model", params: {} } },
    { sandbox: { enabled: true, file_downloads: true } },
  ])
    test(`refuses ${JSON.stringify(patch)}`, async () => {
      // A valid key next to it, so a dropped key alone would still be a working patch.
      const { r, fake } = await rerun({ iteration_limit: 5, ...patch });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Unrecognized key/i);
      expect(fake.mutations()).toEqual([]);
    });

  // 40 is Cartographer's default; an approved Experiment may ask for up to 200.
  test("iteration_limit takes 1 to 200", async () => {
    for (const limit of [1, 200]) {
      const { r, spec } = await rerun({ iteration_limit: limit });
      expect(r.isError).toBe(false);
      expect(spec?.config?.iterationLimit).toBe(limit);
    }
    for (const limit of [0, 201, 40.5]) {
      const { r, fake } = await rerun({ iteration_limit: limit });
      expect(r.isError).toBe(true);
      expect(fake.mutations()).toEqual([]);
    }
  });
});

describe("replay", () => {
  test("replays only the branch from root to from_turn_id, ignoring sibling branches", async () => {
    const { fake, client, tasks } = await setup();
    fake.addSession("branched");
    fake.addTurn("branched", "a", { previous: null, text: "root", costUsd: 0.01 });
    fake.addTurn("branched", "b", { previous: "a", text: "main step", costUsd: 0.02 });
    fake.addTurn("branched", "side", { previous: "a", text: "other branch", costUsd: 0.99 });
    fake.addTurn("branched", "c", { previous: "b", text: "leaf", costUsd: 0.03 });

    const r = await call(client, "fork_turn", {
      session_id: "branched",
      from_turn_id: "c",
      message: "next",
      experiment: "branch-path",
      estimated_cost_usd: 0.06,
    });
    expect(r.isError).toBe(false);
    const id = r.data.citation.session_id as string;
    await Promise.all(tasks);

    const turns = fake
      .mutations()
      .filter((c) => c.method === "createTurn")
      .map((c) => c.args[1]);
    expect(turns).toEqual([
      { input: [{ type: "user.message", content: "root" }], previousTurnId: "none" },
      { input: [{ type: "user.message", content: "main step" }], previousTurnId: `${id}-t1` },
      { input: [{ type: "user.message", content: "leaf" }], previousTurnId: `${id}-t2` },
      { input: [{ type: "user.message", content: "next" }], previousTurnId: `${id}-t3` },
    ]);
    expect(fake.session(id).metadata.replay).toBe("done");
  });

  test("stops on a failed Turn, marks failed:<reason>, and releases WriteGate", async () => {
    const { fake, client, tasks } = await setup();
    fake.finishCreatedTurnsAs = "error";
    const r = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c2",
      message: "again",
      experiment: "fails",
      estimated_cost_usd: 0.05,
    });
    const id = r.data.citation.session_id as string;
    await Promise.all(tasks);
    expect(fake.session(id).metadata.replay).toBe("failed:turn 1 ended error");
    expect(fake.mutations().filter((c) => c.method === "createTurn")).toHaveLength(1);
    // WriteGate released its Replay lock, so the Session accepts new writes.
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });

  test("cancels a paused Turn mid-replay, marks failed:<reason>, and releases WriteGate", async () => {
    const { fake, client, tasks } = await setup();
    const create = fake.createTurn.bind(fake);
    let created = 0;
    fake.createTurn = async (sessionId, body) => {
      created += 1;
      fake.finishCreatedTurnsAs = created === 2 ? "paused" : "done";
      return create(sessionId, body);
    };

    const r = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c2",
      message: "after",
      experiment: "paused-mid-replay",
      estimated_cost_usd: 0.05,
    });
    const id = r.data.citation.session_id as string;
    await Promise.all(tasks);

    expect(fake.session(id).metadata.replay).toBe("failed:turn 2 wants an Approval or answer");
    expect(fake.mutations().filter((c) => c.method === "cancel")).toEqual([{ method: "cancel", args: [id] }]);
    expect(fake.turnsOf(id)).toHaveLength(2); // the third Turn never started
    // Once the cancelled Turn has ended, WriteGate does not block follow-up writes.
    const [, t2] = fake.turnsOf(id);
    if (t2) t2.state = { status: "cancelled", completedAt: "x", reason: "client-cancelled" };
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });

  test("cancels a timed-out Turn, marks failed:<reason>, and releases WriteGate", async () => {
    const { fake, clock, client, tasks } = await setup();
    fake.finishCreatedTurnsAs = "running";
    const r = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c2",
      message: "after",
      experiment: "timed-out",
      estimated_cost_usd: 0.05,
    });
    const id = r.data.citation.session_id as string;
    await Promise.all(tasks);

    expect(fake.session(id).metadata.replay).toBe("failed:turn 1 ended running");
    expect(fake.mutations().filter((c) => c.method === "cancel")).toEqual([{ method: "cancel", args: [id] }]);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(660_000);
    expect(fake.turnsOf(id)).toHaveLength(1);
    const [t1] = fake.turnsOf(id);
    if (t1) t1.state = { status: "cancelled", completedAt: "x", reason: "client-cancelled" };
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });

  test("cancel_session between Turns aborts before the next Turn without calling api.cancel", async () => {
    const { fake, client, tasks } = await setup();
    // Hold only waitForTurn's first getTurn read (turn 1 is already `done` in the fake).
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const getTurn = fake.getTurn.bind(fake);
    let holdFirstRead = true;
    fake.getTurn = async (sessionId, turnId) => {
      if (holdFirstRead) {
        holdFirstRead = false;
        reached.resolve();
        await held.promise;
      }
      return getTurn(sessionId, turnId);
    };

    const forked = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c2",
      message: "after",
      experiment: "cancel-between",
      estimated_cost_usd: 0.05,
    });
    const id = forked.data.citation.session_id as string;
    await reached.promise;

    const cancelled = await call(client, "cancel_session", { session_id: id });
    expect(cancelled.data).toMatchObject({
      mode: "cancel",
      status: "cancelled",
      note: "the replay was between Turns, and starts no other",
    });
    held.resolve();
    await Promise.all(tasks);

    expect(fake.session(id).metadata.replay).toBe("failed:cancelled before turn 2");
    expect(fake.mutations().filter((c) => c.method === "cancel")).toEqual([]);
    expect(fake.turnsOf(id)).toHaveLength(1);
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });

  test("cancel_session during a running Turn cancels it, marks cancelled during turn 1, and releases WriteGate", async () => {
    const { fake, clock, client, tasks } = await setup();
    fake.finishCreatedTurnsAs = "running";
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const sleep = clock.sleep.bind(clock);
    let holdFirstSleep = true;
    clock.sleep = async (ms) => {
      if (holdFirstSleep) {
        holdFirstSleep = false;
        reached.resolve();
        await held.promise;
      }
      return sleep(ms);
    };

    const forked = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c2",
      message: "after",
      experiment: "cancel-during",
      estimated_cost_usd: 0.05,
    });
    const id = forked.data.citation.session_id as string;
    await reached.promise;

    const cancelled = await call(client, "cancel_session", { session_id: id });
    expect(cancelled.data).toMatchObject({
      mode: "cancel",
      citation: { session_id: id, turn_id: `${id}-t1` },
    });
    held.resolve();
    await Promise.all(tasks);

    expect(fake.session(id).metadata.replay).toBe("failed:cancelled during turn 1");
    expect(fake.mutations().filter((c) => c.method === "cancel").length).toBeGreaterThanOrEqual(1);
    expect(fake.turnsOf(id)).toHaveLength(1);
    const [t1] = fake.turnsOf(id);
    if (t1) t1.state = { status: "cancelled", completedAt: "x", reason: "client-cancelled" };
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });

  // Wraps `fake.updateSession` so the first `failingWrites` calls throw like an
  // HTTP 503, while recording every `replay` tag value attempted.
  function failTagWrites(fake: FakeSessionsApi, failingWrites: number) {
    const attempts: (string | undefined)[] = [];
    // `bind` keeps `this` pointing at the fake when the wrapper calls the original.
    const update = fake.updateSession.bind(fake);
    let remaining = failingWrites;
    fake.updateSession = async (sessionId, body) => {
      attempts.push(body.metadata?.replay);
      if (remaining-- > 0) throw new Error(`HTTP 503: unavailable (${failingWrites - remaining})`);
      return update(sessionId, body);
    };
    return attempts;
  }

  test("a Turn's failure is still what the tag records when the first updateSession fails", async () => {
    const { fake, client, tasks } = await setup();
    fake.finishCreatedTurnsAs = "error";
    failTagWrites(fake, 1);

    const forked = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c1",
      message: "next",
      experiment: "tag-retry-ok",
      estimated_cost_usd: 0.02,
    });
    const id = forked.data.citation.session_id as string;

    // The write's error still surfaces, so the caller hears that something broke.
    await expect(Promise.all(tasks)).rejects.toThrow("HTTP 503: unavailable (1)");
    expect(fake.session(id).metadata.replay).toBe("failed:turn 1 ended error");
    // WriteGate's `finally` still released the lock despite the thrown error.
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });

  test("when the retry fails too, the first write's error surfaces and the tag is left alone", async () => {
    const { fake, client, tasks } = await setup();
    fake.finishCreatedTurnsAs = "error";
    const attempts = failTagWrites(fake, 2);

    const forked = await call(client, "fork_turn", {
      session_id: "chat",
      from_turn_id: "c1",
      message: "next",
      experiment: "tag-retry-fails",
      estimated_cost_usd: 0.02,
    });
    const id = forked.data.citation.session_id as string;

    // The retry's error is swallowed: the one rethrown is the error that started it.
    await expect(Promise.all(tasks)).rejects.toThrow("HTTP 503: unavailable (1)");
    // Both attempts carried the Turn's reason, never an HTTP error's message.
    expect(attempts).toEqual(["failed:turn 1 ended error", "failed:turn 1 ended error"]);
    expect(fake.session(id).metadata.replay).toBe("running");
    // WriteGate's `finally` still released the lock despite the thrown error.
    const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "retry" });
    expect(after.isError).toBe(false);
  });
});

describe("the Turn cap", () => {
  // An `async function*` is an async generator, like the SDK's auto-paging Page.
  async function* pages(n: number) {
    for (let i = 0; i < n; i++) yield { id: `t${i}` } as Turn;
  }

  test("every Turn comes back at the cap", async () => {
    expect(await collectTurns("s", pages(MAX_TURNS))).toHaveLength(MAX_TURNS);
  });

  test("past the cap it throws instead of losing the newest Turns", async () => {
    await expect(collectTurns("s", pages(MAX_TURNS + 1))).rejects.toBeInstanceOf(TooManyTurnsError);
  });

  test("get_turn reports it as an error, not an older Turn as the newest", async () => {
    const { fake, client } = await setup();
    fake.listTurns = async () => {
      throw new TooManyTurnsError("exp");
    };
    const r = await call(client, "get_turn", { session_id: "exp" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/more than 200 Turns/);
  });

  test("an oversized Session doesn't stop the own-Session scan", async () => {
    const { fake, client } = await setup();
    fake.addSession("huge"); // the most recently updated, so it's scanned first
    const listTurns = fake.listTurns.bind(fake);
    fake.listTurns = async (id) => {
      if (id === "huge") throw new TooManyTurnsError(id);
      return listTurns(id);
    };
    // The scan still detects `own`, so the fork goes ahead instead of "can't tell".
    const r = await call(client, "fork_turn", { session_id: "exp", from_turn_id: "e1", message: "x" });
    expect(r.data).toMatchObject({ mode: "in-place" });
  });
});

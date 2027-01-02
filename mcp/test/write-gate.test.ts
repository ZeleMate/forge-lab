// Writes that overlap (write-gate.ts): two on one Session, and one on a Session
// that a background replay is still filling. Each used to pass its checks,
// because no Turn was running at the moment it looked.
import { beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { WriteGate } from "../src/sessions/write-gate";
import type { SourceSnapshot } from "../src/source/snapshot";
import { call, connect, connectTo, fixtureCopy, fixtureSnapshot, testDeps } from "./helpers";
import { FakeSessionsApi } from "./sessions-fake";

let source: SourceSnapshot;
beforeAll(() => {
  source = fixtureSnapshot(fixtureCopy().root);
});

async function setup() {
  const fake = new FakeSessionsApi();
  const tasks: Promise<void>[] = [];
  const { client, mcpSessionId } = await connect(
    testDeps(source, { api: fake, spawn: (t) => tasks.push(t) }),
    "sessions",
  );
  fake.addSession("chat");
  fake.addTurn("chat", "c1", { costUsd: 0.02 });
  fake.addTurn("chat", "c2", { costUsd: 0.03 });
  fake.addSession("exp", { metadata: { experiment: "compaction", depth: "0" }, inline: true });
  fake.addTurn("exp", "e1");
  fake.addSession("own");
  fake.addTurn("own", "o1");
  fake.addMcpInitialize("o1", mcpSessionId ?? "");
  fake.addTurn("own", "o2", { status: "running" });
  return { fake, client, tasks };
}

test("two forks of one Session at once: one starts, the other sees its running Turn", async () => {
  const { fake, client } = await setup();
  fake.finishCreatedTurnsAs = "running";
  const fork = (iteration_limit: number) =>
    call(client, "fork_turn", {
      session_id: "exp",
      from_turn_id: "e1",
      message: "go",
      config_patch: { iteration_limit },
    });
  const results = await Promise.all([fork(5), fork(6)]);
  expect(results.map((r) => r.isError).sort()).toEqual([false, true]);
  // The refused one changed nothing: not even the spec the running Turn uses.
  expect(fake.mutations().map((c) => c.method)).toEqual(["updateSession", "createTurn"]);
});

test("forks of one Session from four connections at once: one starts", async () => {
  const fake = new FakeSessionsApi();
  fake.finishCreatedTurnsAs = "running";
  fake.addSession("exp", { metadata: { experiment: "compaction", depth: "0" }, inline: true });
  fake.addTurn("exp", "e1");
  const app = createApp(testDeps(source, { api: fake }));
  // Each connection belongs to its own Session, as two Cartographer chats' would.
  const clients = await Promise.all(
    ["a", "b", "c", "d"].map(async (id) => {
      const { client, mcpSessionId } = await connectTo(app.fetch, "sessions");
      fake.addSession(id);
      fake.addTurn(id, `${id}1`, { status: "running" });
      fake.addMcpInitialize(`${id}1`, mcpSessionId ?? "");
      return client;
    }),
  );
  const results = await Promise.all(
    clients.map((c) => call(c, "fork_turn", { session_id: "exp", from_turn_id: "e1", message: "go" })),
  );
  expect(results.filter((r) => !r.isError)).toHaveLength(1);
  expect(fake.mutations().map((c) => c.method)).toEqual(["createTurn"]);
});

test("a write that throws doesn't block the next one, and other Sessions don't wait", async () => {
  const gate = new WriteGate();
  const order: string[] = [];
  const failed = gate.exclusive("a", async () => {
    await Bun.sleep(5);
    order.push("a1");
    throw new Error("boom");
  });
  const next = gate.exclusive("a", async () => order.push("a2"));
  const other = gate.exclusive("b", async () => order.push("b1"));
  await expect(failed).rejects.toThrow("boom");
  await Promise.all([next, other]);
  expect(order).toEqual(["b1", "a1", "a2"]);
});

describe("trackReplay", () => {
  test("marks the Session active, aborts its signal on stopReplay, and clears when done", async () => {
    const gate = new WriteGate();
    expect(gate.isReplaying("s")).toBe(false);
    expect(gate.stopReplay("s")).toBe(false);

    const hold = Promise.withResolvers<void>();
    let observedSignal: AbortSignal | undefined;
    const running = gate.trackReplay("s", async (stop) => {
      observedSignal = stop;
      await hold.promise;
    });

    expect(gate.isReplaying("s")).toBe(true);
    expect(observedSignal?.aborted).toBe(false);
    expect(gate.stopReplay("s")).toBe(true);
    expect(observedSignal?.aborted).toBe(true);

    hold.resolve();
    await running;
    expect(gate.isReplaying("s")).toBe(false);
    expect(gate.stopReplay("s")).toBe(false);
  });

  test("releases the Replay lock in finally even when run throws", async () => {
    const gate = new WriteGate();
    const failed = gate.trackReplay("s", async () => {
      expect(gate.isReplaying("s")).toBe(true);
      throw new Error("boom");
    });
    await expect(failed).rejects.toThrow("boom");
    expect(gate.isReplaying("s")).toBe(false);
  });

  test("does not delete a newer Replay's lock if the same Session slot was replaced", async () => {
    const gate = new WriteGate();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let secondSignal: AbortSignal | undefined;

    const r1 = gate.trackReplay("s", () => first.promise);
    const r2 = gate.trackReplay("s", async (stop) => {
      secondSignal = stop;
      await second.promise;
    });

    first.resolve();
    await r1;
    expect(gate.isReplaying("s")).toBe(true);
    expect(gate.stopReplay("s")).toBe(true);
    expect(secondSignal?.aborted).toBe(true);

    second.resolve();
    await r2;
    expect(gate.isReplaying("s")).toBe(false);
  });
});

test("a write cancelled while it waits its turn changes nothing", async () => {
  const { fake, client } = await setup();
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const create = fake.createTurn.bind(fake);
  fake.createTurn = async (id, body) => {
    reached.resolve();
    await held.promise;
    return create(id, body);
  };
  const args = { session_id: "exp", from_turn_id: "e1", message: "go" };
  const first = call(client, "fork_turn", args);
  await reached.promise;
  const cancel = new AbortController();
  const second = client.callTool({ name: "fork_turn", arguments: args }, { signal: cancel.signal });
  await Bun.sleep(20); // lets the second call reach the queue
  cancel.abort();
  await expect(second).rejects.toThrow();
  await Bun.sleep(20); // lets the cancel notification reach the server
  held.resolve();
  expect((await first).isError).toBe(false);
  await Bun.sleep(20); // time for the second write to run, if it were going to
  expect(fake.mutations().map((c) => c.method)).toEqual(["createTurn"]);
});

// A replay of c1, c2 and a new message, held just before its second Turn is
// created: the first has ended, so nothing is running. `release` lets it go on.
async function replayHeldBetweenTurns() {
  const world = await setup();
  const { fake, client } = world;
  // `Promise.withResolvers` gives a promise and the function that settles it.
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const create = fake.createTurn.bind(fake);
  let turns = 0;
  fake.createTurn = async (id, body) => {
    turns += 1;
    if (turns === 2) {
      reached.resolve();
      await held.promise;
    }
    return create(id, body);
  };
  const forked = await call(client, "fork_turn", {
    session_id: "chat",
    from_turn_id: "c2",
    message: "and then?",
    experiment: "held",
    estimated_cost_usd: 0.05,
  });
  await reached.promise;
  return { ...world, id: forked.data.citation.session_id as string, release: held.resolve };
}

test("a Session can't be forked or re-run between the Turns of its replay", async () => {
  const { fake, client, tasks, id, release } = await replayHeldBetweenTurns();
  const before = fake.mutations().length;
  const fork = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "me too" });
  const rerun = await call(client, "rerun_turn", { session_id: id, turn_id: `${id}-t1` });
  for (const r of [fork, rerun]) expect(r.text).toMatch(/still replaying/);
  expect(fake.mutations()).toHaveLength(before);
  release();
  await Promise.all(tasks);
  expect(fake.session(id).metadata.replay).toBe("done");
  // Once the replay has ended, the Session takes writes again.
  const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t3`, message: "now" });
  expect(after.isError).toBe(false);
});

test("cancel_session between two Turns stops the replay, and the Turn it was creating", async () => {
  const { fake, client, tasks, id, release } = await replayHeldBetweenTurns();
  fake.finishCreatedTurnsAs = "running";
  const r = await call(client, "cancel_session", { session_id: id });
  expect(r.data).toMatchObject({ mode: "cancel", status: "cancelled" });
  release();
  await Promise.all(tasks);
  expect(fake.session(id).metadata.replay).toBe("failed:cancelled during turn 2");
  expect(fake.mutations().filter((c) => c.method === "cancel")).toHaveLength(1);
  expect(fake.turnsOf(id)).toHaveLength(2); // the third never started
});

test("a replay that can't read its Turn cancels it and releases the gate", async () => {
  const { fake, client, tasks } = await setup();
  fake.finishCreatedTurnsAs = "running";
  const getTurn = fake.getTurn.bind(fake);
  let failOnce = true;
  fake.getTurn = async (sessionId, turnId) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("timeout");
    }
    return getTurn(sessionId, turnId);
  };
  const forked = await call(client, "fork_turn", {
    session_id: "chat",
    from_turn_id: "c1",
    message: "go",
    experiment: "read-fails",
    estimated_cost_usd: 0.02,
  });
  const id = forked.data.citation.session_id as string;
  await expect(Promise.all(tasks)).rejects.toThrow("timeout");
  expect(fake.mutations().map((c) => c.method)).toEqual(["createSession", "createTurn", "cancel", "updateSession"]);
  expect(fake.session(id).metadata.replay).toBe("failed:timeout");
  // Once the cancelled Turn has wound down, the gate lets new writes in.
  const [t1] = fake.turnsOf(id);
  if (t1) t1.state = { status: "cancelled", completedAt: "x", reason: "client-cancelled" };
  const after = await call(client, "fork_turn", { session_id: id, from_turn_id: `${id}-t1`, message: "again" });
  expect(after.isError).toBe(false);
});

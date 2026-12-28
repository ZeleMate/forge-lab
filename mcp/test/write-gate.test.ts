// Writes that overlap (write-gate.ts): two on one Session, and one on a Session
// that a background replay is still filling. Each used to pass its checks,
// because no Turn was running at the moment it looked.
import { beforeAll, expect, test } from "bun:test";
import { replayRunner } from "../src/sessions/replay";
import { WriteGate } from "../src/sessions/write-gate";
import type { SourceSnapshot } from "../src/source/snapshot";
import { call, connect, fakeClock, fixtureCopy, fixtureSnapshot, testDeps } from "./helpers";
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

test("a replay that can't read its Turn cancels it rather than leaving it to run", async () => {
  const fake = new FakeSessionsApi();
  const tags = { experiment: "x", depth: "1", origin: "chat:c1", replay: "running" };
  fake.addSession("new", { metadata: tags, inline: true });
  fake.finishCreatedTurnsAs = "running";
  fake.getTurn = () => Promise.reject(new Error("timeout"));
  const replay = replayRunner(fake, fakeClock())("new", tags, [[{ type: "user.message", content: "go" }]]);
  await expect(replay).rejects.toThrow("timeout");
  expect(fake.mutations().map((c) => c.method)).toEqual(["createTurn", "cancel", "updateSession"]);
  expect(fake.session("new").metadata.replay).toBe("failed:timeout");
});

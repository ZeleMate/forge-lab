// When the own-Session scan (own.ts) can see its `mcp.initialize` (#131).
// TrueForge persists that event at Turn start only for servers with something
// preloaded. A fully deferred server is first connected by the tool call itself,
// and its event lands only after that call returns (`AgentThread.ts:1343-1366@235518c`),
// so the call can't find itself. Cartographer preloads a sessions tool for this
// (agents/cartographer.test.ts); these tests pin down the timing it relies on.
import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "../src/sessions/api";
import { ownSessionFinder } from "../src/sessions/own";
import { FakeSessionsApi } from "./sessions-fake";

// The model message that asked for the tool call: persisted before the call runs.
const modelMessage = (turnId: string) =>
  ({ type: "model.message", id: `${turnId}-mm`, createdAt: "2026-11-30T10:00:00.000Z" }) as SessionEvent;

describe("the own-Session scan", () => {
  test("misses on the first call to a deferred server, then finds it once the event lands", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "o1", { status: "running" });
    fake.addEvent("o1", modelMessage("o1"));
    const findOwn = ownSessionFinder(fake, "conn");

    // During the call: no `mcp.initialize` names this connection yet.
    expect(await findOwn()).toBeUndefined();

    // TrueForge persists it after the call returns; the miss wasn't cached.
    fake.addMcpInitialize("o1", "conn");
    expect(await findOwn()).toMatchObject({ sessionId: "own", runningTurnId: "o1", detected: true });
  });

  test("finds its Session on the first call when the server was initialized at Turn start", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "o1", { status: "running" });
    fake.addMcpInitialize("o1", "conn"); // right after `turn.created`, as a preloaded server's is
    fake.addEvent("o1", modelMessage("o1"));

    expect(await ownSessionFinder(fake, "conn")()).toMatchObject({ sessionId: "own", detected: true });
  });

  test("finds its Session when a paused Turn resumes: the same Turn, with its own mcp.initialize", async () => {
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

    expect(await ownSessionFinder(fake, "conn")()).toMatchObject({
      sessionId: "own",
      runningTurnId: "p1",
      detected: true,
    });
  });

  test("a paused Session isn't the caller: nothing in it is running a tool", async () => {
    const fake = new FakeSessionsApi();
    fake.addSession("own");
    fake.addTurn("own", "p1", { status: "paused" });
    fake.addMcpInitialize("p1", "conn");
    expect(await ownSessionFinder(fake, "conn")()).toBeUndefined();
  });
});

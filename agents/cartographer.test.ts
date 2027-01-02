// The Cartographer spec: its MCP attachments (#131) and the switches that decide
// what it can do without asking. Exact values, so loosening one fails here.
import { describe, expect, test } from "bun:test";
import { cartographer, mcpServers } from "./cartographer";

const { manifest } = cartographer;
const attachment = (name: string) => manifest.mcpServers.find((s) => s.name === name);

describe("the sessions attachment", () => {
  // A fully deferred server is first connected mid-Turn by a tool call, and
  // TrueForge persists its `mcp.initialize` only after that call returns, or not
  // at all if the call pauses for an Approval (`ToolSet.ts:116-118@235518c`).
  // Then the sessions tools can't find their own Session and refuse every write.
  // One preloaded tool makes TrueForge connect at Turn start instead.
  test("preloads one tool, so TrueForge connects to the server at Turn start", () => {
    expect(attachment("sessions")?.preloadTools).toEqual(["wait_turn"]);
  });

  // `wait_turn` is read-only (mcp/test/annotations.test.ts), so `@write` and
  // `@destructive` don't match it; it mustn't be gated by name either, or a
  // preloaded tool would ask for an Approval.
  test("doesn't gate the preloaded tool", () => {
    expect(attachment("sessions")?.requireApprovalForTools).not.toContain("wait_turn");
  });
});

describe("the limits on Cartographer", () => {
  test("exactly three servers, each with its exact Approval gates", () => {
    // `Object.fromEntries` turns [key, value] pairs into an object.
    const gates = Object.fromEntries(manifest.mcpServers.map((s) => [s.name, s.requireApprovalForTools]));
    expect(manifest.mcpServers).toHaveLength(3);
    expect(gates).toEqual({
      source: ["@write", "@destructive"],
      sessions: ["@write", "@destructive", "get_chat_turn", "list_chat_events"],
      triage: ["@write", "@destructive"],
    });
  });

  test("the registered servers are those three, on loopback", () => {
    expect(mcpServers.map(({ name, type, url }) => ({ name, type, url }))).toEqual([
      { name: "source", type: "remote", url: "http://127.0.0.1:8791/mcp/source" },
      { name: "sessions", type: "remote", url: "http://127.0.0.1:8791/mcp/sessions" },
      { name: "triage", type: "remote", url: "http://127.0.0.1:8791/mcp/triage" },
    ]);
  });

  test("web search, generative UI and file downloads are off, the sandbox is on, and a Turn stops at 40 iterations", () => {
    expect(manifest.config).toMatchObject({
      webSearch: { enabled: false },
      generativeUi: { enabled: false },
      sandbox: { enabled: true, fileDownloads: false },
      iterationLimit: 40,
    });
  });
});

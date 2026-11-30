// The Cartographer spec's MCP attachments (#131).
import { describe, expect, test } from "bun:test";
import { cartographer } from "./cartographer";

const attachment = (name: string) => cartographer.manifest.mcpServers?.find((s) => s.name === name);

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

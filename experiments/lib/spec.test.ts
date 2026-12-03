import { describe, expect, test } from "bun:test";
import type { WireSpec } from "@forge-lab/lib/trueforge";
import { withConfig, withInstructions, withServer, withSessionsDeferred, withSkills } from "./spec";

const spec: WireSpec = {
  model: { name: "m" },
  mcp_servers: [
    { name: "source", require_approval_for_tools: ["@write"] },
    { name: "sessions", require_approval_for_tools: ["@write", "@destructive"] },
  ],
};

describe("withServer", () => {
  test("patches only the named server and leaves the input unchanged", () => {
    const out = withServer(spec, "source", { preload: true, preload_tools: [] });
    // `unknown[]`: the patched entries carry fields WireSpec's type doesn't list.
    expect(out.mcp_servers as unknown[]).toEqual([
      { name: "source", require_approval_for_tools: ["@write"], preload: true, preload_tools: [] },
      { name: "sessions", require_approval_for_tools: ["@write", "@destructive"] },
    ]);
    expect(spec.mcp_servers?.[0]).toEqual({ name: "source", require_approval_for_tools: ["@write"] });
  });

  test("a field patched to undefined is removed, so TrueForge's default applies", () => {
    const out = withServer(spec, "sessions", { require_approval_for_tools: undefined });
    expect(out.mcp_servers?.[1]).toEqual({ name: "sessions" });
    expect(Object.hasOwn(out.mcp_servers?.[1] ?? {}, "require_approval_for_tools")).toBe(false);
  });

  test("an empty list is kept, not dropped", () => {
    expect(withServer(spec, "sessions", { require_approval_for_tools: [] }).mcp_servers?.[1]).toEqual({
      name: "sessions",
      require_approval_for_tools: [],
    });
  });

  test("throws for a server the spec doesn't attach", () => {
    expect(() => withServer(spec, "triage", {})).toThrow("no triage server");
  });
});

describe("withSessionsDeferred", () => {
  test("drops the sessions server's preloads and keeps everything else", () => {
    const preloaded = withServer(spec, "sessions", { preload_tools: ["wait_turn"] });
    expect(withSessionsDeferred(preloaded).mcp_servers as unknown[]).toEqual(spec.mcp_servers as unknown[]);
  });
});

describe("withConfig", () => {
  const configured: WireSpec = {
    model: { name: "m" },
    config: {
      context_management: { compaction: { enabled: true }, large_tool_response: { enabled: true } },
      sandbox: { enabled: true, file_downloads: false },
    },
  };

  test("replaces the patched fields of one section and keeps its other fields and sections", () => {
    const out = withConfig(configured, "context_management", { compaction: { trigger: { value: 9000 } } });
    expect(out.config).toEqual({
      context_management: { compaction: { trigger: { value: 9000 } }, large_tool_response: { enabled: true } },
      sandbox: { enabled: true, file_downloads: false },
    });
    expect(configured.config?.context_management).toEqual({
      compaction: { enabled: true },
      large_tool_response: { enabled: true },
    });
  });

  test("starts a section the spec doesn't have", () => {
    expect(withConfig({ model: { name: "m" } }, "sandbox", { enabled: false }).config).toEqual({
      sandbox: { enabled: false },
    });
  });
});

describe("withInstructions", () => {
  const base: WireSpec = { model: { name: "m" }, instructions: "At most 3 Subagents. Pick the 3 most relevant." };

  test("replaces each exact text once and leaves the input unchanged", () => {
    const out = withInstructions(base, [
      ["At most 3 Subagents.", "At most 6 Subagents."],
      ["the 3 most", "the 6 most"],
    ]);
    expect(out.instructions).toBe("At most 6 Subagents. Pick the 6 most relevant.");
    expect(base.instructions).toBe("At most 3 Subagents. Pick the 3 most relevant.");
  });

  test("throws when a text is missing or occurs twice", () => {
    expect(() => withInstructions(base, [["At most 5", "x"]])).toThrow("0 copies");
    expect(() => withInstructions(base, [["3", "x"]])).toThrow("2 copies");
  });
});

describe("withSkills", () => {
  test("attaches the named skills, replacing any the spec had", () => {
    const out = withSkills({ model: { name: "m" }, skills: [{ name: "old", preload: true }] }, ["probe"]);
    expect(out.skills).toEqual([{ name: "probe" }]);
  });
});

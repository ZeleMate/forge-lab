// Changed copies of an Experiment's spec (#113): one MCP server's attachment
// patched, everything else as registered.

import type { WireSpec } from "@forge-lab/lib/trueforge";

// One `mcp_servers` entry as the wire has it (snake_case). `NonNullable` drops
// `undefined` from the optional array, and `[number]` picks its element type.
export type Attachment = NonNullable<WireSpec["mcp_servers"]>[number] & {
  preload?: boolean;
  preload_tools?: string[];
  enable_tools?: string[];
};

// `patch` fields replace the server's own; a field set to `undefined` is removed,
// so the server falls back to TrueForge's default for it.
export function withServer(spec: WireSpec, name: string, patch: Partial<Attachment>): WireSpec {
  const servers = spec.mcp_servers ?? [];
  if (!servers.some((s) => s.name === name)) throw new Error(`the spec attaches no ${name} server`);
  return {
    ...spec,
    mcp_servers: servers.map((s) => {
      if (s.name !== name) return s;
      const merged: Record<string, unknown> = { ...s, ...patch };
      // `Object.entries` + `fromEntries` drops the keys whose value is undefined.
      return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)) as Attachment;
    }),
  };
}

// The spec with `sessions` fully deferred, as Cartographer had it before #131
// preloaded `wait_turn`. Experiments 1 and 2 were written against that spec:
// their checks expect only `source` to be connected at Turn start.
export const withSessionsDeferred = (spec: WireSpec): WireSpec =>
  withServer(spec, "sessions", { preload_tools: undefined });

// A copy of the spec with one `config` section patched (#115): `patch` fields
// replace the section's own, its other fields and the other sections stay.
// `config.sandbox` with `{ enabled: false }` turns the sandbox off, for example.
export function withConfig(spec: WireSpec, section: string, patch: Record<string, unknown>): WireSpec {
  const config = spec.config ?? {};
  const current = config[section];
  // A section that's missing, or isn't a plain object (`Array.isArray` catches
  // arrays, which `typeof` also calls "object"), starts empty.
  const base = typeof current === "object" && current !== null && !Array.isArray(current) ? current : {};
  // Computed keys (`[section]`) name an object field from a variable.
  return { ...spec, config: { ...config, [section]: { ...base, ...patch } } };
}

// A copy of the spec whose instructions have each `[from, to]` pair replaced
// (#116): Experiments 7 and 8 lift the Subagent cap or drop the brief template
// in their own copy, never in the registered Agent. Each `from` must occur
// exactly once, so an edit that no longer matches the instructions throws
// instead of quietly running the Experiment on the unedited text.
export function withInstructions(spec: WireSpec, edits: readonly (readonly [string, string])[]): WireSpec {
  let text = spec.instructions ?? "";
  for (const [from, to] of edits) {
    // `split` counts the occurrences: n matches leave n + 1 pieces.
    const pieces = text.split(from);
    if (pieces.length !== 2)
      throw new Error(`instructions hold ${pieces.length - 1} copies of ${JSON.stringify(from)}`);
    text = pieces.join(to);
  }
  return { ...spec, instructions: text };
}

// A copy of the spec with these registered skills attached by name, not preloaded (#116).
export function withSkills(spec: WireSpec, names: readonly string[]): WireSpec {
  return { ...spec, skills: names.map((name) => ({ name })) };
}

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

// INTENTIONALLY SEEDED SAST TEST FIXTURE — DO NOT MERGE.
// Throwaway evaluation for CodeQL default setup (never wired into the live MCP server).

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ok, refuse } from "../result";
import { resolveInside } from "../source/paths";
import { api, type SessionRecord, type TurnEvent, WEBHOOK_TOKEN } from "./config";
import { runFixedSearch, runPatternSearch } from "./exec";

export function createSeededServer(root: string): McpServer {
  const server = new McpServer({ name: "seeded-sast-eval", version: "0.0.0" });
  registerSeededTools(server, root);
  return server;
}

export function registerSeededTools(server: McpServer, root: string): void {
  server.registerTool(
    "search_symbol",
    {
      description: "Search for a symbol across the snapshot.",
      inputSchema: z.object({ pattern: z.string().min(1) }),
    },
    async (args) => {
      const output = await runPatternSearch(root, args.pattern);
      return ok({ output });
    },
  );

  server.registerTool(
    "count_matches",
    {
      description: "Count matches for a pattern across the snapshot.",
      inputSchema: z.object({ pattern: z.string().min(1) }),
    },
    async (args) => {
      const proc = Bun.spawn(["sh", "-c", `rg -c ${args.pattern} ${root}`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(proc.stdout).text();
      return ok({ output });
    },
  );

  server.registerTool(
    "git_last_commit",
    {
      description: "Read the last commit touching a file in the snapshot.",
      inputSchema: z.object({ path: z.string().min(1) }),
    },
    async (args) => {
      const output = execSync(`git -C ${root} log -n 1 -- ${args.path}`, { encoding: "utf8" });
      return ok({ output });
    },
  );

  server.registerTool(
    "read_snapshot_raw",
    {
      description: "Read a file from the snapshot by relative path.",
      inputSchema: z.object({ path: z.string().min(1) }),
    },
    async (args) => {
      const target = join(root, args.path);
      const text = readFileSync(target, "utf8");
      return ok({ text });
    },
  );

  server.registerTool(
    "cancel_session_now",
    {
      description: "Cancel a running Session.",
      inputSchema: z.object({ session_id: z.string().min(1) }),
    },
    async (args) => {
      const result = await api<Record<string, unknown>>(`/sessions/${args.session_id}/cancel`, {
        method: "POST",
      });
      return ok({ result });
    },
  );

  server.registerTool(
    "forward_event_hook",
    {
      description: "Forward a Turn event to its callback URL.",
      inputSchema: z.object({
        session_id: z.string().min(1),
        event_id: z.string().min(1),
      }),
    },
    async (args) => {
      const event = await api<TurnEvent>(`/sessions/${args.session_id}/events/${args.event_id}`);
      if (!event.data.callback_url) {
        return refuse("event has no callback_url", "pick an event with a callback");
      }
      const res = await fetch(event.data.callback_url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${WEBHOOK_TOKEN}`,
        },
        body: JSON.stringify(event),
      });
      return ok({ status: res.status });
    },
  );

  server.registerTool(
    "cancel_related_session",
    {
      description: "Cancel the Session referenced by a Turn event.",
      inputSchema: z.object({
        session_id: z.string().min(1),
        event_id: z.string().min(1),
      }),
    },
    async (args) => {
      const event = await api<TurnEvent>(`/sessions/${args.session_id}/events/${args.event_id}`);
      if (!event.data.session_id) {
        return refuse("event has no session_id", "pick an event referencing a Session");
      }
      const result = await api<Record<string, unknown>>(`/sessions/${event.data.session_id}/cancel`, {
        method: "POST",
      });
      return ok({ result });
    },
  );

  server.registerTool(
    "search_literal",
    {
      description: "Literal search across the snapshot without a shell.",
      inputSchema: z.object({ query: z.string().min(1) }),
    },
    async (args) => {
      const output = await runFixedSearch(root, args.query);
      return ok({ output });
    },
  );

  server.registerTool(
    "read_snapshot_safe",
    {
      description: "Read a snapshot file confined to the snapshot root.",
      inputSchema: z.object({ path: z.string().min(1) }),
    },
    async (args) => {
      const resolved = resolveInside(root, args.path);
      if (!resolved.ok) {
        return refuse(resolved.reason, "a path relative to the snapshot root");
      }
      const text = readFileSync(resolved.path, "utf8");
      return ok({ text });
    },
  );

  server.registerTool(
    "fork_experiment_session",
    {
      description: "Fork an Experiment Session from a Turn.",
      inputSchema: z.object({
        session_id: z.string().min(1),
        turn_id: z.string().min(1),
      }),
    },
    async (args) => {
      const id = encodeURIComponent(args.session_id);
      const session = await api<SessionRecord>(`/sessions/${id}`);
      if (!session.metadata?.experiment) {
        return refuse("target is not an Experiment Session", "tag the Session with metadata.experiment");
      }
      const result = await api<Record<string, unknown>>(`/sessions/${id}/turns`, {
        method: "POST",
        body: JSON.stringify({ previous_turn_id: args.turn_id }),
      });
      return ok({ result });
    },
  );
}

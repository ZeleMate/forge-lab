// The sessions server's read tools (#8): they inspect TrueForge's own
// Sessions, Turns and events and change nothing, and are labelled `observed`.
//
// The user's chats hold their own messages, which a prompt injection could have
// Cartographer copy out of the sandbox. So get_turn, list_events and wait_turn
// read Experiment Sessions and Cartographer's own Session (already in its
// context) freely, and refuse any other chat or a replay of one (wait_turn shows
// those status only). Two twins, get_chat_turn and
// list_chat_events, read chats; Cartographer's spec gates them by name, so each
// call waits for the user's Approval, and TrueForge refuses them from sandbox code.

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fitList, guarded, listCut, maxChars, ok, refuse } from "../result";
import { classify, refusalFor } from "./access";
import type { Page, Session } from "./api";
import type { FindOwn } from "./own";
import {
  EventView,
  eventView,
  excerpt,
  Metrics,
  metricsOf,
  PendingView,
  pendingView,
  SessionCitation,
  SessionSummary,
  sessionSummary,
  TurnSummary,
  textOf,
  turnSummary,
} from "./project";
import { READ_ANNOTATIONS, type SessionsDeps, sessionId, sum } from "./shared";
import { allEvents, EVENTS_PAGE_SIZE, isPaused, pendingOf, waitForTurn } from "./turns";

const STATS_EVENT_PAGES = 5;

// One page of a list, cut to `maxChars`, with a cursor that points right after
// the last row shown. The server's own cursor points past the whole page, so
// handing that out after a cut would skip the dropped rows for good. The API
// takes no offset, so the page is read again, only as far as the last row shown.
// `rows` may leave out items a filter dropped; `index` is a row's place on the page.
async function fitPage<K extends string, V>(
  key: K,
  page: Page<unknown>,
  rows: { index: number; view: V }[],
  maxChars: number,
  reread: (limit: number) => Promise<Page<unknown>>,
): Promise<CallToolResult> {
  let shown = rows;
  let next = page.next;
  // Each round shows fewer rows than the last, so this ends. A second round is
  // needed only when the new cursor is longer than the one it replaces.
  while (true) {
    const fitted = fitList(
      { provenance: "observed" as const, ...(next ? { next_cursor: next } : {}) },
      key,
      shown.map((r) => r.view),
      maxChars,
    );
    const kept = fitted[key].length;
    if (kept === shown.length) return ok({ ...fitted, truncated: kept < rows.length, omitted: rows.length - kept });
    const last = shown[kept - 1];
    if (!last)
      return refuse(`not even one of the ${key} fits in ${maxChars} characters`, "a larger max_chars, or less detail");
    next = (await reread(last.index + 1)).next;
    shown = shown.slice(0, kept);
  }
}

export function registerReadTools(server: McpServer, deps: SessionsDeps, findOwn: FindOwn): void {
  const { api, clock } = deps;

  // A refusal unless the access policy lets the model read `session`'s messages
  // without asking (access.ts).
  async function chatRefusal(session: Session): Promise<CallToolResult | undefined> {
    const target = await classify(api, session);
    // The caller only matters for a Session holding chat content, so the scan
    // runs only then. No `caller_session_id` here: only a Session the scan found
    // counts as the caller's.
    const caller = target.holdsChat ? await findOwn() : undefined;
    return refusalFor(target, { action: "read", caller });
  }

  server.registerTool(
    "list_sessions",
    {
      title: "List Sessions",
      description:
        "TrueForge Sessions, most recently updated first: the user's chats and Experiment Sessions (tagged `experiment`). Filter by Agent name or tags. A chat's title is its first message, so chats and their Replays show title null with title_hidden; to find a chat, ask the user for its id (it's in the chat app's URL).",
      inputSchema: z.object({
        agent_name: z.string().optional().describe("Only Sessions bound to this named Agent, e.g. cartographer."),
        experiment: z.string().optional().describe("Only Experiment Sessions with this `experiment` tag."),
        metadata: z.record(z.string(), z.string()).default({}).describe("Other exact-match tags."),
        limit: z.number().int().min(1).max(25).default(10),
        cursor: z.string().optional().describe("`next_cursor` from the previous call."),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("observed"),
        sessions: z.array(SessionSummary),
        next_cursor: z.string().optional(),
        ...listCut,
      }),
      annotations: READ_ANNOTATIONS,
    },
    guarded(async (args) => {
      let agentId: string | undefined;
      if (args.agent_name) {
        agentId = await api.findAgentId(args.agent_name);
        if (!agentId) return refuse(`no Agent named ${args.agent_name}`, "omit agent_name to list every Session");
      }
      const metadata = { ...args.metadata, ...(args.experiment ? { experiment: args.experiment } : {}) };
      const read = (limit: number) =>
        api.listSessions({
          limit,
          ...(agentId ? { agentId } : {}),
          ...(Object.keys(metadata).length ? { metadata } : {}),
          ...(args.cursor ? { cursor: args.cursor } : {}),
        });
      const page = await read(args.limit);
      const rows = page.items.map((s, index) => ({ index, view: sessionSummary(s) }));
      return fitPage("sessions", page, rows, args.max_chars, read);
    }),
  );

  const GetTurn = {
    inputSchema: z.object({
      session_id: sessionId,
      turn_id: z.string().min(1).optional(),
      max_chars: maxChars,
    }),
    outputSchema: z.object({
      provenance: z.literal("observed"),
      session: SessionSummary,
      turn: TurnSummary.extend({
        output: z.string().optional(),
        pending: z.array(PendingView).optional(),
        // Set when the Turn had more events than were read, so `pending` may be off.
        pending_cut: z.literal(true).optional(),
      }),
      turns: z.array(TurnSummary),
      ...listCut,
    }),
    annotations: READ_ANNOTATIONS,
  };
  const TURN_DETAIL =
    "One Turn in detail (input, status, output, metrics, and what a paused Turn waits on), plus the Session's Turns newest first so you can find other ids. Without turn_id, shows the newest Turn.";

  // `z.infer` on the schema gives the arguments' type, so both tools share one handler.
  async function getTurn(args: z.infer<typeof GetTurn.inputSchema>, gate: boolean): Promise<CallToolResult> {
    const session = await api.getSession(args.session_id);
    const refused = gate ? await chatRefusal(session) : undefined;
    if (refused) return refused;
    const turns = await api.listTurns(args.session_id);
    const turn = args.turn_id ? turns.find((t) => t.id === args.turn_id) : turns.at(-1);
    if (!turn)
      return refuse(
        args.turn_id ? `no Turn ${args.turn_id} in Session ${args.session_id}` : "this Session has no Turns",
        "omit turn_id to see the newest Turn and the list of ids",
      );
    const output = turn.state.status === "done" && turn.state.output ? textOf(turn.state.output.content) : "";
    // A paused Turn's state names nothing it waits on; its events do.
    const read = isPaused(turn) ? await pendingOf(api, args.session_id, turn.id) : { items: [], cut: false };
    const pending = read.items.map(pendingView);
    const detail = {
      ...turnSummary(turn, 2_000),
      ...(output ? { output: excerpt(output, 4_000) } : {}),
      ...(pending.length ? { pending } : {}),
      ...(read.cut ? { pending_cut: true as const } : {}),
    };
    return ok(
      fitList(
        { provenance: "observed" as const, session: sessionSummary(session, { approved: !gate }), turn: detail },
        "turns",
        [...turns].reverse().map((t) => turnSummary(t, 120)),
        args.max_chars,
      ),
    );
  }

  server.registerTool(
    "get_turn",
    {
      ...GetTurn,
      title: "Get a Turn",
      description: `${TURN_DETAIL} Experiment Sessions and your own Session only; for the user's other chats use get_chat_turn.`,
    },
    guarded((args) => getTurn(args, true)),
  );
  server.registerTool(
    "get_chat_turn",
    {
      ...GetTurn,
      title: "Get a Turn of the user's chat",
      description: `${TURN_DETAIL} For one of the user's chats; each call waits for the user's Approval. Read only the chat the user pointed you to.`,
    },
    guarded((args) => getTurn(args, false)),
  );

  const ListEvents = {
    inputSchema: z.object({
      session_id: sessionId,
      turn_id: z.string().min(1),
      types: z.array(z.string()).default([]).describe('Only these event types, e.g. ["model.message"].'),
      thread_id: z.string().optional().describe("Only this thread (the main agent or one Subagent)."),
      limit: z.number().int().min(1).max(100).default(50).describe("Events read per call, before filtering."),
      cursor: z.string().optional(),
      excerpt_chars: z.number().int().min(0).max(2_000).default(300),
      max_chars: maxChars,
    }),
    outputSchema: z.object({
      provenance: z.literal("observed"),
      events: z.array(EventView),
      next_cursor: z.string().optional(),
      ...listCut,
    }),
    annotations: READ_ANNOTATIONS,
  };
  const EVENTS_DETAIL =
    "One Turn's persisted events, oldest first, projected: model messages (text excerpt, tool calls, usage), tool responses (size, excerpt), MCP connections, Approval requests. A running Turn shows everything up to now, without streamed text.";

  async function listEvents(args: z.infer<typeof ListEvents.inputSchema>, gate: boolean): Promise<CallToolResult> {
    const refused = gate ? await chatRefusal(await api.getSession(args.session_id)) : undefined;
    if (refused) return refused;
    const read = (limit: number) =>
      api.listTurnEvents(args.session_id, args.turn_id, { limit, ...(args.cursor ? { cursor: args.cursor } : {}) });
    const page = await read(args.limit);
    const rows = page.items
      // Number the events before filtering, so a row still knows its place on the page.
      .map((e, index) => ({ e, index }))
      .filter(({ e }) => !args.types.length || args.types.includes(e.type))
      .filter(({ e }) => !args.thread_id || ("threadId" in e && e.threadId === args.thread_id))
      .map(({ e, index }) => ({ index, view: eventView(args.session_id, args.turn_id, e, args.excerpt_chars) }));
    return fitPage("events", page, rows, args.max_chars, read);
  }

  server.registerTool(
    "list_events",
    {
      ...ListEvents,
      title: "List a Turn's events",
      description: `${EVENTS_DETAIL} Experiment Sessions and your own Session only; for the user's other chats use list_chat_events.`,
    },
    guarded((args) => listEvents(args, true)),
  );
  server.registerTool(
    "list_chat_events",
    {
      ...ListEvents,
      title: "List a Turn's events in the user's chat",
      description: `${EVENTS_DETAIL} For one of the user's chats; each call waits for the user's Approval. Read only the chat the user pointed you to.`,
    },
    guarded((args) => listEvents(args, false)),
  );

  const TurnStats = z.object({
    citation: SessionCitation,
    status: z.string(),
    duration_ms: z.number().optional(),
    metrics: Metrics,
    // Summed from `model.message` usage when the Turn has no metrics yet (running,
    // or cancelled for the next Turn, #24).
    metrics_from: z.enum(["turn", "events"]),
    model_calls: z.number().int(),
    tool_calls: z.number().int(),
    threads: z.number().int(),
    // Present when the Turn has more events than session_stats reads: the
    // figures above that come from events count only the first ones.
    events_cut: z.boolean().optional(),
  });

  server.registerTool(
    "session_stats",
    {
      title: "Session stats",
      description: `Token, cost and timing figures for a Session's newest Turns, with model calls, tool calls and Subagent threads per Turn, and the latest context breakdown (harness, instructions, tools, messages). A Turn without recorded metrics (running, or cancelled for the next Turn) has tokens summed from its events and no cost: TrueForge prices a Turn only when it ends. A Turn with more than ${STATS_EVENT_PAGES * EVENTS_PAGE_SIZE} events is counted from its first ${STATS_EVENT_PAGES * EVENTS_PAGE_SIZE} and marked events_cut.`,
      inputSchema: z.object({
        session_id: sessionId,
        last_turns: z.number().int().min(1).max(25).default(10),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("observed"),
        session: SessionSummary,
        context_breakdown: z.record(z.string(), z.number()).optional(),
        turns: z.array(TurnStats),
        ...listCut,
      }),
      annotations: READ_ANNOTATIONS,
    },
    guarded(async (args) => {
      const [session, turns] = await Promise.all([api.getSession(args.session_id), api.listTurns(args.session_id)]);
      let breakdown: Record<string, number> | undefined;
      const rows: z.infer<typeof TurnStats>[] = [];
      const newest = turns.slice(-args.last_turns).reverse();
      // The reads run in parallel; `Promise.all` keeps the results in the
      // input's order, so the loop below still walks newest first.
      // A Turn's figures come from at most 5 pages of its events: up to 25 Turns
      // are read at once, so a bigger cap would multiply into hundreds of requests.
      const eventsOf = await Promise.all(
        newest.map((t) => allEvents(api, args.session_id, t.id, { maxPages: STATS_EVENT_PAGES })),
      );
      for (const [i, turn] of newest.entries()) {
        const events = eventsOf[i]?.items ?? [];
        const cut = eventsOf[i]?.cut === true;
        const messages = events.filter((e) => e.type === "model.message");
        // `flatMap` maps and flattens one level, so per-message lists become one list.
        const usage = messages.flatMap((m) => (m.usage ? [m.usage] : []));
        const last = usage.at(-1);
        if (!breakdown && last) breakdown = { ...last.inputTokensBreakdown };
        const state = turn.state;
        const recorded = metricsOf(turn);
        rows.push({
          citation: { session_id: args.session_id, turn_id: turn.id },
          status: state.status,
          ...("completedAt" in state
            ? { duration_ms: Date.parse(state.completedAt) - Date.parse(turn.createdAt) }
            : {}),
          metrics: recorded
            ? recorded
            : {
                input_tokens: sum(usage.map((u) => u.inputTokens)),
                output_tokens: sum(usage.map((u) => u.outputTokens)),
                cache_read_tokens: sum(usage.map((u) => u.cacheReadTokens ?? 0)),
              },
          metrics_from: recorded ? "turn" : "events",
          model_calls: messages.length,
          tool_calls: sum(messages.map((e) => e.toolCalls?.length ?? 0)),
          threads: events.filter((e) => e.type === "thread.created").length,
          ...(cut ? { events_cut: true } : {}),
        });
      }
      return ok(
        fitList(
          {
            provenance: "observed" as const,
            session: sessionSummary(session),
            ...(breakdown ? { context_breakdown: breakdown } : {}),
          },
          "turns",
          rows,
          args.max_chars,
        ),
      );
    }),
  );

  server.registerTool(
    "wait_turn",
    {
      title: "Wait for a Turn",
      description:
        "Polls a Turn every 2 s until it stops running, for at most timeout_s (under 90). Returns its summary, or still_running: call it again to keep waiting. A paused Turn returns at once with needs_action: it waits on the user (an Approval or an answer), so waiting longer won't help; the answer resumes that same Turn. For the user's chats and their replays it shows status only, without the input.",
      inputSchema: z.object({
        session_id: sessionId,
        turn_id: z.string().min(1),
        timeout_s: z.number().int().min(1).max(85).default(60),
      }),
      outputSchema: z.object({
        provenance: z.literal("observed"),
        still_running: z.boolean(),
        // Paused on the user: the Turn won't move until someone answers it.
        needs_action: z.boolean(),
        pending: z.array(PendingView).optional(),
        pending_cut: z.literal(true).optional(),
        waited_ms: z.number(),
        turn: TurnSummary,
      }),
      annotations: READ_ANNOTATIONS,
    },
    guarded(async (args, signal) => {
      // A chat is followed by status only: no input and no error detail (a
      // provider error can quote the request), so waiting on a fork's replay
      // needs no Approval and shows none of the chat (#122).
      const statusOnly = (await chatRefusal(await api.getSession(args.session_id))) !== undefined;
      const waited = await waitForTurn(api, clock, args.session_id, args.turn_id, args.timeout_s * 1000, signal);
      const { turn } = waited;
      // Status only for a chat: which calls wait is the chat's business.
      const read =
        isPaused(turn) && !statusOnly ? await pendingOf(api, args.session_id, turn.id) : { items: [], cut: false };
      const pending = read.items.map(pendingView);
      return ok({
        provenance: "observed" as const,
        still_running: turn.state.status === "running",
        needs_action: isPaused(turn),
        ...(pending.length ? { pending } : {}),
        ...(read.cut ? { pending_cut: true as const } : {}),
        waited_ms: waited.waitedMs,
        turn: turnSummary(waited.turn, statusOnly ? 0 : 500, { detail: !statusOnly }),
      });
    }),
  );
}

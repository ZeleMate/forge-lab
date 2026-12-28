// The triage server's two tools (#8, #17, #57). They ask a cheap judge (decide.ts)
// to rank Source Snapshot files for a question, or to check Session events
// against yes/no predicates. Both cost money, so every call is checked against
// the $0.50/day budget first, and each result shows its cost. When there's no
// backend, the budget is spent or a call fails, the result is `unscored` with a
// reason, never a guess.

import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Clock } from "../clock";
import { fitList, guarded, listCut, maxChars, ok, refuse, SourceCitation } from "../result";
import { createReadPolicy } from "../sessions/access";
import type { SessionEvent, SessionsApi } from "../sessions/api";
import { excerpt, SessionCitation, textOf } from "../sessions/project";
import { sum } from "../sessions/shared";
import { allEvents, EVENTS_PAGE_SIZE } from "../sessions/turns";
import type { SourceSnapshot } from "../source/snapshot";
import type { Budget } from "./budget";
import { BilledCallError, type Decide, type Judged, type Level, type Question } from "./decide";

export type Candidate = { path: string; text: string };

export type TriageDeps = {
  decide: Decide | undefined;
  budget: Budget;
  source: SourceSnapshot;
  sessions: SessionsApi;
  clock: Clock;
};

// Read-only, so no Approval gate (#8), but not idempotent (a judge's answers
// vary) and open-world (it calls an outside API).
export const TRIAGE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const MAX_CANDIDATES = 50;
export const MAX_EVENTS = 50;
// check_events reads at most this many pages of 100 events while it looks for
// matching ones, so a runaway Turn can't turn one call into endless reads.
export const MAX_EVENT_PAGES = 20;
const SEARCHED_EVENTS = MAX_EVENT_PAGES * EVENTS_PAGE_SIZE;
// check_events runs one call per event; this many run at once.
export const CONCURRENCY = 4;
const EVENT_CHARS = 2_000;
// check_events starts no judge call after this long. MCP gives up on a tool at
// 120 s and a stuck judge call takes up to 30 s (JUDGE_CALL_MS), so the answers already paid for
// still get back in time.
export const JUDGE_WINDOW_MS = 80_000;
// Free text the model writes goes to an outside API, so it's kept short: enough
// for a question or a predicate, not for a chat pasted into one.
const FREE_TEXT_CHARS = 300;

// The four levels #17 measured with; they are the real prompt for `score`.
export const LEVELS: readonly Level[] = [
  { label: "irrelevant", description: "Nothing in this file bears on the question." },
  {
    label: "mentions",
    description: "Touches the topic (imports it, passes it through, names it) but doesn't implement it.",
  },
  { label: "partial", description: "Implements part of the answer, or a closely related step." },
  {
    label: "answers",
    description: "A primary place to read: it implements or defines the mechanism the question asks about.",
  },
];

// What a judge call came to: its answers, or why there are none. Either way
// with what it cost: a call can be billed and still give no usable answer.
type Outcome =
  { ok: true; answers: Judged["answers"]; costUsd: number } | { ok: false; reason: string; costUsd: number };
const unjudged = (reason: string, costUsd = 0): Outcome => ({ ok: false, reason, costUsd });

type Ranked = { citation: SourceCitation; score: number; level: string };

// The `score` request for a pool of candidates. Candidates get short ids, so
// each question names exactly one. triage-record.ts builds its request with this too.
export function buildScoreRequest(candidates: Candidate[], question: string) {
  const id = (i: number) => `C${String(i + 1).padStart(2, "0")}`;
  const listing = candidates.map((c, i) => `### ${id(i)}\n${c.text}`).join("\n\n");
  const input = `Question about the TrueForge agent harness: ${question}\n\nCandidate files:\n\n${listing}`;
  const questions: Question[] = candidates.map((c, i) => ({
    name: id(i),
    instructions: `How much does candidate ${id(i)} (${c.path}) help answer the question? Judge ${id(i)} only.`,
  }));
  return { input, questions, id };
}

const Status = z.enum(["judged", "unscored"]);
const BudgetView = z.object({
  day: z.string(),
  spent_today_usd: z.number(),
  cap_usd: z.number(),
  left_usd: z.number(),
});

export function registerTriageTools(server: McpServer, deps: TriageDeps): void {
  const { decide, budget } = deps;
  const policy = createReadPolicy(deps.sessions);
  const sha7 = deps.source.sha.slice(0, 7);

  const budgetView = () => {
    const s = budget.status();
    return { day: s.day, spent_today_usd: s.spentUsd, cap_usd: s.capUsd, left_usd: s.leftUsd };
  };

  // One judged call, its cost added to the budget, or the reason it has no
  // answers and what it cost anyway. The estimate is set aside before the call,
  // so calls running at once can't pass the cap together.
  async function judge(
    input: string,
    questions: Question[],
    levels: readonly Level[],
    run: (d: Decide) => Promise<Judged>,
  ): Promise<Outcome> {
    if (!decide) return unjudged("no triage backend: neither OPENAI_API_KEY nor OPENROUTER_API_KEY is set in mcp/.env");
    const estimateUsd = decide.estimateUsd(input, questions, levels);
    const reserved = budget.reserve(estimateUsd);
    if (!reserved) {
      const s = budget.status();
      return unjudged(
        `the daily triage budget is spent, or what's left doesn't cover this call ($${s.spentUsd.toFixed(4)} of $${s.capUsd.toFixed(2)} on ${s.day} UTC)`,
      );
    }
    // Adds the call's cost to the budget: the estimate when the real cost is
    // unknown or isn't a price. Logged, not thrown, when it can't be saved: a
    // failed counter write must not discard a paid answer.
    const settle = (costUsd: number | undefined): number => {
      const usd = costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : estimateUsd;
      try {
        reserved.settle(usd);
      } catch (error) {
        console.error(`triage: couldn't save $${usd} of spend: ${error instanceof Error ? error.message : error}`);
      }
      return usd;
    };
    try {
      const judged = await run(decide);
      return { ok: true, answers: judged.answers, costUsd: settle(judged.costUsd) };
    } catch (error) {
      const reason = `the ${decide.backend} call failed: ${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof BilledCallError) return unjudged(reason, settle(error.costUsd));
      reserved.release();
      return unjudged(reason);
    }
  }

  // The fields of a result where nothing was judged, plus whatever `extra` adds.
  function unscoredResult<P extends "source" | "observed", E extends object>(
    provenance: P,
    reason: string,
    costUsd: number,
    extra?: E,
  ) {
    return {
      provenance,
      status: "unscored" as const,
      reason,
      cost_usd: costUsd,
      budget: budgetView(),
      ...(extra as E),
    };
  }

  server.registerTool(
    "rank_relevance",
    {
      title: "Rank files by relevance (costs money)",
      description: `Asks a cheap judge how much each candidate file helps answer a question, in one call, and ranks them best first. Pass up to ${MAX_CANDIDATES} snapshot paths, e.g. from search_text. A rank is an estimate to decide what to read, not evidence: cite the files you then read. Returns \`unscored\` with a reason when the daily budget is spent or no backend is set.`,
      inputSchema: z.object({
        question: z
          .string()
          .min(10)
          .max(FREE_TEXT_CHARS)
          .describe("The question the files should answer, in your own words: it goes to an outside API."),
        paths: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_CANDIDATES)
          .describe("Snapshot paths, as search_text and read_file return them."),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("source"),
        status: Status,
        reason: z.string().optional(),
        judged_by: z.string().optional(),
        ranked: z.array(
          z.object({
            citation: SourceCitation,
            score: z.number(),
            level: z.string(),
          }),
        ),
        unscored: z.array(z.object({ path: z.string(), reason: z.string() })),
        cost_usd: z.number(),
        budget: BudgetView,
        ...listCut,
      }),
      annotations: TRIAGE_ANNOTATIONS,
    },
    guarded(async (args, signal) => {
      const unscored: { path: string; reason: string }[] = [];
      const candidates: Candidate[] = [];
      for (const path of new Set(args.paths)) {
        const c = deps.source.outline(path);
        if (c.ok) candidates.push({ path: c.path, text: c.text });
        else unscored.push({ path: c.path, reason: c.reason });
      }
      if (!candidates.length)
        return refuse("none of the paths is a file in the snapshot", "pass paths that search_text returned");

      const { input, questions, id } = buildScoreRequest(candidates, args.question);
      const result = await judge(input, questions, LEVELS, (d) => d.score(input, questions, LEVELS, signal));

      if (!result.ok)
        return ok(
          fitList(
            unscoredResult("source", result.reason, result.costUsd, {
              unscored: [...unscored, ...candidates.map((c) => ({ path: c.path, reason: "not judged" }))],
            }),
            "ranked",
            [] as Ranked[],
            args.max_chars,
          ),
        );

      const ranked: Ranked[] = [];
      candidates.forEach((c, i) => {
        const score = result.answers[id(i)];
        if (score === null || score === undefined) unscored.push({ path: c.path, reason: "the judge didn't answer" });
        else
          ranked.push({
            citation: { path: c.path, line: 1, sha: sha7 },
            score: Math.round(score * 100) / 100,
            // The nearest level, for reading the score at a glance.
            level: LEVELS[Math.min(LEVELS.length - 1, Math.max(0, Math.round(score)))]?.label ?? "?",
          });
      });
      // Best first. `confidence` is never used: #17 found it higher for unrelated files.
      ranked.sort((a, b) => b.score - a.score);
      return ok(
        fitList(
          {
            provenance: "source" as const,
            budget: budgetView(),
            status: "judged" as const,
            judged_by: decide?.backend,
            unscored,
            cost_usd: result.costUsd,
          },
          "ranked",
          ranked,
          args.max_chars,
        ),
      );
    }),
  );

  const PredicateInput = z.object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,39}$/, "snake_case, e.g. calls_exec")
      .describe("A short snake_case name for the answer."),
    instructions: z
      .string()
      .min(10)
      .max(FREE_TEXT_CHARS)
      .describe('A concrete action the event shows, e.g. "This event calls the tool exec." It goes to an outside API.'),
  });

  server.registerTool(
    "check_events",
    {
      title: "Check events against predicates (costs money)",
      description: `Asks a cheap judge, once per event, how likely each yes/no predicate is true of one Turn's events in an Experiment Session (never the user's chat or a replay of it). Phrase each predicate as a concrete action the event shows ("This event calls the tool exec", "The tool response reports an error"), never as a topic: the judge reads messages about approvals as approvals. Each event's type is always passed. At most ${MAX_EVENTS} events, found in the Turn's first ${SEARCHED_EVENTS}; events_cut says the Turn had more. Returns \`unscored\` with a reason when the daily budget is spent or no backend is set.`,
      inputSchema: z.object({
        session_id: z.string().min(1),
        turn_id: z.string().min(1),
        predicates: z.array(PredicateInput).min(1).max(5),
        types: z.array(z.string()).default([]).describe('Only these event types, e.g. ["model.message"].'),
        limit: z.number().int().min(1).max(MAX_EVENTS).default(20),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("observed"),
        status: Status,
        reason: z.string().optional(),
        judged_by: z.string().optional(),
        events: z.array(
          z.object({
            citation: SessionCitation,
            type: z.string(),
            answers: z.record(z.string(), z.number().nullable()),
            unscored: z.string().optional(),
          }),
        ),
        cost_usd: z.number(),
        budget: BudgetView,
        // Present when the Turn has more events than check_events searches, so
        // matches past the first ones were never seen.
        events_cut: z.boolean().optional(),
        ...listCut,
      }),
      annotations: TRIAGE_ANNOTATIONS,
    },
    guarded(async (args, signal): Promise<CallToolResult> => {
      const names = args.predicates.map((p) => p.name);
      if (new Set(names).size !== names.length) return refuse("two predicates share a name", "give each a unique name");
      // Event text goes to an outside API, so only Experiment Sessions without
      // chat content qualify (#57); the Session policy says which (access.ts).
      const session = await deps.sessions.getSession(args.session_id);
      const allowed = await policy.authorizeJudge(session);
      if (!allowed.ok) return allowed.refusal;
      // Page through the Turn until `limit` events match, so the type filter
      // sees past the first 100, up to MAX_EVENT_PAGES pages.
      const { items: events, cut } = await allEvents(deps.sessions, args.session_id, args.turn_id, {
        maxPages: MAX_EVENT_PAGES,
        match: (e) => !args.types.length || args.types.includes(e.type),
        until: args.limit,
      });

      // Every call is checked against the budget on its own, so the events
      // judged before the cap is reached keep their answers.
      const lastStart = deps.clock.now() + JUDGE_WINDOW_MS;
      const results = await mapLimit(events, CONCURRENCY, async (e) => {
        // Nobody reads the answers of a cancelled call, so don't pay for more.
        if (signal.aborted) return unjudged("the call was cancelled");
        if (deps.clock.now() > lastStart) return unjudged("not judged: the judge was too slow; ask for fewer events");
        const input = eventInput(e);
        return judge(input, args.predicates, [], (d) => d.predicate(input, args.predicates, signal));
      });
      const costUsd = sum(results.map((r) => r.costUsd));
      const rows = events.map((e, i) => {
        const judged = results[i];
        const answers = judged?.ok
          ? Object.fromEntries(names.map((n) => [n, judged.answers[n] ?? null]))
          : Object.fromEntries(names.map((n) => [n, null]));
        return {
          citation: { session_id: args.session_id, turn_id: args.turn_id, event_id: e.id },
          type: e.type,
          answers,
          ...(judged && !judged.ok ? { unscored: judged.reason } : {}),
        };
      });
      const firstFailure = results.find((r) => !r.ok);
      const allFailed = results.every((r) => !r.ok);
      const cutField = cut ? { events_cut: true } : {};
      if (!events.length) {
        const where = cut ? `the first ${SEARCHED_EVENTS} events of this Turn` : "this Turn";
        return ok(
          fitList(
            unscoredResult("observed", `no events of those types in ${where}`, 0, cutField),
            "events",
            rows,
            args.max_chars,
          ),
        );
      }
      if (allFailed && firstFailure && !firstFailure.ok)
        return ok(
          fitList(unscoredResult("observed", firstFailure.reason, costUsd, cutField), "events", rows, args.max_chars),
        );
      return ok(
        fitList(
          {
            provenance: "observed" as const,
            status: "judged" as const,
            ...(decide ? { judged_by: decide.backend } : {}),
            cost_usd: costUsd,
            budget: budgetView(),
            ...cutField,
          },
          "events",
          rows,
          args.max_chars,
        ),
      );
    }),
  );
}

// One event as the judge sees it. The `type` always goes first: #17 found that
// without it a pause event is nearly empty and its predicate fails.
export function eventInput(e: SessionEvent): string {
  const lines = [`One persisted event from a TrueForge agent Session.`, `Event type: ${e.type}`];
  switch (e.type) {
    case "model.message": {
      const text = textOf(e.content);
      if (text) lines.push(`Text: ${excerpt(text, EVENT_CHARS)}`);
      for (const c of e.toolCalls ?? [])
        lines.push(`Calls tool ${c.function.name} with ${excerpt(c.function.arguments, 300)}`);
      if (!e.toolCalls?.length) lines.push("Calls no tool.");
      break;
    }
    case "tool.response":
      lines.push(`Tool response for call ${e.toolCallId}: ${excerpt(e.content, EVENT_CHARS)}`);
      break;
    case "tool.approval_required":
      lines.push(`Waits for a human to approve ${e.toolCalls.length} tool call(s).`);
      break;
    default:
      break;
  }
  return lines.join("\n");
}

// Runs `fn` over `items`, at most `limit` at a time, keeping the input's order.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  // Each worker takes the next index until none are left; JavaScript runs one
  // piece of code at a time, so `next++` can't be taken twice.
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

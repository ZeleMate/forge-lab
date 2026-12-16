# approval-pause-resume: expected

Experiment 4 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 6, Approvals: how a gated call pauses a Turn and how an answer resumes it, end to end. Per [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9), **the user approves in the UI**; the script only watches, probes and records.

Rewritten on 2026-12-15 for TrueForge 0.188.0, before its first run on it. 0.185 changed the subject: a Turn waiting on the user now **pauses** and the answer **resumes the same Turn**, where 0.184 ended the Turn `done` and a new Turn carried the answer. The 0.184.2 expectations and their run (all eight met, 2026-12-02) are in git history at ce1d415. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.188.0, `a1c61cd`). The `packages/` prefix is left out.

## Setup

Two inline Experiment Sessions on copies of the registered Cartographer, on `glm-5-3-flash`:

- **target**: one Turn, `x1`, asking for the single word `ready` with no tools. It gives `fork_turn` something real and harmless to write to.
- **main**: Turn `T1` asks for exactly one `fork_turn` call through `call_tool`: fork **target** from `x1` with the message "Reply with exactly the word: forked." `fork_turn` is `@write`, so it is gated in the registered spec, and on an Experiment Session it forks in place (`mcp/src/sessions/writes.ts`).

Then, in order:

1. **Probes, before anyone answers.** Two malformed answers to `T1`: the 0.184 way, a new Turn from `T1` whose input is a `user.tool_approval`; and the 0.185 way, but for a tool call id that isn't pending, posted to `T1`'s events.
2. **The user answers in TrueForge's UI.** The script prints `http://127.0.0.1:8790/sessions/<main>` and waits (up to 15 minutes) until `T1` holds an answer and has stopped running. The person chooses **Allow** (once), not "Approve for 10 minutes" or "Approve in this session", which 0.185 added.
3. **A second answer.** Once `T1` has ended, the script posts a `deny` for the same call to `T1`'s events.

## Expectations

- **E1** `T1` pauses: its status is `paused`, and its events hold one `tool.approval_required` with the `fork_turn` call, then a `turn.update` to `paused`. On the wire the call is `call_tool`, because `sessions` is deferred. A gated `callTool` without a decision returns an `approvalRequired` marker instead of calling the server (`trueforge-core/src/core/mcp/ToolSet.ts:116-118@a1c61cd`); with no thread left runnable, the orchestrator moves the Turn to `paused` and waits (`trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts:681-689@a1c61cd`). The paused state carries only `metrics` (`trueforge-core/src/agent-session/TurnHandle.ts:544-547@a1c61cd`).
- **E2** Nothing reaches our MCP server while `T1` waits: **target** still has only `x1`, and `T1`'s events have no `tool.response` for the call.
- **E3** Both probes are refused, neither creates a Turn, and `T1` stays paused. The new Turn fails the request schema with a 400, since `POST /turns` takes user messages only (`trueforge-core/src/agent-session/schemas/turn.ts:159-170@a1c61cd`). The unknown tool call id fails the decision check against `T1`'s pending calls (`AgentThreadOrchestrator.ts:396@a1c61cd`), which the events route answers with a 400 (`trueforge/src/apis/turns.ts:1360-1361,2310-2311@a1c61cd`).
- **E4** The person's answer lands in `T1` itself: `T1` gains exactly one `user.tool_approval`, with status `allow`, for that call, and no `user.tool_approval_policy`. **main** still has only `T1`.
- **E5** In `T1` the call runs: our server answers it, and **target** gains a Turn whose `previous_turn_id` is `x1`.
- **E6** `T1` carries on the loop after the tool response: a `turn.update` to `running` comes after the answer, the model replies in the same Turn, and `T1` ends `done` with no `required_actions`.
- **E7** It is one Turn throughout: `T1`'s events run `tool.approval_required`, `turn.update` (`paused`), `user.tool_approval`, `turn.update` (`running`), `tool.response`, `turn.done`, in that order, and **main** has exactly one Turn at the end.
- **E8** A finished Turn takes no more answers: the second answer (`deny`, posted after `T1` ended) is refused with a 409, "Turn is in terminal state, cannot apply events" (`trueforge/src/apis/turns.ts:1843-1851@a1c61cd`), and **target** gains no further Turn. Under 0.184 the Approval belonged to a branch of the Session tree and could be answered twice; now it belongs to its Turn. *(Corrected 2026-12-16, after the first 0.188 run: that wording is the path for a Turn forwarded to a peer server. A Turn this server owns gets the same terminal-state 409 worded "Turn is not accepting events" (`trueforge/src/apis/turns.ts:1756-1762@a1c61cd`), and the run got that. The check now asks only for the 409 and an unchanged **target**.)*

## Approvals

`fork_turn` is the user's to answer in TrueForge's UI. Every other gated sessions tool is denied, in case the model reaches for one.

- `fork_turn`: user
- `rerun_turn`: deny
- `cancel_session`: deny
- `get_chat_turn`: deny
- `list_chat_events`: deny

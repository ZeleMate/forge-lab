# approval-pause-resume: expected

Experiment 4 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 6, Approvals: how a gated call pauses a Turn and how an answer resumes it, end to end. Per [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9), **the user approves in the chat app**; the script only watches, probes and records.

Written on 2026-12-02, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## Setup

Two inline Experiment Sessions on copies of the registered Cartographer, on `glm-5-3-flash`:

- **target**: one Turn, `x1`, asking for the single word `ready` with no tools. It gives `fork_turn` something real and harmless to write to.
- **main**: Turn `T1` asks for exactly one `fork_turn` call through `call_tool`: fork **target** from `x1` with the message "Reply with exactly the word: forked." `fork_turn` is `@write`, so it is gated in the registered spec, and on an Experiment Session it forks in place (`mcp/src/sessions/writes.ts`).

Then, in order:

1. **Probes, before anyone answers.** Two malformed resumes of `T1`: a batch mixing a `user.message` with the approval, and a `user.tool_approval` for a tool call id that isn't pending.
2. **The user answers in the chat app.** The script prints `http://127.0.0.1:5173/sessions/<main>` (TrueForge's UI on 8790 since the first attempt; see the note below) and waits (up to 15 minutes) for the first new Turn whose `previous_turn_id` is `T1`. That Turn is `T2`.
3. **A second answer.** The script resumes `T1` again, this time with `deny`. That Turn is `T3`.

*Note, 2026-12-02, after a first attempt that left no record (nobody answered within 15 minutes, and a script bug then stopped it before writing): our chat app at `127.0.0.1:5173/sessions/<id>` didn't show this inline Experiment Session. Only its trace panel read the URL; the chat side stayed on an empty New Chat. TrueForge's own UI at `127.0.0.1:8790/sessions/<id>` did show the Approval card, with Allow and Deny only. The script now sends the person there. The expectations below are unchanged. E4's first clause, about the chat app, was observed false; its check reads only the wire.*

## Expectations

- **E1** `T1` ends with status `done` (not `paused`) and one `tool.approval_required` action that holds the `fork_turn` call. On the wire the call is `call_tool`, because `sessions` is deferred. A gated `callTool` without a decision returns an `approvalRequired` marker instead of calling the server (`trueforge-core/src/core/mcp/ToolSet.ts:117-118@235518c`), and the thread moves to `user-input-required` and ends the Turn (`trueforge-core/src/core/runtime/AgentThread.ts:108-118@235518c`).
- **E2** Nothing reaches our MCP server while `T1` waits: **target** still has only `x1`, and `T1`'s persisted events have no `tool.response` for the call.
- **E3** Both probes are refused, and neither creates a Turn. The mixed batch fails the request schema with a 400 (`trueforge-core/src/agent-session/schemas/turn.ts:188-197@235518c`). The unknown tool call id passes the schema, then fails the send validation against `T1`'s context (`trueforge-core/src/core/runtime/AgentThread.ts:342-382@235518c`), which the API maps to a 422 (`trueforge/src/apis/turns.ts:621-628@235518c`). Validation runs before the Turn is persisted, so "a send/validation failure therefore persists nothing" (`trueforge-core/src/agent-session/SessionHandle.ts:164-170@235518c`).
- **E4** The chat app shows the Approval for an inline Experiment Session opened by its URL, and the user's answer arrives as `T2`, chained from `T1`. Its input is exactly one `user.tool_approval` with status `allow` for that call: the same wire the scripts use, with no `user.message` and no `user.tool_approval_policy`.
- **E5** In `T2` the call runs: our server answers it, and **target** gains a Turn whose `previous_turn_id` is `x1`.
- **E6** `T2` carries on the loop after the tool response: the model replies in the same Turn, and `T2` ends `done` with no `required_actions`.
- **E7** Answering doesn't change `T1`. Read again after `T2`, it is still `done` with its `required_actions`: the answer exists only as a child Turn (seen in [Build the chat app with the live trace panel](https://github.com/ZeleMate/forge-lab/issues/69)).
- **E8** `T1` can be answered a second time, differently. `T3` (`deny`, from `T1`) is accepted, because the Approval is pending in `T1`'s context, whatever its children did. In `T3`, TrueForge answers the call itself with `User denied tool call` (`ToolSet.ts:121-127@235518c`), and **target** gains no further Turn. An Approval belongs to a branch of the Session tree, not to the Session.

## Approvals

`fork_turn` is the user's to answer in the chat app. Every other gated sessions tool is denied, in case the model reaches for one.

- `fork_turn`: user
- `rerun_turn`: deny
- `cancel_session`: deny
- `get_chat_turn`: deny
- `list_chat_events`: deny

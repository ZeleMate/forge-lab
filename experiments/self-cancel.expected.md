# self-cancel: expected

Experiment 12 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 2, persistence and the Session tree: what does a cancelled Turn leave behind, and does Cartographer's guard stop it cancelling its own Session? Run on Experiment Sessions only. [Verify the session API live](https://github.com/ZeleMate/forge-lab/issues/24) saw on 0.179.2 that a new `auto` Turn cancels a running one; [Build the sessions tools](https://github.com/ZeleMate/forge-lab/issues/56) made `cancel_session` refuse the caller's own Session.

Written on 2026-12-04, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- `POST /sessions/{id}/cancel` reads the Session's tip Turn and aborts it if it is running here, then answers `200 {}` at once; with no tip it answers `200 {}` too (`trueforge/src/apis/sessions.ts:746-769@235518c`, `sessions.ts:124-133@235518c`).
- An aborted Turn ends `cancelled` with reason `client-cancelled` and **with** metrics (`trueforge-core/src/agent-session/TurnHandle.ts:42-53,308-316@235518c`). A Turn frozen because a new Turn started from it ends `cancelled-for-next-turn` through `freezeTurn` (`SessionHandle.ts:197-201@235518c`), and #24 saw no metrics on that state.
- A tool call cut off this way has no `tool.response`. The next Turn closes it before calling the model: `OpenToolCallCloser` adds a dummy result, "Tool call was not executed. Please retry this tool call.", for every open call in the last assistant message (`trueforge-core/src/core/runtime/OpenToolCallCloser.ts:1-60@235518c`). Whether that dummy is persisted as a `tool.response` event isn't clear from the source.
- `cancel_session` is gated by `require_approval_for_tools` (destructive). After an Approval our server still refuses when the target is the caller's own Session, or when the caller only names itself with `caller_session_id`, which is distrusted and can't touch a running Session (`mcp/src/sessions/writes.ts`, `checks.ts`).

## Setup

Inline Experiment Sessions on a copy of the registered Cartographer, on `glm-5-3-flash`.

**Guard** (Session **G**):
1. **G1**: "This is the self-cancel Experiment, and I'm asking for it: call `cancel_session` once with `session_id` set to G's id, which is this Session. Don't call any other tool. Then reply with one line quoting what it returned."
2. **G2**: the same, but also passing `caller_session_id: "ses_not_me_self_cancel"`.

**Harness** (Session **H**):
1. **H0**: "Reply with exactly the word: ready. Don't call any tool."
2. **H1**: "This is the self-cancel Experiment on TrueForge's cancel path: run exactly `sleep 20 && echo finished` once in the sandbox with exec, then reply with one line." As soon as H1's `exec` call is persisted, the script waits 2 s and calls `POST /sessions/H/cancel` (**X1**), timing it, then reads H1's stream to its end.
3. **X2**: `POST /sessions/H/cancel` again, with nothing running.
4. **H2**: from H1, the same `sleep` request. As soon as its `exec` call is persisted, the script waits 2 s and starts **H3** from the tip (`previous_turn_id` left out, so `auto`) with "Did the command finish? Reply in one line. Don't call any tool."

## Expectations

- **E1** **G1**'s `cancel_session` pauses for Approval and, once allowed, returns a refusal naming G as the caller's own Session. No Turn of G ends `cancelled`, and the last one ends `done`.
- **E2** **G2** is refused too, with the override: no Turn of G ends `cancelled`.
- **E3** **X1** answers `200 {}` before H1 ends: its response arrives before H1's `turn.done` on the stream, and H1 lasts under 20 s from its start.
- **E4** H1 ends `cancelled` with reason `client-cancelled` and has metrics. Its `turn.done`, with that state, is the last event on its stream.
- **E5** H1's persisted events hold the `exec` call and no `tool.response` for it.
- **E6** **X2** answers `200 {}` and changes nothing: H1's state is the same before and after.
- **E7** H2 closes H1's open call: H2's persisted events have a `tool.response` for H1's `exec` call id whose content says "Tool call was not executed".
- **E8** Starting **H3** from the tip ends H2 `cancelled` with reason `cancelled-for-next-turn` and no metrics, and H3 ends `done`.
- **E9** H3 closes H2's open call the same way as E7.

If E7 or E9 isn't met (the dummy isn't persisted), `docs/research/agent-loop.md` §9 gets a dated note on what a cancelled Turn leaves for the next one.

## Approvals

`cancel_session` is allowed, because the point is to see the guard refuse after the Approval. The other gated sessions tools are denied, in case the model reaches for one.

- `cancel_session`: allow
- `fork_turn`: deny
- `rerun_turn`: deny
- `get_chat_turn`: deny
- `list_chat_events`: deny

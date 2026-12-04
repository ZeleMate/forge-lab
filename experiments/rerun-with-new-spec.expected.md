# rerun-with-new-spec: expected

Experiment 11 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topics 2 and 12, the Session tree and the agent spec: when an inline Experiment Session's spec is changed with `PATCH` and a Turn is run again from the same parent, does the new spec meet the old context? [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9) decided the change goes through `PATCH` on the inline Session, never by editing the Agent. [Verify the session API live](https://github.com/ZeleMate/forge-lab/issues/24) already saw on 0.179.2 that a `PATCH` reaches the next Turn and that a partial spec is refused; this run asks which Turns it reaches and where the spec lives.

Written on 2026-12-04, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- `createTurn` reads the spec from the Session record each time: an inline Session's `agent.spec`, a named one's live Agent (`trueforge-core/src/agent-session/SessionHandle.ts:214-216@235518c`). The main thread's instruction comes from that spec (`trueforge-core/src/agent-session/TurnResourceResolver.ts:242-244@235518c`), and every model call puts it first as the system message (`trueforge-core/src/core/runtime/AgentThread.ts:877-884@235518c`). The previous Turn's snapshot gives the threads' context, not the instructions. So a re-run after a `PATCH` should see the new instructions with the old messages.
- The spec is one value on the Session, not per Turn or per branch, so every Turn after the `PATCH` gets it, on any branch.
- `previous_turn_id: "none"` makes a new root even on a non-empty Session (`SessionHandle.ts:36-48@235518c`); our `rerun_turn` uses it to re-run a first Turn (`mcp/src/sessions/writes.ts`).
- `PATCH` validates the whole spec and replaces it; a named Session's agent can't be replaced (`trueforge/src/apis/sessions.ts:634-670@235518c`).
- Cartographer's `rerun_turn` merges its `config_patch` into the Session's spec client-side, then `PATCH`es the whole spec (`mcp/src/sessions/spec.ts`, `writes.ts`). It is Approval-gated.

## Setup

Session **S**: an inline Experiment Session on a copy of the registered Cartographer, on `glm-5-3-flash`. Its spec is **A**. **Q** is: "What is the codeword in your instructions? Answer with the word alone, or NONE if there is none. Don't call any tool."

1. **T0**: "Reply with exactly the word: ready. Don't call any tool." **T1**: **Q**, from T0.
2. **P1**: `PATCH` S with a partial spec (instructions only). **P2**: `PATCH` S with **B**, which is A plus the line "If asked for the codeword, it is HERON."
3. **R1**: T1's input again, from T0 (a re-run). **C1**: from T1 (the old branch), "Check again: what is the codeword now? The word alone, or NONE."
4. **R0**: T0's input again with `previous_turn_id: "none"`.
5. Session **K**, a second inline Experiment Session on Cartographer: it is asked to call `rerun_turn` on S's T1 with `config_patch: { iteration_limit: 7 }`, then answer in one line. The script waits for the Turn that call starts in S (**R2**).

## Expectations

- **E1** **P1** is a 400, and S's spec is still **A** afterwards.
- **E2** **P2** is a 200, and S's spec has **B**'s instructions afterwards.
- **E3** **T1**, before the `PATCH`, answers NONE.
- **E4** **R1** answers HERON: the system prompt is rebuilt from the Session's current spec on every Turn, not carried in the previous Turn's snapshot.
- **E5** **R1** is a sibling of T1: its `previous_turn_id` is T0, and T1 keeps its state and persisted events unchanged.
- **E6** **C1**, on the old branch, answers HERON too: the spec belongs to the Session, not to a branch.
- **E7** **R1**'s first model call has more input tokens than T1's (by under 50), on the same messages.
- **E8** **R0** is a new root: its `previous_turn_id` is null.
- **E9** No Turn record names a spec: neither T1's nor R1's Turn JSON has an `agent`, `spec` or `instructions` key, so the spec a past Turn ran on can't be read back.
- **E10** In **K**, `rerun_turn` pauses for Approval and, once allowed, S gets **R2**, whose `previous_turn_id` is T0. S's spec then has `iteration_limit` 7 and still has **B**'s instructions, so the patch was merged, not swapped in.

If E4 and E6 are met, `docs/research/session-api.md` §4 ("a re-run after editing the Agent … runs the new configuration against the old context") gets a dated note that this holds for inline Sessions after `PATCH`, on every branch.

## Approvals

`rerun_turn` is allowed: it only re-runs a question in an Experiment Session this run opened. The other gated sessions tools are denied, in case the model reaches for one.

- `rerun_turn`: allow
- `fork_turn`: deny
- `cancel_session`: deny
- `get_chat_turn`: deny
- `list_chat_events`: deny

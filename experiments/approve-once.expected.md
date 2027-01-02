# approve-once: expected

Experiment 15 of the catalogue, added by [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9) to [What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12). Topic 6, Approvals: does `user.tool_approval_policy` with `allow_session` work end to end, before anything relies on it?

Rewritten on 2026-12-15 for TrueForge 0.188.0, before its first run on it. On 0.184.2 the answer was no: the events route accepted a policy and stored nothing, and every expectation that said so was met (2026-12-02; the expectations and the run are in git history at ce1d415). 0.185 made a paused Turn take its answers as events, and that path now applies policies, so the prediction flips. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.188.0, `a1c61cd`). The `packages/` prefix is left out.

**Historical since 2027-01-02: it can't run behind the guard any more.** `harness/scripts/trueforge-guard.ts` now refuses every `user.tool_approval_policy` event for the `sessions` tools with a 403, on purpose: this Experiment showed that one sticky allow lets every later `get_chat_turn` run without asking, and those tools promise an Approval per call. TrueForge never sees the policy this Experiment posts, so P3 gets a 403 instead of the 409 E3 expects, the policy alone no longer answers `T1` (E4), and `T3` pauses again (E6). That would show the guard at work, not a change in TrueForge. The expectations below stay as written for the 2026-12-15 run on 0.188.0. Don't start TrueForge without the guard to re-run it; the guard's own tests (`harness/scripts/trueforge-guard.test.ts`) cover the refusal.

## What the source says

- The policy item is now `{ server_name, name, policy: { type: "allow_session", expire_at? } }`; 0.184 called the inner object `action` (`trueforge-core/src/core/events/schema.ts:116-135@a1c61cd`).
- `POST /sessions/{id}/turns` takes user messages only (`trueforge-core/src/agent-session/schemas/turn.ts:159-170@a1c61cd`).
- `POST /sessions/{id}/turns/{turn_id}/events` delivers the policy to the paused Turn, where `applyApprovalPolicies` sets it on every matching `ToolSet` and resolves the pending calls it covers, as `user.tool_approval` events of its own (`trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts:311-392@a1c61cd`). The policy event, those approvals and the MCP server's new `approval_policies` are all stored (`trueforge-core/src/agent-session/TurnHandle.ts:703-724@a1c61cd`).
- A finished Turn takes no events: the route answers 409 (`trueforge/src/apis/turns.ts:1843-1851@a1c61cd`).
- The next Turn builds each `ToolSet` with the previous Turn's `approval_policies` (`trueforge-core/src/agent-session/TurnResourceResolver.ts:289@a1c61cd`), so the allow carries forward. An `mcp.initialize` lists them only when the server is initialized again (`trueforge-core/src/core/mcp/convertMCPServers.ts:62-68@a1c61cd`).

## Setup

One inline Experiment Session on a copy of the registered Cartographer, on `glm-5-3-flash`. `get_chat_turn` is gated by name in the registered spec and is read-only. Every call asks for ids that don't exist (`ses_missing_approve_once`, `turn_missing_approve_once`), so an allowed call only reaches our server's not-found refusal. The policy names `{ server_name: "sessions", name: "get_chat_turn", policy: { type: "allow_session" } }`.

In order:

1. **P1**: `POST /turns` with the policy as the whole input, on the still-empty Session.
2. **T0**: a plain Turn ("Reply with exactly the word: ready.").
3. **P2**: `POST /turns` from `T0` with a `user.message` and the policy.
4. **P3**: `POST /turns/T0/events` with the policy, once `T0` has ended.
5. **T1**: a new message asking for one `get_chat_turn` call. If it pauses, the script answers it with **the policy alone**, posted to `T1`'s events: no `user.tool_approval`.
6. **T3**: a new message asking for the same call again, allowed from `## Approvals` if it pauses.

## Expectations

- **E1** **P1** is refused with a 400, since a policy isn't a user message, and the Session still has no Turn.
- **E2** **P2** is refused with a 400 too, and the Session still has only `T0`.
- **E3** **P3** is refused with a 409, since `T0` has ended, and stores nothing.
- **E4** The policy alone answers `T1`: the post answers 201, `T1` stores the `user.tool_approval_policy` event and an `allow` `user.tool_approval` for the paused call that the script never sent, and the call then runs (its response is our server's refusal, not "User denied tool call").
- **E5** The first call still pauses: `get_chat_turn` in **T1** waits for Approval before it runs.
- **E6** The allow is remembered: the same call in **T3** runs without pausing.
- **E7** An `mcp.initialize` stored after the policy lists `approval_policies` with `get_chat_turn`. If none is stored after it (the connection wasn't initialized again), this is `n/a`.

If E4 and E6 are met, `agent-loop.md` §5 (`allow_session` "is a working session-scoped always allow") holds again on 0.188, reached by a different route than §12 inferred: an answer to a paused Turn, not a Turn input item.

## Approvals

`get_chat_turn` is allowed, since the fake ids reach only the not-found refusal. The other gated sessions tools are denied, in case the model reaches for one.

- `get_chat_turn`: allow
- `fork_turn`: deny
- `rerun_turn`: deny
- `cancel_session`: deny
- `list_chat_events`: deny

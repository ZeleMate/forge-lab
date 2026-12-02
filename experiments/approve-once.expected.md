# approve-once: expected

Experiment 15 of the catalogue, added by [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9) to [What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12). Topic 6, Approvals: does `user.tool_approval_policy` with `allow_session` work end to end, before anything relies on it? `docs/research/agent-loop.md` §5 inferred that it does, and lists it as a Turn input in §12.

Written on 2026-12-02, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

The schema exists: `allow_session` with an optional `expire_at`, per `(server_name, name)` (`trueforge-core/src/core/events/schema.ts:104-133@235518c`), and a `ToolSet` skips the gate for a tool with a live policy (`trueforge-core/src/core/mcp/ToolSet.ts:153-163@235518c`). But nothing gets a policy into a `ToolSet`:

- `POST /sessions/{id}/turns` takes `user.message`, `user.tool_approval` and `user.tool_response` only (`trueforge-core/src/agent-session/schemas/turn.ts:141-147@235518c`).
- `POST /sessions/{id}/turns/{turn_id}/events` accepts the policy (`turn.ts:201-208@235518c`), mints ids and answers 201, but its store-and-apply step is commented out: "Persist + apply/wake land later" (`trueforge/src/apis/turns.ts:1078-1115@235518c`).
- `AgentThreadOrchestrator.applyApprovalPolicies` (`trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts:293-326@235518c`) is called only from tests.
- The other way in is carrying policies forward from the previous Turn's snapshot (`trueforge-core/src/agent-session/TurnResourceResolver.ts:228@235518c`, `ToolSet.ts:56-63@235518c`), which only holds what a `ToolSet` already had.

So the prediction is that `allow_session` can't be set at all.

## Setup

One inline Experiment Session on a copy of the registered Cartographer, on `glm-5-3-flash`. `get_chat_turn` is gated by name in the registered spec and is read-only. Every call asks for ids that don't exist (`ses_missing_approve_once`, `turn_missing_approve_once`), so an allowed call only reaches our server's not-found refusal. The policy names `{ server_name: "sessions", name: "get_chat_turn", action: { type: "allow_session" } }`.

In order:

1. **P1**: `POST /turns` with the policy as the whole input, on the still-empty Session.
2. **T0**: a plain Turn ("Reply with exactly the word: ready.").
3. **P2**: `POST /turns` from `T0` with a `user.message` and the policy.
4. **P3**: `POST /turns/T0/events` with the policy.
5. **T1**: a new message asking for one `get_chat_turn` call. If it pauses, it's allowed from `## Approvals` (Turn `T2`).
6. **T3**: a new message asking for the same call again, allowed again if it pauses.

## Expectations

- **E1** **P1** is refused with a 400, since a policy isn't a Turn input item, and the Session still has no Turn.
- **E2** **P2** is refused with a 400 too, and the Session still has only `T0`.
- **E3** **P3** answers 201 and echoes the policy back with a minted `id` and a `created_at`.
- **E4** The policy is never stored: no Turn of the Session has a persisted `user.tool_approval_policy` event.
- **E5** The policy has no effect: `get_chat_turn` in **T1** still pauses for Approval.
- **E6** An Approval answered `allow` isn't remembered either: the same call in **T3** pauses again.
- **E7** No `mcp.initialize` event in the Session lists `approval_policies`. They're added only when a `ToolSet` holds a policy (`trueforge-core/src/core/mcp/convertMCPServers.ts:64-67@235518c`).

If all seven are met, `agent-loop.md` §5 (`allow_session` "is a working session-scoped always allow", inferred), §12 (the policy as a Turn input item) and §14's open question 2 need a dated correction.

## Approvals

`get_chat_turn` is allowed, since the fake ids reach only the not-found refusal. The other gated sessions tools are denied, in case the model reaches for one.

- `get_chat_turn`: allow
- `fork_turn`: deny
- `rerun_turn`: deny
- `cancel_session`: deny
- `list_chat_events`: deny

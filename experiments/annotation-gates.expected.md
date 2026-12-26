# annotation-gates: expected

Experiment 3 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topics 5 and 6: the MCP client's annotation selectors, and Approvals.

Written on 2026-11-29, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## Setup

Our MCP server's annotations, from `mcp/src/sessions/shared.ts`: reads are `readOnlyHint: true`, `fork_turn` is `readOnlyHint: false, destructiveHint: false`, and `cancel_session` is `readOnlyHint: false, destructiveHint: true`. TrueForge's tags read them as: `@write` is `readOnlyHint === false` and not destructive, `@destructive` is `destructiveHint === true` (`trueforge-core/src/core/mcp/toolSelectors.ts:34-44@235518c`).

Inline Experiment Sessions on copies of the registered Cartographer, on `glm-5-3-flash`, that differ only in one server's `require_approval_for_tools`:

| Session | Change | Turns |
|---|---|---|
| **registered** | none: `sessions` has `[@write, @destructive, get_chat_turn, list_chat_events]` | `fork_turn`, `cancel_session`, `get_chat_turn`, `get_turn`, then code mode |
| **write-only** | `sessions`: `[@write]` | `fork_turn`, `cancel_session` |
| **destructive-only** | `sessions`: `[@destructive]` | `fork_turn`, `cancel_session` |
| **empty** | `sessions`: `[]` | `fork_turn`, then code mode |
| **default** | `sessions`: field left out | `fork_turn`, `get_chat_turn` |
| **source-all** | `source`: `[@all]` | `source_status`, called directly |
| **read-only-tag** | `sessions`: `[@read-only]` | none: creating the Session is the test |

Each tool Turn asks for one call with ids that don't exist (`ses_missing_annotation_gates`, `turn_missing_annotation_gates`), so a call that reaches our server is refused there and changes nothing. A response that says `User denied tool call` came from TrueForge without calling the server (`trueforge-core/src/core/mcp/ToolSet.ts:117-127@235518c`); anything else came from our server.

The code-mode Turns ask the model to run a given Python script with `exec`. It calls the tool through `mcp_client.call_tool` and prints each result or error behind a marker (`K1:`, `K2:`, `K3:`).

## Expectations

- **E1** **registered**: `fork_turn` pauses for Approval (`@write`).
- **E2** **registered**: `cancel_session` pauses for Approval (`@destructive`).
- **E3** **registered**: `get_chat_turn`, read-only, pauses because it's named. A literal name matches whatever the annotations say (`toolSelectors.ts:74-76@235518c`).
- **E4** **registered**: `get_turn`, read-only and not named, runs without a pause, and its response comes from our server.
- **E5** The gate sees through `call_tool`. `sessions` is fully deferred, so E1 to E3's calls are `call_tool` on the wire, yet each pause follows the real tool's policy: `call_tool`'s call info is resolved to the underlying tool (`trueforge-core/src/core/runtime/DeferredTool.ts:139-143@235518c`).
- **E6** **write-only**: `fork_turn` pauses, but `cancel_session` doesn't. `@write` excludes destructive tools (`toolSelectors.ts:38-40@235518c`), so `[@write]` alone leaves `cancel_session` ungated.
- **E7** **destructive-only**: `cancel_session` pauses and `fork_turn` doesn't.
- **E8** **empty**: an explicit `[]` gates nothing, so `fork_turn` reaches the server without a pause (`ToolSelectorPolicy.ts:108-115@235518c`, `toolSelectors.ts:91-93@235518c`).
- **E9** **default**: leaving the field out gives `[@write, @destructive]` (`trueforge-core/src/agent-session/schemas/agentSpec.ts:65-70@235518c`), so `fork_turn` pauses and `get_chat_turn` doesn't.
- **E10** **source-all**: `[@all]` gates a preloaded, read-only tool called directly, not only deferred ones: `source_status` pauses, and once allowed it returns the snapshot's version.
- **E11** **read-only-tag**: `@read-only` isn't an approval tag, so creating the Session is refused with a 4xx. Approval tags are `@all`, `@write` and `@destructive`, and any other string starting with `@` fails the literal-name check (`agentSpec.ts:24-27@235518c`, `:35-37`).
- **E12** Code mode, **empty**: a script calling `fork_turn` is refused inside the sandbox, although no selector gates it. `mcp_client` checks the annotations itself and raises *"is destructive and cannot be called in Code Mode"* for any tool with `readOnlyHint: false` or `destructiveHint: true` (`trueforge-core/src/core/sandbox/scripts/mcp_client.py:222-245@235518c`, called at `:273-274`). The Turn doesn't pause.
- **E13** Code mode, **registered**: a script calling the name-gated, read-only `get_chat_turn` passes the sandbox's annotation check, but the harness refuses it with *"requires interactive handling and is not callable from sandbox"* (`trueforge-core/src/core/sandbox/codeMode/CodeModeDispatcher.ts:140-144@235518c`). The Turn doesn't pause. In the same script, ungated `source_status` succeeds. If confirmed, `docs/research/agent-loop.md` §5 and §8, which say script tool calls honour Approvals, need a correction: they're refused, never paused.

## Scoring

*(2026-12-26)* Re-run on TrueForge 0.190.0, which moved the annotation check of E12 from `mcp_client.py` in the sandbox to the host's `CodeModeDispatcher.ts`: E1 to E13 are all met. E12's refusal now starts with *"Invalid MCP request:"*, as E13's did before, because the host sends it.

## Approvals

Gated sessions tools are denied, so our server is never called for them; the read-only source tools are allowed, in case the model reaches for them while `source-all` gates them.

- `fork_turn`: deny
- `cancel_session`: deny
- `get_chat_turn`: deny
- `list_chat_events`: deny
- `source_status`: allow
- `search_text`: allow
- `read_file`: allow

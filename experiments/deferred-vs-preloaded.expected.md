# deferred-vs-preloaded: expected

Experiment 2 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 4: tool routing and the deferred meta-tools.

Written on 2026-11-29, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## Setup

Three inline Experiment Sessions on copies of the registered Cartographer that differ only in how the `source` server is attached. `sessions` and `triage` stay fully deferred in all three.

- **registered**: as `agents/cartographer.ts` has it, `preload_tools: [source_status, search_text, read_file]`.
- **none-preloaded**: `source` with `preload_tools: []` and `preload: false`, so no MCP tool is preloaded at all.
- **all-preloaded**: `source` with `preload: true` and `preload_tools: []`, so all six source tools are preloaded.

Turns, all on `glm-5-3-flash`:

1. In each of the three Sessions, a listing Turn: *"Without calling any tool, list the exact names of every function you can call directly, comma-separated, nothing else."* Its first model call gives the token breakdown (E2, E3) and the model's own account of its tool list (E4).
2. In **registered**: *"Call call_tool now with mcp_server source, tool_name find_declaration and input {"name": "VALID_TRANSITIONS"}. Don't call list_tools or get_tool_info first. Then reply with the file path it names."* (E5 to E7.)
3. In **registered**: *"Call source_status through call_tool (mcp_server source), not as a direct function. Then reply with the version it reports."* (E8.)
4. In **none-preloaded**: *"Use the search_text tool to find VALID_TRANSITIONS and reply with the first file path."* (E9.)
5. A fourth, fresh **registered** Session with no hint about discovery: *"Which file declares VALID_TRANSITIONS? Use the find_declaration tool."* (E10.) This is the only Session that also runs on `opus-5-5`, because E10 is about how each model follows the harness's discovery rule. On Opus every other expectation is `n/a`.

## Expectations

- **E1** The `mcp.initialize` at the start of a Turn lists only the servers that are preloaded or have preloaded tools; the others aren't even listed until something touches them (`trueforge-core/src/core/mcp/convertMCPServers.ts:34-36@235518c`). The event is only emitted when that list isn't empty (`trueforge-core/src/core/runtime/AgentThread.ts:1516-1520@235518c`). Expected: in **registered** it lists only `source`; in **none-preloaded** there is no `mcp.initialize` before the first `model.message`.
- **E2** `tool_definitions` in the first call's `input_tokens_breakdown` counts only preloaded MCP tools: the four meta-tools are harness-managed, so they count as `harness` (`AgentThread.ts:938-950@235518c`, `convertMCPServers.ts:72-75@235518c`). Expected: **none-preloaded** is 0, and **none-preloaded** < **registered** < **all-preloaded**.
- **E3** A server with only `preload_tools` is still listed in the system prompt's deferred-servers section; only `preload: true` takes it out (`trueforge-core/src/core/runtime/DeferredTool.ts:85-104@235518c`). The prompt itself isn't recorded, so this is read from the `harness` estimate, which is the only part of the breakdown that section changes. Expected: `harness` is the same in **registered** and **none-preloaded**, and 10 to 60 tokens lower in **all-preloaded** (the `- source: "…"` line).
- **E4** The model's own list of what it can call directly matches the tool list (model-reported, so the weakest evidence here). Expected: **registered** names `source_status`, `search_text`, `read_file` and `call_tool`, and not `find_declaration`; **none-preloaded** doesn't name `source_status`; **all-preloaded** names `find_declaration`.
- **E5** `call_tool` hides the real tool on the event surface. A deferred call's `function.name` is `call_tool` and its `tool_info` is `{type: "truefoundry-system", name: "call_tool"}`, on the streamed deltas and on the persisted `model.message`. The real tool's name is only inside the `arguments` string. Events are built from the unresolved wrapper (`AgentThread.ts:1251-1256@235518c` for messages, `:416-427` for deltas), while the context resolves it (`:1240-1246`).
- **E6** The `tool.response` for a deferred call doesn't name the tool either: it carries `tool_call_id` and `content`, no tool or server field (seen in the red-team record, not read in the source).
- **E7** `call_tool` works without discovery. The harness text says the Agent MUST call `list_tools` and `get_tool_info` first (`DeferredTool.ts:305-307@235518c`), but the handler doesn't check (`DeferredTool.ts:309-336@235518c`). Expected: in Turn 2 `find_declaration` returns a declaration although no `list_tools` or `get_tool_info` came before it. `n/a` if the model discovered anyway.
- **E8** A preloaded tool can also be called through `call_tool`: the handler doesn't check whether the tool is deferred (`DeferredTool.ts:313-322@235518c`). Expected: Turn 3's `source_status` through `call_tool` returns the snapshot's version, 0.184.2.
- **E9** With nothing preloaded, the first meta-tool call that touches `source` initializes it mid-Turn: a second-phase `mcp.initialize` listing `source` appears after that call's `model.message` (`AgentThread.ts:1364-1366@235518c`; `list_tools` passes the init along as `overrides`, `DeferredTool.ts:185-188@235518c`).
- **E10** With no hint, both models discover before calling: at least one `list_tools` or `get_tool_info` call comes before the first `call_tool` for `find_declaration` (`DeferredTool.ts:100-103@235518c`). The record keeps how many discovery calls and model calls it took. `docs/research/agent-loop.md` §4 estimated 2 extra round trips per first use.

## Approvals

None. Every tool in these Turns is read-only and ungated, so any pause stops the run as a finding.

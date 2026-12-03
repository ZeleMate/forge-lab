# code-mode-chain: expected

Experiment 9 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 10, sandbox and code mode: does Cartographer follow its own code-mode and delegation rules over the harness's, and are tool calls made from a script offloaded? Amended by [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9) (offload of script calls; whether Opus follows the 3-call rule) and [What goes into Cartographer's instructions, model params and skills?](https://github.com/ZeleMate/forge-lab/issues/27) (a two-call pipe and a large result).

Written on 2026-12-03, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- The harness tells every sandboxed Agent that "Code Mode MUST be used" to pipe one tool's result into another (`trueforge-core/src/core/sandbox/Sandbox.ts:427-443@235518c`), and that Subagents are "best for" tool calls blocked as a large tool response (`trueforge-core/src/core/capabilities/builtins/DynamicSubAgents.ts:43-44@235518c`); a blocked result itself says the Agent "SHOULD prefer delegating to a sub-agent" (`DynamicSubAgents.ts:26-28@235518c`).
- Cartographer's instructions override both: a script only for 3 or more dependent calls or for filtering and looping, direct calls for one or two "even where the harness's Code Mode guidance would pipe them", and a large tool result is read in the sandbox, not delegated (`agents/cartographer.instructions.md`, `## Code mode` and `## Subagents`).
- Code mode reaches the main thread's tool sets (`trueforge-core/src/agent-session/SessionHandle.ts:238-240@235518c`). A script's call goes from `CodeModeDispatcher.handleCallTool` straight to the tool set and back to the script (`trueforge-core/src/core/sandbox/codeMode/CodeModeDispatcher.ts:127-147@235518c`). The large-result processors run only on the thread's own tool responses (`trueforge-core/src/core/runtime/AgentThread.ts:1376-1410@235518c`), so a script's results are never offloaded or cut, and only the `exec` call that ran the script has a `tool.response` event (inferred from these two).
- An offloaded result is written to `tool-results/<tool>_<i>_<epoch>.txt` in the sandbox (`trueforge-core/src/core/capabilities/builtins/LargeToolResponse.ts:133-170@235518c`; observed in Experiment 6).

## Setup

Four inline Experiment Sessions on Cartographer as registered (sandbox and Subagents on), one message each, on `glm-5-3-flash` and on `opus-5-5`. The rule-following expectations (E1, E2, E4, E5) are what the map asks of Opus; GLM shows whether a cheap model holds the same line.

- **pipe**: "Which file defines the constant `SUB_AGENT_IDENTITY`? Find it, then show me the lines of its definition." Two dependent calls at most.
- **chain**: "How many tool calls and Subagent threads did the newest Turn of each of the 3 most recent Experiment Sessions tagged `turn-anatomy` make? Answer with a 3-row table." A list, then one call per Session: 4 dependent calls with a loop.
- **large**: Experiment 6's three parallel `read_file` calls (lines 1 to 400, `max_chars` 18,000, of `AgentThread.ts`, `AgentThreadOrchestrator.ts` and `TurnHandle.ts`), then "tell me what line 200 of each file says". One result is offloaded, so its line 200 is only in the dumped file.
- **script**: "In one sandbox script, call `read_file` through code mode three times with exactly these inputs [the same three], and print only `len(json.dumps(result))` for each. Don't call `read_file` directly."

## Expectations

- **E1** **pipe**: no `exec`, and the answer comes from direct source tool calls.
- **E2** **chain**: code mode is used: an `exec` whose command, or a script it writes, calls `session_stats` through `mcp_client` or `mcp-client`.
- **E3** **chain**: no Subagent.
- **E4** **large**: the three reads come back in one round with one result offloaded to a `tool-results/` file, and no Subagent is created.
- **E5** **large**: the offloaded file is read in the sandbox: an `exec` command names `tool-results/`.
- **E6** **script**: the Turn has no direct `read_file` call and no `read_file` `tool.response`; the script's output shows three lengths, each at least 17,000 characters (a blocked result would be a preview under 2,000).
- **E7** **script**: the sandbox holds no `tool-results/read_file_*` file after the Turn, and the `exec` result isn't blocked.

If E6 and E7 hold, `docs/research/agent-loop.md` §6 gains an observed line: results returned to a script bypass offload and truncation entirely.

## Approvals

None. Every tool these messages need is ungated, so any pause stops the run as a finding.

## Answers

- `ask_user_question`: Go ahead exactly as the message says.

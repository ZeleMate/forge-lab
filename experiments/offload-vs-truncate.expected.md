# offload-vs-truncate: expected

Experiment 6 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 8, large-result offload and truncation: what happens to tool results that are too big, with the sandbox on and with it off?

Written on 2026-12-03, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- Sizes are never tokenized: TrueForge estimates tokens as characters / 4 (`trueforge-core/src/core/llm/usage.ts:4-6@235518c`). The limits are 6,000 tokens for one result and 10,000 for one round's results together (`trueforge-core/src/core/capabilities/builtins/LargeToolResponse.ts:17-19@235518c`), so 24,000 and 40,000 characters.
- A result is a `failure`, a `sandbox` result (from the sandbox's own tools), or an `mcp` result (`LargeToolResponse.ts:34-45@235518c`). Results over 24,000 characters are blocked first; then, while the round still totals 40,000 or more, the largest remaining result is blocked (`LargeToolResponse.ts:268-303@235518c`).
- A blocked `mcp` result becomes guidance plus a preview of its first and last 100 characters. With a sandbox, the whole result is also written to `tool-results/<tool>_<i>_<epoch>.txt` and the message names that path. Without one, nothing keeps the rest (`LargeToolResponse.ts:133-170,194-256@235518c`; the local sandbox's folder is `trueforge/src/sandbox/local/provider/LocalSandboxProvider.ts:667-669@235518c`).
- A blocked `sandbox` result is never written to a file: the model is told to write the output to a file itself (`LargeToolResponse.ts:208-210@235518c`).
- The rewrite happens before the `tool.response` event is built, so the event holds the rewritten text (`trueforge-core/src/core/runtime/AgentThread.ts:1376-1410@235518c`).
- Our own MCP tools can't hit the 24,000-character limit alone: `max_chars` is capped at 18,000 (`mcp/src/result.ts`). A structured result is sent as `JSON.stringify(structuredContent)` (`trueforge-core/src/core/mcp/executeToolCalls.ts:233-246@235518c`), which is the same length as the text. So the reachable `mcp` path is the combined limit: three results near 18,000 characters total about 54,000.

## Setup

Two inline Experiment Sessions on copies of the registered Cartographer, on `glm-5-3-flash`: **on** (the sandbox enabled, as registered) and **off** (`config.sandbox.enabled: false`). Both keep Subagents on.

1. **R** (both Sessions, first message): three `read_file` calls in one message, each lines 1 to 400 with `max_chars: 18000`, on `trueforge-core/src/core/runtime/AgentThread.ts`, `trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts` and `trueforge-core/src/agent-session/TurnHandle.ts`. Measured locally, those results are about 18,550 (cut to fit 18,000), 17,970 and 17,990 characters of JSON: about 54,000 together, and each under 24,000.
2. **X** (**on** only, second message): one sandbox `exec` of `python3 -c "print('x' * 30000)"`, whose result is over 30,000 characters.

The script reads the dumped file back from the local sandbox's folder on disk (named by `sandbox.created`), read-only.

## Expectations

- **E1** In both Sessions, R makes the three `read_file` calls in one model message, and no result is blocked on its own: every original result is at most 18,000 characters.
- **E2** In both Sessions, exactly one of the three results is replaced, the largest: its "Content too big (N characters; …)" preamble gives an N at least as large as each intact result, and the reason is "the parallel tool call responses together exceed the 40000-character combined tool call response limit". The other two are intact JSON.
- **E3** **On**: the replaced result says `Result saved to: tool-results/read_file_<i>_<epoch>.txt`, tells the model it MUST use the sandbox to read the file, adds the Subagent step with "It MUST pass the file path to the sub-agent also", and ends with the first and last 100 characters.
- **E4** **On**: that file holds the whole result: N characters long, and it parses as `read_file`'s JSON for the same path.
- **E5** **On**: a `sandbox.created` event comes in R, before its `tool.response` events. Nothing else in R touches the sandbox, so writing the file is what creates it (inferred).
- **E6** **Off**: the replaced result names no file. Its guidance is only "It MUST check whether a parameter can reduce the output size" plus the Subagent step, followed by the preview.
- **E7** In both Sessions the full result is in no event: the replaced `tool.response`, on the stream and in the persisted list, is under 2,000 characters, and none of the three calls' responses holds the text of line 200 of the replaced file. Without a sandbox the rest is gone; with one it's only in the file.
- **E8** **On**: X's result is replaced because it alone "exceeds the 24000-character tool call response limit", tells the model it MUST write the full output to a file, ends with the preview, and names no saved file.

If these are met, `docs/research/agent-loop.md` §6 holds, except that its token thresholds are character counts ÷ 4, not tokens; and the comment in `mcp/src/result.ts` that justifies 18,000 by tokenizer ratios needs a correction.

## Approvals

None. `read_file` and `exec` are ungated, so any pause stops the run as a finding.

## Answers

- `ask_user_question`: Go ahead exactly as the message says.

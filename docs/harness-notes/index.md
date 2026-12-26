# Harness Notes

Progress of the two tracks against the Experiment catalogue, as decided in [What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12). The topic files and their prose are the user's own.

## Track A topics

| # | Topic | Experiments | Notes |
|---|---|---|---|
| 1 | Turn loop as a state machine | 1, 14, 14b | not started |
| 2 | Persistence and the session tree | 11, 12 | not started |
| 3 | Streaming event protocol | 1, 10 | not started |
| 4 | Tool routing and deferred meta-tools | 2 | not started |
| 5 | MCP client | 3 | not started |
| 6 | Approvals | 3, 4, 15 | not started |
| 7 | Compaction | 5 | not started |
| 8 | Large-result offload and truncation | 6 | not started |
| 9 | Subagents | 7, 8 | not started |
| 10 | Sandbox and code mode | 9 | not started |
| 11 | Model provider layer | 13 | not started |
| 12 | Agent spec and configuration | 11 | not started |

Track B, TypeScript as TrueForge uses it (`typescript.md`): not started.

## Experiments

Each one is `experiments/<name>.ts` with `<name>.expected.md`, written before the first run, and its record in `experiments/<name>-results/<model>/observed.json`.

| # | Experiment | Topics | Status |
|---|---|---|---|
| 1 | [`turn-anatomy`](../../experiments/turn-anatomy.expected.md) | 1, 3 | Run on 2026-11-28. GLM: 7 met, E6 not met, 2 n/a. Opus: 8 met, E6 and E7 not met. |
| 2 | [`deferred-vs-preloaded`](../../experiments/deferred-vs-preloaded.expected.md) | 4 | Run on 2026-11-29. GLM: 9 met, E7 n/a. Opus (E10 only): E10 met, the rest n/a. |
| 3 | [`annotation-gates`](../../experiments/annotation-gates.expected.md) | 5, 6 | Run on 2026-11-30, and again on 2026-12-26 on 0.190.0, which moved the check on a script's tool calls from the sandbox to the host. GLM: 13 met both times. |
| 4 | [`approval-pause-resume`](../../experiments/approval-pause-resume.expected.md) | 6 | Rewritten for TrueForge 0.185's paused Turns and run on 2026-12-16 on 0.188.0. GLM: 8 met (E8 after a rescore: the check matched one of the two wordings of the same 409), approved by the user in TrueForge's UI (our chat app can't open inline Experiment Sessions). The Approval now resumes the same Turn, and a second answer after it ends is refused. |
| 5 | [`forced-compaction`](../../experiments/forced-compaction.expected.md) | 7 | Run on 2026-12-03. GLM: 5 met; E1, E2, E6 and E9 not met. Compaction counts an estimate of messages added since the last call, so it isn't one step late, and a trigger near the fixed prompt compacts twice. |
| 6 | [`offload-vs-truncate`](../../experiments/offload-vs-truncate.expected.md) | 8 | Run on 2026-12-03. GLM: 8 met, sandbox on and off. |
| 7 | [`subagent-cap`](../../experiments/subagent-cap.expected.md) | 9 | Run on 2026-12-03, twice. Latest GLM run: 4 met; E1, E2 and E6 not met. It ignored the cap of 3 and made 6 Subagents; the first run kept to 3, so on GLM the cap held in 1 of 2 runs. 6 Subagents ran as a batch of 5, then the 6th, in both. The main thread streams an empty `tool.response` as each Subagent ends. On Opus, run twice: the cap held both times (0 Subagents, one search over all six folders; then 3, with the other three offered for the next Turn). Latest Opus run: 6 of 7 met, E6 not met. |
| 8 | [`subagent-blindness`](../../experiments/subagent-blindness.expected.md) | 9 | Run on 2026-12-03, twice. Latest GLM run: 6 met; E3, E5 and E9 not met. Subagents see the skills list but not the instructions or the conversation. With the template, the parent's brief dropped the user's four report items, so the Subagent was never asked about skills or tools; the free Session's Subagent quoted the skill marker. Without the template the brief still asked for `path:line@sha7`, taught by `## Claims`. |
| 9 | [`code-mode-chain`](../../experiments/code-mode-chain.expected.md) | 10 | Run on 2026-12-03. GLM and Opus: 7 met each. The instructions beat the harness on code mode and delegation; a script's tool calls are never offloaded. |
| 10 | [`sse-drop-resume`](../../experiments/sse-drop-resume.expected.md) | 3 | Run on 2026-12-04. GLM: 9 met. Dropping the stream doesn't stop the Turn; the drop plus a resume from its last id equals the full replay, event for event. `Last-Event-ID` beats the query. A finished Turn is resumable for about 240 s (412 at 245 s), and a cursor at the end hangs open. |
| 11 | [`rerun-with-new-spec`](../../experiments/rerun-with-new-spec.expected.md) | 2, 12 | Run on 2026-12-04. GLM: 9 met, E9 not met. After a `PATCH`, a re-run and the old branch both get the new instructions: the system prompt is rebuilt from the Session's spec on every Turn. A Turn records its model name and params in `state.output.model`, but not the instructions. Cartographer's `rerun_turn` merged its `config_patch` and kept the earlier change. |
| 12 | [`self-cancel`](../../experiments/self-cancel.expected.md) | 2 | Run on 2026-12-04. GLM: 4 met; E2, E3, E5 and E9 not met; E7 n/a. `cancel_session` on its own Session was refused after the Approval, and GLM wouldn't pass a fake `caller_session_id` at all. A cancel answers at once but waits for a running sandbox `exec`, which keeps its result. A Turn frozen by the next one leaves its call open, and the next Turn's dummy reply to it isn't persisted. |
| 13 | [`cache-hits`](../../experiments/cache-hits.expected.md) | 11 | Run on 2026-12-04. GLM, run twice: E1, E3, E6 and E7 met both times; E4 met in the second run only; E2 and E5 not met. Opus: E1, E6, E7 and E8 met. Cache reads come in 64-token blocks and are hit-or-miss per request on GLM (OpenRouter's provider choice, inferred), so a Turn's later calls don't reliably hit. A new Turn and a new Session can reuse the prefix, since the system prompt carries nothing per-Session. A nonce in the instructions left 4,032 tokens cacheable, the harness part. Cache writes and cost never reach TrueForge. Opus never caches (no `cache_control` on the custom provider), and its first call is now 8,656 input tokens. |
| 14 | [`limits`](../../experiments/limits.expected.md) | 1 | Run on 2026-12-04. GLM: 5 met. At `iteration_limit: 3` a Turn makes 3 model calls, then ends `error` ("You have reached iteration limit of 3, please request again") with no closing answer; the next Turn gets the full limit again. The execution timeout defaults to 3600 s, not 600 s (only a doc comment says 600): a 672 s Turn of 13 sandbox sleeps ended `done`. |
| 14b | [`limits-cut`](../../experiments/limits-cut.expected.md) | 1 | Run on 2026-12-05 on a server started with `SERVER_EXECUTION_TIMEOUT_SECONDS=90 bun run start` in `harness/` (plus the MCP server by hand), the same setting `bun run dev -- --execution-timeout 90` passes. GLM, run twice (E5 timed from event times in the second run): 6 met. `cancelled`, `server-execution-timeout`, with metrics, and `turn.done` closes the stream. The cut waits for a running `exec`: one started at 61 s finished at 111 s, kept its result, and the Turn ended then. The next Turn ended `done`. |
| 15 | [`approve-once`](../../experiments/approve-once.expected.md) | 6 | Rewritten for TrueForge 0.185's paused Turns and run on 2026-12-15 on 0.188.0. GLM: 6 met, E7 n/a (no `mcp.initialize` was stored after the policy). An `allow_session` policy now answers the paused call, and the same call in a later Turn runs without pausing. |

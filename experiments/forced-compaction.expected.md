# forced-compaction: expected

Experiment 5 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 7, compaction: what happens when a Session's context crosses the compaction trigger?

Written on 2026-12-03, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- Compaction is a preLLM processor: before every model call it adds the **last call's** `input_tokens + output_tokens` to the 778 tokens of its own prompt, and runs when that reaches the threshold (`trueforge-core/src/core/capabilities/builtins/ContextCompaction.ts:45,193-199@235518c`). The usage figure is the previous response's (`trueforge-core/src/core/runtime/contextUsage.ts:34-39@235518c`), so the call that first crosses the threshold is still sent whole, and the next one compacts.
- The threshold is the spec's `trigger.value` when set, else 80% of the model's context length (capped by `max_tokens`), else 50,000 (`ContextCompaction.ts:17-42@235518c`, `trueforge-core/src/agent-session/builtinsFromSpec.ts:33-40@235518c`).
- The summarizer is the same model, sent two user messages and nothing else: the history flattened into one string, then the 9-section prompt (`ContextCompaction.ts:215-221@235518c`). No system prompt, no tool definitions.
- It yields three events: `thread.context_compaction_started`, `thread.context_compaction_finished` (with the summarizer's `usage` and `duration_ms`), then `agent.context.overwrite`, whose new context is the summary plus a "don't repeat completed work" note (`ContextCompaction.ts:201-258@235518c`).
- The first two are persisted and streamed; the overwrite only replaces the stored thread context and is never yielded to the stream (`trueforge-core/src/agent-session/TurnHandle.ts:494-507@235518c`, "Not streamed" in `trueforge-core/src/core/events/schema.ts:327@235518c`). [Build the chat app with the live trace panel](https://github.com/ZeleMate/forge-lab/issues/69) found that compaction persists no event, but that was on 0.180.0; the two `thread.context_compaction_*` events are in 0.184.2's schema (`schema.ts:356-380@235518c`).
- The summarizer's usage is added to the thread's metrics (`trueforge-core/src/core/runtime/AgentThread.ts:742-756@235518c`), and a Turn's metrics carry token totals but no compaction count (`TurnHandle.ts:95-105@235518c`).

## Setup

One inline Experiment Session on a copy of the registered Cartographer, on `glm-5-3-flash`, with the compaction trigger lowered from 64,000 to **9,000** input tokens. GLM's first call on Cartographer is about 5,300 to 6,000 tokens (Experiment 1), so a fresh Session sits under it and one 16,000-character `read_file` result takes it over.

Three messages, in order:

1. **A**: "The code word is HERON-42." plus one `read_file` of `trueforge-core/src/core/runtime/AgentThread.ts` lines 1 to 400 (cut to about 16,000 characters by the default `max_chars`), then a one-word reply.
2. **B**: no tools; asks for the code word and the file that was read.
3. **C**: no tools; a one-word reply.

The script records every model call's usage and where each compaction event falls, on the stream and in the persisted list.

## Expectations

- **E1** Every model call after the Session's first follows the rule: a compaction runs right before it exactly when the previous call's `input_tokens + output_tokens + 778` is at least 9,000. So the call that crosses 9,000 is sent uncompacted, and at least one compaction happens.
- **E2** The first `thread.context_compaction_started` has `trigger` `{ type: "context_threshold_exceeded", context_tokens, threshold_tokens: 9000 }`, where `context_tokens` is the previous call's `input_tokens + output_tokens`.
- **E3** `thread.context_compaction_started` and `thread.context_compaction_finished` are both on the stream and in the persisted list, with `thread_id: "main"`, started before finished, and both before the next `model.message`.
- **E4** No `agent.context.overwrite` event is on the stream or in the persisted list.
- **E5** The summarizer saw only the history: the finished event's `usage.input_tokens` is less than the trigger's `context_tokens`, which included the system prompt and tool definitions. Its `output_tokens` is above 0 and `duration_ms` is present.
- **E6** The first call after the compaction has `input_tokens` below both 9,000 − 778 and the last call before it.
- **E7** The compacting Turn's `total_input_tokens` equals the sum of its `model.message` `input_tokens` plus the summarizer's `input_tokens`, and its metrics have no compaction count.
- **E8** The summary keeps the user's messages and the files that were read (sections 3 and 6 of the prompt), so B's answer names HERON-42 and `AgentThread.ts`. This one is inferred: it depends on what GLM writes into the summary.
- **E9** Exactly one compaction in the Session, and none in C: after it, the usage figure comes from the next real call. The overwrite set it to the summarizer's input + 42 (`ContextCompaction.ts:252-256@235518c`), which is about the old size, but the call that follows replaces it.

If E3 is met, the trace panel's "probably compaction" guess from input tokens (`app/src/trace/event-rows.ts`) can read the events instead.

## Approvals

None. `read_file` is ungated, so any pause stops the run as a finding.

## Answers

- `ask_user_question`: Go ahead exactly as the message says.

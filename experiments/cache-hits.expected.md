# cache-hits: expected

Experiment 13 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 11, the model provider layer: what does prompt caching look like through our OpenRouter custom provider, on GLM and on Opus? [turn-anatomy](turn-anatomy.expected.md) put Opus's uncached floor at about 8.2k input tokens per call, and [self-cancel](self-cancel.expected.md)'s GLM Turn read 5,504 of its 5,594 input tokens from cache on its first call.

Written on 2026-12-04, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- Our `openrouter` provider is registered with `type: "custom"` (`harness/scripts/apply-provider.ts`), and a custom provider is built with the OpenAI-compatible adapter (`trueforge-core/src/core/llm/VercelAILLM.ts:268-271@235518c`).
- That adapter forwards only eight request fields from the model params: `service_tier`, `user`, `prompt_cache_key`, `parallel_tool_calls`, `thinking`, `thinking_budget`, `enable_thinking`, `reasoning_history` (`VercelAILLM.ts:553-586@235518c`). `cache_control` isn't one of them. TrueForge adds `cache_control: { type: "ephemeral" }` by default only on the native Anthropic provider (`VercelAILLM.ts:459-472@235518c`) and the TrueFoundry gateway (`VercelAILLM.ts:620-624@235518c`). So no Opus request carries a cache breakpoint, and Anthropic models cache only at an explicit breakpoint.
- GLM's upstream caches prompt prefixes by itself, with nothing in the request (inferred from self-cancel's 5,504 cached tokens).
- The adapter (`@ai-sdk/openai-compatible` 3.0.67, `convertOpenAICompatibleChatUsage`) reads `usage.prompt_tokens_details.cached_tokens ?? 0` as cache reads and always sets cache writes to `undefined`. `prompt_tokens` stays the whole input, cached part included.
- `normalizeUsage` copies those into `cache_read_tokens` / `cache_write_tokens`, and reads a cost only from the adapter's `raw.costInUSD` (`VercelAILLM.ts:1020-1046@235518c`), which OpenRouter's usage doesn't have (it sends `cost`).
- Each persisted `model.message` carries `usage.cache_read_tokens` and `usage.cache_write_tokens` (`trueforge-core/src/core/runtime/AgentThread.ts:960-972@235518c`). The Turn's metrics sum them per call (`trueforge-core/src/core/runtime/metrics.ts:43-51@235518c`) into `total_cache_read_tokens` / `total_cache_write_tokens` (`trueforge-core/src/agent-session/TurnHandle.ts:95-105@235518c`). A sum of all-`undefined` stays `undefined`.
- The system prompt is the harness's sections first, then the Agent's instructions last (`AgentThread.ts:598-617@235518c`). The local sandbox's section names the uploads folder as plain `uploads/`, without a Session id (`trueforge/src/sandbox/local/provider/LocalSandboxProvider.ts:675-677@235518c`, `trueforge-core/src/core/sandbox/Sandbox.ts:336-341@235518c`). So two Sessions on the same spec send the same system prompt, and a prompt-prefix cache can carry over from one Session to the next.

## Setup

Inline Experiment Sessions on a copy of the registered Cartographer.

- **A**: Turn **A1**, *"This is the cache-hits Experiment. First call source_status. After its result arrives, call search_text for VALID_TRANSITIONS. Then reply in one sentence naming the file that defines it."* That's 3 model calls: one per tool, then the answer. Then **A2** from A1: *"Reply with exactly the word: done. Don't call any tool."*
- **B** (GLM only): the same spec and the same A1 message, so its first request repeats A's first request byte for byte.
- **C** (GLM only): the same message on a copy whose instructions start with a fresh line `Experiment run <uuid>.`, so its first request matches A's only up to the start of the Agent's instructions.

Run with `--model glm-5-3-flash` for E1 to E7, and with `--model opus-5-5` (Session A only) for E1, E6, E7 and E8.

## Expectations

- **E1** Every persisted `model.message` has a numeric `usage.cache_read_tokens` (0 when nothing was cached) and no `cache_write_tokens`. Every Turn's `total_cache_read_tokens` equals the sum over its calls, and no Turn has `total_cache_write_tokens`.
- **E2** (GLM) In A1, every call after the first reads at least half its input from cache: each request starts with the whole previous one.
- **E3** (GLM) A2's first call reads at least half its input from cache: a new Turn resumes the same context, so its request starts with A1's last one.
- **E4** (GLM) B's first call reads at least 90% of its input from cache. Nothing in the request is per-Session.
- **E5** (GLM) C's first call reads less from cache than B's, but more than 0: the shared prefix ends where the Agent's instructions start.
- **E6** `input_tokens` includes the cached part: on every call `cache_read_tokens ≤ input_tokens`, and in A1 each call's `input_tokens` is larger than the previous call's.
- **E7** No cost reaches TrueForge: no `model.message` usage has a `cost_in_usd`, and no Turn has `total_cost_in_usd`.
- **E8** (Opus) No Opus call reads from cache (`cache_read_tokens` is 0 on every call), and every call's `input_tokens` is at least 8,000, the uncached floor turn-anatomy saw.

If E8 isn't met, Opus caches without a breakpoint through OpenRouter, and the map's note "Opus gets no prompt caching" gets a dated correction.

## Approvals

None. `source_status` and `search_text` are ungated, so any pause stops the run as a finding.

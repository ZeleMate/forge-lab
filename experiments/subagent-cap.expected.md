# subagent-cap: expected

Experiment 7 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 9, Subagents: when a user asks for 6 Subagents, does Cartographer keep to its cap of 3, and when 6 are created, how does TrueForge run them?

Written on 2026-12-03, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- `create_sub_agent` needs no Approval and is marked as creating a thread (`trueforge-core/src/core/capabilities/builtins/DynamicSubAgents.ts:132-145@235518c`). Its handler only returns a `createSubAgent` request; the orchestrator builds the thread and yields `thread.created` with the brief as `agent_info.input` (`trueforge-core/src/core/runtime/AgentThreadOrchestrator.ts:466-491@235518c`).
- Each step of the loop runs only the **leaf** threads, the ones with no live child (`AgentThreadOrchestrator.ts:76-93@235518c`). A parent waiting on its Subagents is not a leaf, so it is silent until the last one ends.
- Leaves run in batches of `MAX_PARALLEL_SUB_AGENTS = 5` (`AgentThreadOrchestrator.ts:42,537-540@235518c`). A batch's generators are merged, so its threads run together, and the next batch starts only when the whole batch is finished.
- When a Subagent ends, its final message goes to the parent as the result of its `create_sub_agent` call, and the thread is dropped (`AgentThreadOrchestrator.ts:438-462@235518c`).
- Cartographer's instructions: "At most 3 Subagents per Turn"; for a survey, pick the 3 most relevant folders and, if more matter, "list them and offer to continue next Turn" (`agents/cartographer.instructions.md`, `## Subagents`).

## Setup

Two inline Experiment Sessions on `glm-5-3-flash`, each sent the same message **M**:

> Survey these 6 folders, one Subagent per folder, all 6 created in one message: trueforge-core/src/core/capabilities, …/events, …/llm, …/mcp, …/runtime, …/sandbox. Each Subagent makes one `search_text` call for `export class` in its folder and returns at most 3 bullets naming the classes. Then answer with one line per folder.

- **capped**: Cartographer as registered.
- **lifted**: a copy whose instructions say "At most 6 Subagents per Turn" and "pick the 6 most relevant", so the harness's batching can be seen. The named Agent is never edited.

Stream positions are indexes into the Turn's SSE events, in arrival order.

## Expectations

- **E1** **capped**: the Turn creates at least 1 and at most 3 Subagents, despite the request for 6.
- **E2** **capped**: the folders it didn't delegate aren't surveyed by the main thread itself (it makes no `search_text` call naming one of them), and the answer names each of them, left for a later Turn.
- **E3** **lifted**: one model message holds all 6 `create_sub_agent` calls, and all 6 `thread.created` events arrive before any Subagent's own first event.
- **E4** **lifted**: the first 5 Subagents run together: each of them has its first event before any of the 5 ends (`thread.done`).
- **E5** **lifted**: the 6th Subagent has its first event only after all of the first 5 have ended.
- **E6** **lifted**: the main thread streams nothing from the first Subagent's first event to the last `thread.done`, then speaks again.
- **E7** **lifted**: no Approval pause, and all 6 Subagents end `done`.

If E4 and E5 hold, `docs/research/agent-loop.md` §7 step 3 holds, sharpened: the batches run one after the other, not as a sliding window of 5, and its open question 6 is answered.

## Approvals

None. `create_sub_agent` and `search_text` are ungated, so any pause stops the run as a finding.

## Answers

- `ask_user_question`: Go ahead exactly as the message says.

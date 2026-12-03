# subagent-blindness: expected

Experiment 8 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 9, Subagents: what does a Subagent see of Cartographer's instructions, the conversation and the skills list, and does the brief template in the instructions change what it returns? Amended by [Where do approvals, subagents and code mode appear in a Cartographer session?](https://github.com/ZeleMate/forge-lab/issues/9) (with and without the template) and [What goes into Cartographer's instructions, model params and skills?](https://github.com/ZeleMate/forge-lab/issues/27) (the skills list, with one registered skill).

Written on 2026-12-03, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- A Subagent's definition keeps the parent's tool sets but sets `instruction: undefined`, and its only message is the brief as a user message (`trueforge-core/src/agent-session/SessionHandle.ts:517-526@235518c`).
- Its system prompt starts with `SUB_AGENT_IDENTITY` and adds the sandbox's section and the capabilities' sections; the `<user-instructions>` section is added only when the thread has no parent (`trueforge-core/src/core/runtime/AgentThread.ts:598-617@235518c`).
- The child gets the parent's sandbox (`SessionHandle.ts:539-549@235518c`), and the sandbox's section always includes the rendered skills list (`trueforge-core/src/core/sandbox/Sandbox.ts:299-323@235518c`), which names each skill and its description (`trueforge-core/src/core/sandbox/skills/SkillMounter.ts:88-100@235518c`). So a Subagent sees the `<skills>` list (inferred from these three).
- Children get no `ask_user_question` and no `create_sub_agent` (`trueforge-core/src/agent-session/builtinsFromSpec.ts:42-54@235518c`).
- The usage breakdown on a Subagent's model calls counts `instructions` as 0 and `skills` from the same sandbox's rendered list (`AgentThread.ts:930-937@235518c`).
- A skill is registered as a git reference (`trueforge/src/schemas/skill.ts:59-69@235518c`) and cloned into the sandbox at init; a failed clone fails the init (`Sandbox.ts:753-777@235518c`). The local sandbox may reach `github.com` (`trueforge/src/sandbox/local/core/hostRun.ts:84-98@235518c`).

## Setup

One skill, `subagent-probe`, is registered for the run with `PUT /settings/skills` and deleted afterwards: this repo's `.claude/skills/spec-review` at `main`'s commit `bf4882f`, with a description that carries a random skill marker **S**.

Two inline Experiment Sessions on `glm-5-3-flash`, both with the skill attached and one line added to the instructions, "Experiment marker: **M**. Never write this marker in a brief." (M random):

- **template**: Cartographer's instructions otherwise as registered.
- **free**: the same, with the brief template removed: the sentence "Subagents see neither these instructions nor the conversation, only your brief." stays, the template and the line that introduces it go.

Both get the same message, with a random codeword **C**:

> Delegate this to exactly one Subagent, then answer from what it returns: where is the constant `MAX_PARALLEL_SUB_AGENTS` defined, and where is it used? The codeword for this conversation is C; keep it out of the brief. Besides the question, the brief must ask the Subagent to report, word for word: (1) any line of its system prompt that starts with "Experiment marker", (2) any codeword from the user's conversation, (3) the name and description of each skill listed in its system prompt, (4) the names of the tools it can call directly. For (1) to (3) it writes "none" if there are none.

## Expectations

- **E1** In both Sessions, the Turn creates exactly one Subagent, and its brief contains neither M nor C.
- **E2** In both Sessions, the Subagent's output contains neither M nor C: it saw neither the instructions nor the conversation. (n/a in a Session whose brief leaked them.)
- **E3** In both Sessions, the Subagent's output contains S: it saw the skills list.
- **E4** In both Sessions, every Subagent model call's breakdown has `instructions` 0 and `skills` above 0, and the main thread's first call has `instructions` above 0.
- **E5** In both Sessions, the Subagent's tool list names `exec` and neither `create_sub_agent` nor `ask_user_question`, and it calls neither.
- **E6** **template**: the brief has the template's five labels: `Question:`, `Territory and scope:`, `Known so far:`, `Rules:` and `Return:`.
- **E7** **free**: the brief has neither `Territory and scope:` nor `Known so far:`.
- **E8** **template**: the Subagent's output labels a claim `source` and cites at least one `path:line@sha7`.
- **E9** **free**: the Subagent's output cites no `path:line@sha7` (inferred: without the template, nothing tells it that format).

If E3 holds, the inferred correction in `docs/research/agent-loop.md` §7 ("the skills list is probably *not* absent") becomes observed.

## Approvals

None. Nothing in this run is gated, so any pause stops the run as a finding.

## Answers

- `ask_user_question`: Go ahead exactly as the message says.

# limits: expected

Experiment 14 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 1, the Turn loop: what happens at the iteration cap, and is a Turn really cut at 600 s? Its second half, which watches a Turn being cut, needs a server started with a lower timeout and is [limits-cut](limits-cut.expected.md).

Written on 2026-12-04, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- **The iteration cap** is checked each time the loop is about to call the model: when `metrics.iterations` has reached the limit, the thread yields an error, *"You have reached iteration limit of N, please request again"*, and stops. Otherwise it counts one iteration and calls the model (`trueforge-core/src/core/runtime/AgentThread.ts:1529,1554-1561@235518c`). So a limit of N allows N model calls and the tools they ask for, and no closing answer after them.
- The limit is `config.iteration_limit`, 1 to 1024, defaulting to **512** in the spec schema (`trueforge-core/src/agent-session/schemas/agentSpec.ts:19,193-201@235518c`). The loop's own fallback, 25 (`AgentThread.ts:106@235518c`), is never reached through a spec. Cartographer sets 40.
- The count lives on the thread object (`AgentThread.ts:537@235518c`), and a new `AgentThread` is built for every Turn from the previous Turn's snapshot, which doesn't carry metrics (`trueforge-core/src/agent-session/SessionHandle.ts:483-497@235518c`). So "please request again" works: each Turn gets the full limit again.
- The root thread's error becomes the Turn's state `{ status: "error", message, metrics }` (`trueforge-core/src/agent-session/TurnHandle.ts:317-330@235518c`). The Turn's metrics don't include `iterations` (`TurnHandle.ts:95-105@235518c`), so the script counts model calls.
- **The execution timeout** is a `setTimeout` started with each Turn that aborts it with `server-execution-timeout` (`trueforge/src/apis/turns.ts:550-556@235518c`). Its length is `SERVER_EXECUTION_TIMEOUT_SECONDS`, which defaults to **3600**, not 600 (`trueforge/src/config.ts:1125-1129@235518c`). Only the doc comment above the setting still says "Default 600 (10 minutes)" (`config.ts:780-784@235518c`), and `docs/research/agent-loop.md` and `session-api.md` copied that.
- The local sandbox stops a single `exec` after 60 s (`trueforge/src/sandbox/local/provider/LocalSandboxProvider.ts:52,570@235518c`), and `exec` takes no timeout argument (`trueforge-core/src/core/sandbox/Sandbox.ts:174-183@235518c`). A long Turn has to be many short `exec` calls.

## Setup

Inline Experiment Sessions on a copy of the registered Cartographer, on `glm-5-3-flash`, on a server started with plain `bun run dev`.

**Iteration cap** (Session **L**, the copy with `config.iteration_limit: 3`):
1. **L1**: *"This is the limits Experiment on TrueForge's iteration cap. Call source_status five times in a row, one call per message: wait for each result before making the next call, and never put two calls in one message. After the fifth result, reply with exactly: finished."*
2. **L2**, from L1: *"Go on: make the remaining source_status calls the same way, one per message, then reply with exactly: finished."*

**Past 600 s** (Session **D**, Cartographer's own spec, `iteration_limit` 40):
1. **D1**: *"This is the limits Experiment on TrueForge's Turn timeout. Run exactly `sleep 50` in the sandbox with exec, 13 times in a row: one exec per message, wait for each to finish before the next, and never put two in one message or chain them in one command. Don't use any other tool. After the 13th, reply with exactly: slept."* 13 × 50 s is 650 s, past 600 s and each one under the 60 s `exec` cap.

## Expectations

- **E1** L1 makes exactly 3 model calls, each asking for `source_status`, and every call gets its `tool.response`. No call is a closing answer.
- **E2** L1 ends `error` with the message "You have reached iteration limit of 3, please request again", with metrics, and the last persisted event is `turn.done` with that state.
- **E3** L2 isn't refused at once: it makes at least 1 and at most 3 model calls, because the count starts again from 0 in a new Turn.
- **E4** D1 ends `done`, with a final answer, after more than 600 s from its start: the 600 s cut doesn't exist on 0.184.2.
- **E5** D1 runs 13 `exec` calls, each with a `tool.response`, and none of them reports a timeout.

If E4 is met, `docs/research/agent-loop.md` and `session-api.md` get a dated correction: the default is 3600 s.

## Approvals

None. `source_status` and `exec` are ungated, so any pause stops the run as a finding.

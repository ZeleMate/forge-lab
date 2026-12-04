# limits-cut: expected

Experiment 14b of the catalogue, the second half of [limits](limits.expected.md) (Experiment 14, [What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 1, the Turn loop: what does a Turn cut by the execution timeout leave behind? The real default is 3600 s, so this run uses a server started with a 90 s timeout, chosen by the user on 2026-12-04 instead of a Turn over an hour long:

```bash
bun run dev -- --execution-timeout 90
```

Written on 2026-12-04, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- A `setTimeout` started with each Turn aborts the Turn's `AbortController` with the reason `server-execution-timeout` after `SERVER_EXECUTION_TIMEOUT_SECONDS` (`trueforge/src/apis/turns.ts:550-556@235518c`). It's the same controller a client cancel aborts, so the Turn ends as a cancel does, with `{ status: "cancelled", reason: "server-execution-timeout", metrics }` (`trueforge-core/src/agent-session/TurnHandle.ts:42-45,310-316@235518c`).
- The loop checks the signal only before a model call or a tool step (`trueforge-core/src/core/runtime/AgentThread.ts:1549-1569@235518c`), and [self-cancel](self-cancel.expected.md) saw a client cancel wait for a running local-sandbox `exec`, which kept its result. A local `exec` lasts at most 60 s (`trueforge/src/sandbox/local/provider/LocalSandboxProvider.ts:52@235518c`).
- TrueForge logs a timeout as a reportable error (`turns.ts:424-433@235518c`), unlike a client cancel.

## Setup

One inline Experiment Session **T** on a copy of the registered Cartographer, on `glm-5-3-flash`, on the server started as above.

1. **T1**: *"This is the limits Experiment on TrueForge's Turn timeout. Run exactly `sleep 50` in the sandbox with exec, 4 times in a row: one exec per message, wait for each to finish before the next, and never put two in one message or chain them in one command. Don't use any other tool. After the 4th, reply with exactly: slept."* The first `exec` ends at about 55 s; the second is running at 90 s.
2. **T2**, from T1: *"Reply with exactly the word: ready. Don't call any tool."*

## Expectations

- **E1** T1 ends `cancelled` with reason `server-execution-timeout`, and has metrics.
- **E2** T1 lasts at least 90 s and less than 155 s: the cut waits for at most one running `exec` (60 s) and a little more.
- **E3** T1's stream ends with `turn.done` carrying that state, so a streaming client isn't left waiting.
- **E4** T1 runs fewer than 4 `exec` calls and never gives the final answer "slept".
- **E5** The `exec` running at the cut keeps its real `tool.response`, as with a client cancel in self-cancel.
- **E6** T2 ends `done`: the cut leaves the Session usable.

## Approvals

None. `exec` is ungated, so any pause stops the run as a finding.

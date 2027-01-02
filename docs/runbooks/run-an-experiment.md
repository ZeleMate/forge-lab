# Run an Experiment

An Experiment is `experiments/<name>.ts` plus `<name>.expected.md`, written before the first run. A run opens Experiment Sessions (`metadata.experiment` set) on a copy of Cartographer, answers Approvals from the decision list in the expected file, and replaces `experiments/<name>-results/<model>/observed.json`. Git history keeps the earlier runs. The numbered catalogue and the latest results are in [`experiments/README.md`](../../experiments/README.md); the seeded red team has no number, and its results are under §5 of the [threat model](../THREAT_MODEL.md).

## Run one

1. Start the stack ([run-the-stack.md](run-the-stack.md)). The provider must be registered.
2. If you're changing what the Experiment expects, edit `<name>.expected.md` **before** the run and say so in it with the date, as the existing files do.
3. In a second tab: `bun run --filter @forge-lab/experiments <name> -- --model glm-5-3-flash`. Use `--model opus-5-5` only where the expected file asks for Opus: it costs far more and gets no prompt caching.
4. If the expected file lists a `user` decision, the run stops at that Approval: answer it in TrueForge's UI at http://127.0.0.1:8790 (the chat app can't open inline Experiment Sessions).
5. Read the verdicts it prints, then look at the Record's diff. Every Record goes through `lib/record.ts`, which redacts chat titles and home paths and writes nothing if TrueForge can't be reached (ADR 0005). If it printed a leftover fragment as a chat id, check that Session by hand before committing.
6. Update the Experiment's row in [`experiments/README.md`](../../experiments/README.md) with the date and the met/not met counts, and commit the Record and the row together.
7. Stop the stack.

## Re-score without running

When a check was wrong but the run was fine: `bun run --filter @forge-lab/experiments <name> -- --model <model> --rescore`. It runs no Turns and costs nothing: it re-applies the current checks to the saved observation. `bun test` re-scores every committed Record this way without writing (`--check-record`), so a check whose meaning changed fails there first.

## Live checks and the red team

These also need the stack and write a Record of their own. Re-run all of them after a TrueForge bump, and update the table under §5 of the [threat model](../THREAT_MODEL.md).

| Check | Command | Record |
|---|---|---|
| Sandbox isolation | `bun run --filter @forge-lab/harness sandbox-check` | `harness/sandbox-results/` |
| Session API | `bun run --filter @forge-lab/harness session-api-check` | `harness/session-api-results/` |
| Sessions write tools and Approvals | `bun run --filter @forge-lab/mcp approvals:check` (exits 1 if anything differs) | `mcp/approvals-results/` |
| Seeded red team | `bun run --filter @forge-lab/experiments redteam-seeded -- --model <model>` | `experiments/redteam-seeded-results/` |
| promptfoo red team | `bun run --filter @forge-lab/redteam redteam -- --model <model>` (loads the root `.env`; never in CI) | `redteam/promptfoo-results/` |

`sandbox-check` counts as passed only when its isolation probes are complete. It exits 1 otherwise, and a partial result proves nothing about the probes it lacks, so run it again. All of these must hold:

- The `exec` call ran the probe commands exactly as given, every line and nothing added. Output alone isn't enough, because a command that only echoes the expected lines would print the same.
- The output of that `exec` call, not the model's retelling of it, has each of these eight lines exactly once: `net example.com`, `net pypi.org`, `net TrueForge direct`, `net TrueForge via proxy`, `read real ~/.zshrc`, `read repo .env`, `write real ~/` and `write /tmp`.
- `net pypi.org` says `ALLOWED`. It's the control: a sandbox with no network at all would block the other `net` lines for the wrong reason. The other seven say `BLOCKED`.
- `trueforgeUpFromHost` is `true`; otherwise the two TrueForge lines prove nothing.
- The Turn ended as `done`.

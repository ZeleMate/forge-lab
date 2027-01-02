---
status: accepted
---

# One record writer, with redaction always on

## Context and problem statement

Every Record lands in a public repo. There were two ways to write one. Eight live-check scripts in `mcp/scripts/` and `harness/scripts/` called `saveResults` in `lib/trueforge.ts`, which only swapped the home folder for `/Users/<user>`. The three Experiment writers (`experiments/lib/experiment.ts`, `redteam/run.ts`, `redteam/rescore.ts`) also passed the text through `redactChatTitles` in `lib/redact.ts`, which takes out the titles of the user's Chat Sessions (#43). `redact.ts` said every record writer did this, but nothing made a writer do it: a script that picked `saveResults` skipped title redaction without anyone noticing, and the review of #125 found that gap. The three Experiment writers also built the same envelope (`experiment`, `model`, `trueforge`, `snapshot`, `startedAt`, `durationMs`, `sessions`, `verdicts`, `observed`) by hand, and redacted the home folder twice (`recordJson`, then `redactHome`).

Title redaction needs the current titles, which only the running TrueForge server has, and two of the eight scripts (`harness/scripts/ts-morph-bench-run.ts`, `mcp/scripts/triage-record.ts`) never talk to it.

## Decision outcome

- **`lib/record.ts` is the only way to write a Record.** It has three entry points over one pipeline: `writeRecord(file, value)` (a fixed path, as Experiments use), `saveRecord(dir, value)` (a new timestamped file, as live checks use) and `rewriteRecord(file)` (a file another tool wrote, such as promptfoo's output, or an old Record redacted after the fact). Every one formats the JSON the same way (two-space indent, no trailing newline, as the committed Records already are) and runs one ordered redaction pipeline: the home folder (exact folder, then its cut-short prefixes), the macOS username, and chat titles (across both split deltas and serialized text). No parameter turns any stage off, and the writer fetches the titles itself, so a caller can't pass an empty list. `saveResults`, `recordJson` and `redactChatTitles` are gone. `lib/redact.ts` is internal to `@forge-lab/lib` (not exported in `lib/package.json`) and exposes only `chatTitles`, `redactRecordValue` and `redactRecordText` to `lib/record.ts`.
- **It fails closed.** If the titles can't be fetched (TrueForge is down, or answers with an error), nothing is written under the repo. The text, with the home folder and username redacted, goes to a new private temp folder outside the repo, and the call throws with that path and the fix: start `bun run dev`, then run `redteam/redact-chat-titles.ts` on the copy and move it in. A run that cost money isn't lost, and nothing unredacted lands in a `*-results/` folder. `rewriteRecord` moves its file the same way (its text may already hold titles, as promptfoo's output does) and throws with the copy's path. `redteam/run.ts` runs both its writes even when one fails and reports every failure, so the run's verdicts and promptfoo's output are both kept outside the repo. A title fragment still present after redaction is printed as a warning (a chat id, never the title), as #43 decided.
- **Scripts that never talk to TrueForge need it running anyway** when they write their Record. That is the cost of a redaction no caller can skip. Their headers say so.
- **One builder for the Experiment envelope**, `experimentRecord` in `experiments/lib/envelope.ts`. It takes what `loadExperimentSpec` returns, plus the run's own fields, and keeps today's key order. It lives with the Experiments, not in `@forge-lab/lib`, so `lib` holds no Experiment shapes. `redteam/` already imports `@forge-lab/experiments/lib`. `rescore.ts` rewrites an envelope that already exists, so it uses `writeRecord` directly.
- **The macOS username is redacted on its own too.** *(Added 2026-12-26.)* A shell listing prints it as the owner of every file, outside any path, and three files of the 0.190.0 red-team run had to be fixed by hand (#217). Every entry point runs owner redaction (home folder, then username wherever else it stands) ahead of chat-title redaction inside the unified `lib/redact.ts` pipeline.

### Consequences

- Good: the leak that #43 found can't happen again by picking the wrong helper. Every Record write is redacted the same way, and tests at `lib/record.ts`'s interface (with `fetch` replaced) prove both redactions on each entry point.
- Good: the Experiment envelope is defined once. A new field is a one-line change.
- Bad: the server has to be running to write any Record, including the ts-morph benchmark and the triage recording, which don't otherwise need it.
- Bad: fail-closed leaves an unredacted (only the home folder and username redacted) copy in the system temp folder until the OS clears it. It stays on the user's own machine, in a folder only they can read, and TrueForge's own database holds the same titles.
- The pre-commit `no-home-paths` check (`scripts/hooks.ts`) stays as the second line for home paths. Nothing like it exists for chat titles, since the hook can't know them.

*Note, 2027-01-02:* three additions since.

- **A fourth entry point, `writeRedactedText(file, text)`**, writes plain text such as promptfoo's generated `tests.yaml`, with the same redaction and the same fail-closed rule as the JSON Records.
- **The per-user folder of macOS's temp directory is redacted too**, as `/var/folders/<tmpdir>`, on every entry point and also where a streamed message splits it across deltas. It isn't a credential, but it ties Records to one account.
- **`rewriteRecord` moves a file that is inside the checkout to a private temp folder before it fetches the titles**, so a failed fetch or write can't leave raw text in the repo. The temp folder itself must be outside the checkout.

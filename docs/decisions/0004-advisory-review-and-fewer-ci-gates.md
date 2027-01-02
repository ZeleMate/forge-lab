---
status: accepted
---

# Advisory Claude review, and one tool for each CI job

## Context and problem statement

CI had grown overlapping checks. The Claude review ran on every push and fixed its own findings with a model-written commit, which needed a write token and a long list of protections. SonarQube ran twice over (the SonarCloud app and a CI job), and known vulnerabilities were gated by both `bun audit` and OSV-Scanner. The owner approved consolidating them.

## Decision outcome

- **The Claude review is advisory.** It runs once per PR (`opened`, `ready_for_review`, `reopened`) or on demand (`workflow_dispatch`), and it only comments. The `claude-fix`, `claude-push` and `claude-leftovers` jobs are gone, so no job has `contents: write`. The #74 rules stay: only owner and collaborator text from referenced issues. Since 2026-12-15 the reviews have no shell, not even exact `gh` commands. Claude Code runs read-only commands such as `git remote -v` without an allow rule, even in `dontAsk` mode, and the action keeps the job token in the origin URL in `.git/config`. So each review runs in `dontAsk` mode with an explicit `--tools` list without Bash, `.git` is unreadable, plain steps hand Claude the PR text, and a workflow step posts the `.review/comment.md` that Claude writes. Since the same day neither review loads the PR's own Claude settings (`--setting-sources user`). Both triggers check out the PR's head. On `pull_request` the action puts back `.claude/`, `.mcp.json` and `CLAUDE.md` from the base branch before Claude starts. A manual run has no PR in its event, so the action restored nothing, and the job loaded the PR's `.claude/` settings, hooks, skills and agents and started its `.mcp.json` servers, which the action turns on. Any of them can run code in the job or undo these limits, even though a manual run uses the workflow from `main`. Claude still reads those files as data.
- **SonarQube Cloud runs only through its GitHub app** (Automatic Analysis). The CI job, its coverage artifact and `sonar-project.properties` are gone. `.mcp.json` stays.
- **OSV-Scanner is the one vulnerability gate.** On 2026-11-08 it reported both advisories `bun audit` did (zod, minimatch), and it gates every severity, not just high and critical. `scripts/audit.ts` is gone; its accepted zod entry was already in `osv-scanner.toml`. The stale entries for body-parser, qs and fast-uri went too, since `overrides` fixed those in #78.
- **Only `security.yml` runs weekly** (OSV-Scanner). `ci.yml` has no schedule.
- **CodeQL replaces Semgrep.** The repo is public, so CodeQL default setup is free; it covers JavaScript/TypeScript and Actions as a repo setting. Semgrep and its CI job are gone, and with them its Python dependencies in `.github/tools/uv.lock` and their accepted advisories.

### Consequences

- Good: fewer moving parts, no CI job that can change the repo (but `dependabot-automerge.yml`, see the note below), and `ci-ok` stays the single required check.
- Good: fewer runs on the owner's Claude subscription. To review a PR's later state, run the workflow by hand.
- Bad: findings are no longer fixed automatically, and later pushes aren't reviewed unless someone asks.
- Bad: `bun audit` and OSV-Scanner read different advisory sources, so an advisory in only the first now reaches us through Dependabot alerts instead, and only for a direct dependency. *(Corrected 2027-01-02: for npm, GitHub's dependency graph lists what each `package.json` names, not the packages `bun.lock` adds below them. Those are covered by OSV-Scanner and Socket.)*
- `.copier-answers.yml` still says `quality_platform: sonarqube-cloud`, which is true of the project; the next `copier update` may offer the CI job again, so reject it against this ADR unless the template has dropped it.

*Note, 2026-12-22:* three things here have moved since. `dependabot-automerge.yml` has `contents: write`, to turn on auto-merge; it checks out no code. The weekly `security.yml` run now includes Gitleaks over the full history next to OSV-Scanner. CodeQL's default setup also covers Python.

*Note, 2026-12-25:* the reviews no longer get recorded output (`*-results/**/*.json`) in the diff, only a list of those files with their line counts. Re-recording the red-team results made #204's diff 9 MB, in 462 parts; the code review read 15 of them and failed. Without that output it is 12 parts. The rest of a results folder (code, YAML, Markdown) is still reviewed, and Gitleaks and `hooks.ts no-home-paths` still scan the recorded files.

*Note, 2026-12-30 ([#236](https://github.com/ZeleMate/forge-lab/pull/236)):* the two parallel Claude jobs (code review with two sub-agents plus a separate security review) were consolidated into one single-pass `review (Claude)` job running `claude-opus-5-6` with `--effort high`. It reads every diff part once in full against base-branch copies of `REVIEW.md`, `AGENTS.md` and `docs/agent-rules.md`, keeps the `NEEDS OWNER:` stop rule and high-confidence security findings failure signal via structured output, and keeps the review advisory outside `ci-ok`.

*Note, 2027-01-02:* lowered `review (Claude)` from `--effort high` to `--effort medium` to be more conservative with the owner's Claude subscription allowance.

*Note, 2027-01-02:* OSV-Scanner gates PRs and `main` differently. On a PR it fails only on advisories the PR adds. On a push to `main` and in the weekly run it fails on every advisory that has a fixed version and isn't accepted in `osv-scanner.toml`, whichever change brought it in. So a newly published advisory turns `main` red while PRs stay green, and `main` stays red, hiding the next real failure, until the package is bumped or the advisory accepted. An auto-merged Dependabot PR starts no CI run on `main`, because GitHub starts no push workflow for a merge made with `GITHUB_TOKEN`.

*Note, 2027-01-02:* the review job now also fails when Claude wrote no comment, and the diff shows every file as text, so a NUL byte can't hide code from it.

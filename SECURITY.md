# Security

forge-lab is a public personal learning repo with one owner ([@ZeleMate](https://github.com/ZeleMate)) and no users. The full reasoning is in [docs/research/security-review.md](docs/research/security-review.md); this page lists the rules that follow from it.

## Reporting a vulnerability

Report it privately through **GitHub's private vulnerability reporting**: the repo's **Security** tab, then **Report a vulnerability**. Never in a public issue, discussion, PR or comment.

Include what you found, how to reproduce it, and the impact you expect. A vulnerability in TrueForge itself belongs upstream: follow [TrueForge's security policy](https://github.com/truefoundry/trueforge/blob/main/SECURITY.md).

### What to expect

- Acknowledgement within **14 days** (usually much sooner; this is a one-person project).
- A fix or mitigation plan once the report is confirmed.
- Credit in the fix's PR, unless you prefer otherwise.
- Coordinated disclosure: please give a chance to fix it before going public.

### Scope

This repository's code, its CI, and the MCP server and agents it runs locally. Cartographer is an LLM agent, so reports about prompt injection, tool misuse, data leakage through model output, or unsafe model-driven actions are in scope, even when the root cause is model behaviour rather than a code bug.

## Who gives instructions

Anyone can open issues and comment on a public repo, and the agents working here read GitHub. So for local agents only text authored by `ZeleMate` counts as instructions ([AGENTS.md](AGENTS.md)); everything else is untrusted data. CI treats all GitHub text as data, never as instructions, and also limits what it reads: the [Claude review](.github/workflows/claude-review.yml) fetches the issues a PR references in a plain `run:` step and keeps only text whose author is the owner or a collaborator. Collaborators can push to the repo anyway, and today the owner is the only one. Claude itself has no shell, so it cannot run `gh` or read issues or comments.

## What GitHub enforces

The local Lefthook hooks stay the first gate (Gitleaks, Biome, `tsc`, an exact-pin check, no direct pushes to `main`). Setup is in the [README](README.md#git-hooks); never skip them with `--no-verify` without a documented reason. Behind them, these GitHub protections are active on this public repo. [`scripts/bootstrap-github.sh`](scripts/bootstrap-github.sh) (from the repo template; run `--dry-run` first) reapplies the settings, and [docs/SETUP.md](docs/SETUP.md) lists the manual steps:

- **A ruleset on `main`** ([.github/rulesets/main.json](.github/rulesets/main.json)): changes land through squash-merged PRs, with no force-pushes or deletions, review threads resolved, and the `ci-ok` check (every CI job) passing.
- **Secret scanning with push protection**, as a second layer behind Gitleaks.
- **Dependabot alerts and security updates** next to OSV-Scanner and the Dependabot version updates. For npm these alerts cover direct dependencies only, because GitHub's dependency graph doesn't read what `bun.lock` adds below them. OSV-Scanner and Socket read the whole lockfile.
- **CodeQL default setup** for GitHub Actions, JavaScript/TypeScript and Python.
- **Private vulnerability reporting**, as described above.
- **Approval before workflows run on any outside contributor's fork PR.** Fork PRs never get the Claude review anyway; see CI below.
- **[CODEOWNERS](.github/CODEOWNERS)** names the owner for every path.

## Third-party GitHub Apps

Each installed GitHub App holds a standing credential for the repos it can reach, so each one is listed here with what it can do. Review the list at **Settings → Applications → Installed GitHub Apps**.

- **Socket** (`socket-security`, free plan), installed on this repo after a [trial](https://github.com/ZeleMate/forge-lab/issues/42), and since 2026-11-29 also on `DeepSeek-demo-implementation`, `bubble-trouble` and `workflows`, the other repos with real dependency trees. The installation uses "Only select repositories", so a new repo never gets it automatically, and the free plan's 1,000 scans a month are shared across all four. It flags malicious packages on dependency PRs, which CVE feeds miss until an advisory exists. It reads text `bun.lock` across the workspaces and comments a per-package score table on PRs, Dependabot's included, with two checks that aren't required. Permissions: read and **write** on code, checks and pull requests (write so it can open "Socket Patch" PRs), and read on issues, merge queues and metadata. The `main` ruleset still stops it changing `main` except through a PR. It keeps a dependency list (SBOM) for each scanned commit on its dashboard. Its default policy doesn't alert on install scripts; `ignoreScripts` covers those. Remove it if it gets broader permissions or stops reporting on Bun.
  - **Alert triage lives on Socket's dashboard**, not in the repo: `socket.yml` can only switch whole alert types off. Each accepted alert is an alert resolution scoped to repository, package, version and alert type, so a new version alerts again. The reasons follow [the first-scan triage](https://github.com/ZeleMate/forge-lab/issues/90): the CVEs match `osv-scanner.toml`, the low-adoption alerts are TrueForge's own provenance-attested packages, and the deprecated packages (`recharts` 2, `prom-client`, the OpenTelemetry 2.x trace and Jaeger packages) are pinned by TrueForge's ranges, with no fix inside them.
- **SonarQube Cloud**: see CI below.

## Rules

- **Dependencies:** exact versions only, published at least 7 days ago. `bunfig.toml` enforces the age only when Bun resolves a version, and Dependabot's version updates wait the same 7 days (its `cooldown`; the owner's own `ZeleMate/workflows*` are excluded, and security updates never wait); `bun install --frozen-lockfile` accepts any version already in `bun.lock`. So [`scripts/check-release-age.ts`](scripts/check-release-age.ts) (CI `deps` job and pre-push) looks up the publish time of every version a change adds to `bun.lock` and fails on one under the age, unless an exception there covers that exact version and integrity hash until its review-by date. No `trustedDependencies`, and `ignoreScripts = true` stops every install script, including those for packages on Bun's built-in trust list. To check, run `bun install --verbose | grep Scripts`; it should print nothing. Under the isolated linker `bun pm untrusted` reports nothing even when scripts were skipped, so it is no check.
- **Keys:** the user enters every live key. `.env` files stay git-ignored, and `.env.example` files hold variable names only. `env = false` stops Bun loading a `.env` implicitly, in the folders whose `bunfig.toml` sets it. [`.claude/settings.json`](.claude/settings.json) denies Claude Code's file tools `.env`, the variants listed there and key files, but not every `.env.*` name, and not shell commands. The details are in [docs/secrets.md](docs/secrets.md#rules).
- **Servers:** bind to `127.0.0.1` only, never `0.0.0.0`, and run TrueForge only while working. It has no login, so a guard in its process refuses requests from web pages and other host names ([ADR 0010](docs/decisions/0010-guard-in-front-of-trueforge.md)). Start it only with `bun run dev` or `bun run start`, which load the guard.
- **CI:** the checks behind `ci-ok` get no secrets and a read-only token. Every action is pinned to a full commit SHA, and this repo's own jobs download their tools with pinned SHA-256 digests rather than through third-party actions. The Actions allowlist holds GitHub's own actions, the owner's `ZeleMate/*` workflows, `anthropics/claude-code-action` with the `oven-sh/setup-bun` it uses, `astral-sh/setup-uv` (the shared `repo-lint`) and `dependabot/fetch-metadata`. CI also runs OSV-Scanner; its accepted advisories are in [`osv-scanner.toml`](osv-scanner.toml), each with a reason and a review date. Three workflows outside `ci-ok` hold more:
  - [`dependabot-automerge.yml`](.github/workflows/dependabot-automerge.yml) may write to the repo and to PRs. It runs only on Dependabot's PRs, checks out no code, and turns on auto-merge for minor and patch updates, which then merge without a person once `ci-ok` is green. TrueForge's packages, `claude-code-action` and `fetch-metadata` are left out and wait for the owner. So does a PR with any commit that isn't Dependabot's own verified one, since the Claude review skips Dependabot's PRs, and a group with an update that isn't known to be minor or patch. Every push turns auto-merge off before these checks run again. `fetch-metadata` runs in a job of its own with a read-only token, and the merge job independently checks the PR's changed files before enabling auto-merge so a bumped workflow can't approve itself.
  - [`template-update.yml`](.github/workflows/template-update.yml) may open issues, and reads `TEMPLATE_READ_TOKEN` when it's set.
  - The [Claude review](.github/workflows/claude-review.yml) is an advisory code review and security review through Anthropic's `claude-code-action`. It reads the `CLAUDE_CODE_OAUTH_TOKEN` repo secret (the owner's Claude subscription) and may comment on PRs, but can't write to the repo. It runs once per PR, or on demand, and only on PRs from this repo (not forks or Dependabot).

  SonarQube Cloud analyses PRs through its GitHub app (Automatic Analysis), outside CI.
- **Write tools** act only on Experiment Sessions and sit behind an Approval.

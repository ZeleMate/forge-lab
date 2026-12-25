# forge-lab

A personal learning project: **Cartographer**, an agent built on the [TrueForge](https://trueforge.dev) agent harness. It explains how TrueForge works by mapping two territories: TrueForge's TypeScript source at the running version, and its own live sessions. The goal is to learn TrueForge's internals, and TypeScript along the way, by building on it and deliberately triggering its edge cases.

## Status

The [wayfinder map](https://github.com/ZeleMate/forge-lab/issues/1) reached its destination on 2026-12-05 and is closed. Every decision is a closed sub-issue, indexed under "Decisions so far", and the map stays the record of why the repo is the way it is.

What's built:
- TrueForge pinned and hardened in [`harness/`](harness/), with OpenRouter models and the local sandbox verified (exec, code mode, isolation boundaries).
- Cartographer: the Agent spec and instructions in [`agents/`](agents/), its MCP server in [`mcp/`](mcp/) (source, sessions and triage), and the chat app with a live trace panel in [`app/`](app/). `bun run dev` starts all of it.
- 17 Experiments in [`experiments/`](experiments/), each with its expectations written before the first run and an observed record per model. Progress against the notes topics is in [`docs/harness-notes/`](docs/harness-notes/index.md).
- A promptfoo red-team run against Cartographer in [`redteam/`](redteam/).

The Harness Notes prose is the user's own and not part of the map.

## Stack

- **Harness:** TrueForge 0.189.0, local standalone mode, bound to `127.0.0.1`.
- **Models (via OpenRouter):** Opus 5.5 for Cartographer; GLM-5.3-Flash for smoke tests and mechanics Experiments.
- **Cheap triage:** the OpenAI Decisions API by default (`openai/gpt-oss-20b` on OpenRouter when no OpenAI key is set), called from Cartographer's MCP server.
- **Code:** TypeScript on Bun: our own MCP server, a React 19 + Vite chat app, and the Experiment scripts.

## Where things are

| Path | What |
|---|---|
| [`CONTEXT.md`](CONTEXT.md) | Domain glossary |
| [`AGENTS.md`](AGENTS.md) | Orientation and rules for coding agents ([`CLAUDE.md`](CLAUDE.md) imports it for Claude Code) |
| [`package.json`](package.json), [`bunfig.toml`](bunfig.toml), [`bun.lock`](bun.lock) | Bun workspaces root: one lockfile, install rules, and the checks (`bun run check` = `lint` + `typecheck`; `bun run format` rewrites) |
| [`biome.jsonc`](biome.jsonc), [`tsconfig.base.json`](tsconfig.base.json) | Biome lint and format rules; the shared strict TypeScript options |
| [`SECURITY.md`](SECURITY.md) | The security rules in one page, pointing at the full review |
| [`.claude/settings.json`](.claude/settings.json) | Project settings for Claude Code: agents may not read `.env` files |
| [`harness/`](harness/) | The pinned local TrueForge server and its scripts (`start`, `apply:provider`, `smoke`, `sandbox-check`, `session-api-check`, `ts-morph-bench`) |
| [`lib/`](lib/) | `@forge-lab/lib`: shared TrueForge API helpers the local ports and the Source Snapshot pin reader |
| [`app/`](app/) | `@forge-lab/app`: the chat app at `http://127.0.0.1:5173`, TrueForge's chat UI (SingleAgent `cartographer`) plus a read-only live trace of the open Session's Turns and persisted events |
| [`agents/`](agents/) | `@forge-lab/agents`: the Cartographer Agent spec and its instructions, plus the MCP servers it attaches |
| [`mcp/`](mcp/) | `@forge-lab/mcp`: Cartographer's MCP server, one Bun process exposing the source, sessions and triage servers |
| [`experiments/`](experiments/) | `@forge-lab/experiments`: one script per Experiment (`bun run --filter @forge-lab/experiments <name>`), its `<name>.expected.md`, and its record in `<name>-results/` |
| [`redteam/`](redteam/) | `@forge-lab/redteam`: the promptfoo red-team config, runner and its results |
| [`docs/harness-notes/`](docs/harness-notes/index.md) | The Harness Notes: which Experiments back which topic, and the user's own prose |
| [`scripts/dev.ts`](scripts/dev.ts), [`scripts/apply.ts`](scripts/apply.ts) | `bun run dev` starts the whole local stack in one terminal tab (snapshot check, TrueForge, MCP server, apply, Vite) and stops it with Ctrl-C; `bun run apply` registers the specs on a running TrueForge (repo wins, diff shown; `-- --dry-run` writes nothing) |
| [`snapshot.json`](snapshot.json), [`scripts/snapshot.ts`](scripts/snapshot.ts) | The Source Snapshot pin (0.189.0 → attested commit `ba069f69`) and its lifecycle: `bun run snapshot` fetches and generates it read-only in `~/Library/Caches/forge-lab/trueforge-src/<sha>/`; `bun run snapshot:pin` re-pins after a TrueForge bump |
| [`docs/research/`](docs/research/) | Findings behind each research ticket, with superseded ones marked |
| [`lefthook.yml`](lefthook.yml), [`scripts/hooks.ts`](scripts/hooks.ts), [`scripts/check-pins.ts`](scripts/check-pins.ts) | The git hooks and the checks they run (see below) |
| [`.github/`](.github/) | CI (`workflows/ci.yml`, which calls `ci-local.yml` and the shared `repo-lint` and `security` workflows in `ZeleMate/workflows`), its verified-download actions, Dependabot and zizmor config; [`osv-scanner.toml`](osv-scanner.toml) is the accepted-advisories list |

## Git hooks

The hooks in [`lefthook.yml`](lefthook.yml) are the first gate on this repo; CI and the ruleset on `main` come after (see [`SECURITY.md`](SECURITY.md)). Set them up once per clone:

```bash
brew install lefthook gitleaks actionlint zizmor
```

```bash
lefthook install
```

- **pre-commit** (staged files only): Gitleaks, no `.env` files except `.env.example`, no real home paths, Biome with fixes re-staged, exact pins and install rules (`bun run check:pins`), the Source Snapshot pin, and `actionlint` plus `zizmor` on `.github/` files.
- **pre-push:** no pushes to `main` (push a branch and open a PR), Gitleaks on the pushed commits, the pin, Source Snapshot, home-path and workflow checks again over the whole tree (so a `--no-verify` commit can't skip them), the release age of versions added to `bun.lock`, `bun install --frozen-lockfile`, `bun run check` and `bun test`.

**CI** ([`ci.yml`](.github/workflows/ci.yml)) runs on every PR and on pushes to `main`. `local` holds this repo's own jobs: `lint`, `typecheck`, `test`, `deps` (frozen install, release age, exact pins, Source Snapshot pin, home paths) and `review-scripts` (the Claude review's diff parts and read check). `repo-lint` runs `actionlint`, `zizmor` and the licence check (REUSE) among others, and `security` runs OSV-Scanner and Gitleaks over the full history; [`security.yml`](.github/workflows/security.yml) repeats it weekly. `ci-ok` sums them up and is the check the `main` ruleset requires, so a red run blocks the merge. Code scanning is CodeQL default setup, a repo setting. Dependabot's minor and patch updates merge on their own once `ci-ok` is green, except TrueForge's packages, `claude-code-action` and `fetch-metadata`. The [Claude review](.github/workflows/claude-review.yml) runs once per PR and is advisory, and the SonarCloud app analyses PRs on its own.

Never skip the hooks with `--no-verify`. If a hook is wrong, fix the hook in its own PR. The one exception is a documented reason in the commit or PR description.

## Repo baseline

The CI, security and agent setup comes from [`ZeleMate/repo-template`](https://github.com/ZeleMate/repo-template), adopted at v0.3.0 and adapted to Bun, Biome and Lefthook ([`.copier-answers.yml`](.copier-answers.yml); `uv run --no-build --project .copier copier update --trust` pulls later versions with the Copier version locked in `.copier/uv.lock`). See the [setup checklist](docs/SETUP.md), [architecture decisions](docs/decisions/), [threat model](docs/THREAT_MODEL.md), [agent policy](docs/agent-policy.md) and [contributing guide](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE).

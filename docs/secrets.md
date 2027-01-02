# Secrets

The user enters every live key ([AGENTS.md](../AGENTS.md)). Agents read variable names, never values.

## Where secrets live

| Secret | Store | Used by | Rotation |
|---|---|---|---|
| OpenRouter API key (dedicated, low credit limit) | git-ignored root `.env`, registered with `bun run apply:provider`; TrueForge then keeps it in its local SQLite, unencrypted | the local TrueForge server, and the `redteam/` runner, which passes it to promptfoo | when the project ends, or on leak |
| `OPENAI_API_KEY` (the triage judge; `OPENROUTER_API_KEY` works instead, for `gpt-oss-20b`) | git-ignored `mcp/.env` | the MCP server, and `mcp/scripts/triage-record.ts` when the owner runs it by hand; never TrueForge | when the project ends, or on leak |
| The owner's `gh` token | macOS keychain, through `gh auth login` | the owner and local agents | keep only the scopes this repo needs, `repo`, `read:org` and `workflow`, plus `gist`, which `gh` asks for at every login (accepted in the [threat model](THREAT_MODEL.md), §6). No `delete_repo` |
| `CLAUDE_CODE_OAUTH_TOKEN` | GitHub Actions secret | `claude-review.yml` | yearly (the token expires after 1 year) or on leak |
| `SONARQUBE_TOKEN` (SonarQube Cloud user token) | the owner's keychain, passed only to the Claude Code process (`docs/SETUP.md`); never in a file | `.mcp.json` (SonarQube MCP server, read through `${SONARQUBE_TOKEN:-}`, so a shell or CI job without the token still parses the config) | yearly, or on leak |
| `TEMPLATE_READ_TOKEN` (only if the template repo is private) | GitHub Actions secret | `template-update.yml` | fine-grained PAT, contents:read on the template repo, ≤ 1 year |

The machine-readable list is `.github/secret-requirements.json`, written by the repo template, so its generic "Model API keys" entry (90 days) doesn't describe the two keys above; `scripts/bootstrap-github.sh` reads it, and with `--check` reports a needed secret that isn't set.

## Rules

- `.env` files stay git-ignored. `.env.example` files hold variable names only.
- `env = false` in `bunfig.toml` stops `bun run`, `bun <file>` and `bun -e` loading a `.env` implicitly. Bun reads that setting only from the folder a command starts in, so the root and `mcp/` each need their own, and `.env` files belong in those two folders only. `bun install` reads `.env` regardless, which is one reason why no install script may run.
- `.claude/settings.json` denies Claude Code's file tools these names, in any folder: `.env`, `.env.local`, `.env.*.local`, `.env.development`, `.env.production`, `.env.test`, `*.pem` and `*.key`. Other names, such as `.env.staging`, aren't covered, so don't put a key in one. Other agents and shell commands aren't stopped by it ([threat model](THREAT_MODEL.md), §6).
- `.env` files are readable only by the owner: `chmod 600 .env mcp/.env`.
- Never put secrets in prompts, logs, commits or chat.

## If a secret leaks

1. Revoke or rotate it at the provider first.
2. Check the provider's logs for use since the leak.
3. Remove it from the code; history rewriting is optional once the secret is dead.

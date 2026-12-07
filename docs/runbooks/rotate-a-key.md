# Rotate a key

Every step that handles a key value is the **owner's**: agents read variable names, never values ([AGENTS.md](../../AGENTS.md)). The full list of secrets and when each is due is in [secrets.md](../secrets.md).

## After a leak, first

1. Revoke the key at the provider before anything else.
2. Check the provider's usage or logs for use since the leak.
3. Then follow the section for that key below, and remove the value from wherever it leaked. Once the key is dead, rewriting git history is optional.

## OpenRouter key (TrueForge's models, the red team)

1. On openrouter.ai, create a new key with a low credit limit, named for the project, and with the same privacy settings ([harness/README.md](../../harness/README.md#openrouter-account-setup-done-once-on-openrouterai)).
2. Replace `OPENROUTER_API_KEY` in the root `.env`. Keep the file private: `chmod 600 .env`.
3. With the stack running, `cd harness && bun run apply:provider`. TrueForge keeps its own copy in its SQLite database, so editing `.env` alone changes nothing.
4. Check that a Turn works: send a short message in the chat app, or run `bun run --filter @forge-lab/harness smoke glm-5-3-flash` (just one model; without the argument it runs all four).
5. Delete the old key on openrouter.ai.

## Triage judge's key (`mcp/.env`)

1. Create a new `OPENAI_API_KEY` (or an OpenRouter key, if you use `gpt-oss-20b` through `OPENROUTER_API_KEY`).
2. Replace it in `mcp/.env`, then `chmod 600 mcp/.env`.
3. Restart the stack: the MCP server reads `mcp/.env` only at startup.
4. Check that `rank_relevance` answers in a chat, then delete the old key.

## GitHub Actions secrets (`CLAUDE_CODE_OAUTH_TOKEN`, `TEMPLATE_READ_TOKEN`)

1. Create the new token as [SETUP.md](../SETUP.md) says, and copy it.
2. For `CLAUDE_CODE_OAUTH_TOKEN`: `claude setup-token` output often wraps, and a line break breaks the token. Check the length without whitespace (about 108) with `pbpaste | tr -d '[:space:]' | wc -c`, then store it with `pbpaste | tr -d '[:space:]' | gh secret set CLAUDE_CODE_OAUTH_TOKEN`. For `TEMPLATE_READ_TOKEN`: `gh secret set TEMPLATE_READ_TOKEN`, pasting the value at the prompt. Copy something else afterwards to clear the clipboard.
3. `scripts/bootstrap-github.sh --check` reports any required secret that isn't set.
4. For the Claude token, the next PR's `code review (Claude)` check confirms it works.

## SonarQube token (local agents only)

1. Create a new **user** token in SonarQube Cloud and replace the keychain entry: `security add-generic-password -U -a "$USER" -s SONARQUBE_TOKEN -w`.
2. Revoke the old token in SonarQube Cloud.

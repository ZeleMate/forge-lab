# Rotate a key

Every step that handles a key value is the **owner's**: agents read variable names, never values ([AGENTS.md](../../AGENTS.md)). The full list of secrets and when each is due is in [secrets.md](../secrets.md).

## After a leak, first

1. Revoke the key at the provider before anything else.
2. Check the provider's usage or logs for use since the leak.
3. Then follow the section for that key below, and remove the value from wherever it leaked. Once the key is dead, rewriting git history is optional.

## OpenRouter key (TrueForge's models, the red team)

1. On openrouter.ai, create a new key with a low credit limit, named for the project, and with the same privacy settings ([harness/README.md](../../harness/README.md#openrouter-account-setup-done-once-on-openrouterai)).
2. Replace `OPENROUTER_API_KEY` in the root `.env`. Keep the file private: `chmod 600 .env`.
3. In the terminal you'll use, run `unset OPENROUTER_API_KEY`. A variable the shell already has wins over the one in `.env`, so an old key would be registered again without a word.
4. With the stack running, `cd harness && bun run apply:provider`. TrueForge keeps its own copy in its SQLite database, so editing `.env` alone changes nothing.
5. Check that a Turn works: send a short message in the chat app, or run `bun run --filter @forge-lab/harness smoke glm-5-3-flash` (just one model; without the argument it runs all four).
6. Check that it used the **new** key: on openrouter.ai, the new key's usage has gone up and the old key's hasn't. A working Turn alone proves nothing while the old key is still valid.
7. Delete the old key on openrouter.ai, then repeat step 5. After a leak the old key is already revoked, so step 5 is proof enough.

## Triage judge's key (`mcp/.env`)

1. Create a new `OPENAI_API_KEY` (or an OpenRouter key, if you use `gpt-oss-20b` through `OPENROUTER_API_KEY`).
2. Replace it in `mcp/.env`, then `chmod 600 mcp/.env`.
3. Restart the stack with `bun run dev`: the MCP server reads `mcp/.env` only at startup, and `dev` passes it no key from your shell. If you start the MCP server any other way, `unset OPENAI_API_KEY OPENROUTER_API_KEY` first.
4. In a chat, have Cartographer call `rank_relevance`, and open the call's result. It must say `status: "judged"`, with the backend you meant in `judged_by`: `decisions` for the OpenAI key, `gpt-oss-20b` for the OpenRouter key. `unscored` is also an answer, but it means that no judge worked; `reason` says why.
5. Check at the provider that the new key was the one used, delete the old key, and repeat step 4.

## GitHub Actions secrets (`CLAUDE_CODE_OAUTH_TOKEN`, `TEMPLATE_READ_TOKEN`)

1. Create the new token as [SETUP.md](../SETUP.md) says, and copy it.
2. For `CLAUDE_CODE_OAUTH_TOKEN`: `claude setup-token` output often wraps, and a line break breaks the token. Check the length without whitespace (about 108) with `pbpaste | tr -d '[:space:]' | wc -c`, then store it with `pbpaste | tr -d '[:space:]' | gh secret set CLAUDE_CODE_OAUTH_TOKEN`. For `TEMPLATE_READ_TOKEN`: `gh secret set TEMPLATE_READ_TOKEN`, pasting the value at the prompt. Copy something else afterwards to clear the clipboard.
3. `scripts/bootstrap-github.sh --check` reports any required secret that isn't set.
4. For the Claude token, the next PR's `review (Claude)` check confirms it works.

## SonarQube token (local agents only)

1. Create a new **user** token in SonarQube Cloud and replace the keychain entry: `security add-generic-password -U -a "$USER" -s SONARQUBE_TOKEN -w`.
2. Revoke the old token in SonarQube Cloud.

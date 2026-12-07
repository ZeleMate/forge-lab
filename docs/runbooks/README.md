# Runbooks

One file per operational task, each a numbered list you (or an agent) can follow step by step. Everything runs on the owner's Mac; there is no deployment, so there is nothing to roll back or restore.

| Runbook | When |
|---|---|
| [run-the-stack.md](run-the-stack.md) | Starting and stopping TrueForge, the MCP server and the chat app |
| [run-an-experiment.md](run-an-experiment.md) | Running or re-scoring an Experiment, a live check or the red team |
| [trueforge-bump.md](trueforge-bump.md) | Moving to a new TrueForge release |
| [rotate-a-key.md](rotate-a-key.md) | Replacing the OpenRouter key, the triage judge's key or a CI token, on schedule or after a leak |

Agents follow the same runbooks, but the steps marked **owner** are yours: they enter a live key or approve something only you can.

## Quarterly checklist

- [ ] `uv run --no-build --project .github/tools copier update --trust` to pull template changes with the locked Copier (the weekly `template-update` workflow opens an issue when one is available).
- [ ] Review the accepted advisories whose date has passed in `osv-scanner.toml`, and §6 of the [threat model](../THREAT_MODEL.md).
- [ ] Review tooling versions and the threat model; re-run the live checks if TrueForge moved (see the table under the threat model's §5).
- [ ] Rotate the secrets that are due ([secrets.md](../secrets.md)).

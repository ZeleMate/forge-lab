---
status: accepted
---

# Leave shell commands to the agent's own permission mode

## Context and problem statement

`.claude/settings.json` had `Bash(...)` rules that blocked or asked about publishing, force pushes, merges, and secret and release changes, and a hook that re-checked reworded commands. An `ask` rule prompts in every permission mode, auto mode included, so routine work kept stopping. Claude Code's auto mode already judges risky commands.

## Decision outcome

The repo has no rules for shell commands, neither `ask` nor `deny`. The coding agent's own permission mode decides them. The owner chose this for all repos made from the template (2026-12-24). The rules for files stay.

### Consequences

- Good: one place decides about commands, and the repo doesn't second-guess it.
- Bad: the repo's own config no longer refuses a publish, a force push, a merge, or a secret or release change. How well those are caught depends on the agent and the mode it runs in.
- What still limits an agent: the `main` ruleset (a PR with green checks, no force pushes) and what the credentials on the machine allow. *(2026-12-25: the ruleset stops accidental pushes only, because the owner's `gh` token can change it; see ASI03 in the [threat model](../THREAT_MODEL.md).)*
- [Decision 0006](0006-version-the-repo-with-tagged-releases.md) still holds: agents don't create releases. No rule enforces it now.

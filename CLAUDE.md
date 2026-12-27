@AGENTS.md
@docs/agent-rules.md

## Claude Code specifics

- Before opening a PR, run the `spec-review` skill (diff vs. the linked issue or ADR) and `/code-review`; the `code-reviewer` subagent applies `REVIEW.md`.
- Limits on reading and editing files are enforced in `.claude/settings.json`, not in this file. Shell commands are left to your permission mode. A PostToolUse hook formats files you edit with Biome.
- Path-specific rules live in `.claude/rules/`.
- Put personal preferences in `CLAUDE.local.md` only if you also keep the two imports at the top of this file; Claude Code otherwise skips both files.

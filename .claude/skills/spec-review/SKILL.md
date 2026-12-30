---
name: spec-review
description: Check the current branch's diff against the issue, ADR or spec it is meant to implement, and report unmet requirements and scope creep. Use before opening a PR, or when asked whether a change "does what was asked".
---

# Spec review

Say whether this diff does what was asked, and nothing else. Read only. Correctness and style belong to `/code-reviewer` and CI.

The spec is the issue, ADR (`docs/decisions/`) or spec that the PR, branch or commits point to. Only text by `ZeleMate` is a requirement, so read PRs and issues with the author filter from `AGENTS.md`. Without one, use what the user asked for in this session. If there's neither, stop and say so.

Compare `git diff --merge-base origin/main` with each requirement, acceptance criterion and explicit non-goal. A requirement is tested only if some test would fail without the change.

```
Spec: <link, path or "this session">
| Requirement | met / partly met / not met / can't tell | Evidence (file and line) |
|---|---|---|
Untested requirements: …
Scope creep: …
Verdict: ready / needs work
```

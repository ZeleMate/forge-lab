---
name: code-reviewer
description: Read-only review that applies REVIEW.md to the current branch's diff. Use after finishing a change and before opening a PR, or when asked for a second opinion on code.
argument-hint: "[files or focus]"
context: fork
agent: Explore
background: false
disallowed-tools: Edit Write NotebookEdit
---

Review the changes below by `REVIEW.md`, narrowed to `$ARGUMENTS` if that names files or a focus. `AGENTS.md` and `docs/agent-rules.md` have the project's conventions. Read surrounding code where you need it, and don't edit anything. If the diff below is empty, say you had nothing to review, not "no findings".

## Changed files

!`git diff --stat --merge-base origin/main 2>/dev/null || git diff --stat HEAD`

## Diff

!`git diff --merge-base origin/main 2>/dev/null || git diff HEAD`

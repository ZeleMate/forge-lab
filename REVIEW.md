# Review rubric

Report only problems this change causes, each with a severity, a file and line, what goes wrong and a concrete fix. CI already covers formatting, lint and types. Say "no findings" when there are none.

## First: does the maintainer need to decide?

Judge the change by "Before you merge" in [docs/agent-rules.md](docs/agent-rules.md), whatever the PR description says. If the maintainer needs to decide, put `NEEDS OWNER: <the question>` on its own line in the summary. It isn't a finding.

## Then review it

Check that the change does what its issue, ADR or spec asked and nothing more, that it's correct, and that tests cover the failure paths. Look hardest at:

- secrets or personal data in code, logs, errors, prompts or test fixtures
- user or model output that reaches a shell, SQL, HTML, a file path or `eval`
- endpoints or tools without authentication or authorization
- new dependencies that aren't real, maintained, needed or licence-compatible
- swallowed failures, unbounded retries and races
- CI with wider permissions, untrusted input in `run:`, or actions without a full SHA
- agents with tool permissions missing from `docs/agent-policy.md`, model or tool output used without schema validation, untrusted content that can steer them, irreversible actions without human approval, or no iteration, token or cost limit

## Severity

- **blocker**: wrong behaviour, security issue, data loss.
- **should-fix**: missing tests for changed behaviour, unclear error handling.
- **nit**: optional, and only if it makes the code much harder to read.

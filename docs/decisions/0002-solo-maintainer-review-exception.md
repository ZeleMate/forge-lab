---
status: accepted
---

# Solo maintainer: no non-author human review

## Context and problem statement

OpenSSF OSPS Baseline QA-07.01, the Scorecard Code-Review check and the Best Practices Badge (gold) expect changes to be approved by someone other than the author. This project has one maintainer.

## Decision outcome

Accept the gap and document it. Mitigations, all enforced on the default branch:

- Every change goes through a pull request; direct pushes and force-pushes are blocked by a ruleset (where the plan allows it).
- The `ci-ok` required check aggregates tests, linters, type checks, dependency and secret scanning. CodeQL default setup does the static analysis, outside `ci-ok`.
- AI review (see `REVIEW.md`) runs on every PR that isn't Dependabot's, and the `spec-review` skill before one is opened. Review threads must be resolved before merge.
- Dependabot's PRs get no AI review. A minor or patch update merges on a green `ci-ok`, but only while every commit in the PR is Dependabot's own; someone else's commit makes it wait for the owner (`dependabot-automerge.yml`).
- Dependabot's version updates are held back by a 7-day cooldown before they can be merged. Security updates and the owner's own `ZeleMate/workflows*` are not.

AI review is a mitigation, **not** a substitute for human review; no framework counts it as one.

*(Corrected 2027-01-02: this said that AI review runs on every PR and that the cooldown holds back every dependency update.)*

### Consequences

- Scorecard's Code-Review and Contributors scores stay low; Badge gold is out of reach.
- Revisit when a second maintainer joins: require one approving review in the ruleset.

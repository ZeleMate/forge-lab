---
status: accepted
---

# Version the repo with tagged source releases

This replaces "nothing is versioned or released" in [0003](0003-adopt-repo-template-keep-bun-toolchain.md). The tools 0003 left out for that reason stay out.

## Context and problem statement

The map reached its destination on 2026-12-05, and the owner wants a v1: a fixed point that says "this state was checked". So far `main` is the only version. The packages are private with no `version` field, nothing is published or deployed, and the one user is the owner. A release here is a marker on a known-good commit, not a product to ship.

## Considered options

- **No versions, keep `main` only.** Nothing to maintain, but no commit is marked as the one the live checks and the threat model describe.
- **Tagged source releases, cut by hand.** One tag and one GitHub release for the whole repo.
- **release-please with a changelog and an SBOM**, as the template offers. It needs a second workflow with write access to the repo (only `dependabot-automerge.yml` has it today), to automate something that happens a few times a year.

## Decision outcome

Tagged source releases, cut by hand.

- **One version for the whole repo**, as a tag `vMAJOR.MINOR.PATCH` on a commit of `main`, starting at `v1.0.0`. The workspaces stay private and unversioned, and nothing goes to npm.
- **What the numbers mean:**
  - MAJOR: an existing setup needs manual steps to keep working, or a security boundary is loosened (an Approval removed, a tool's reach widened).
  - MINOR: a new tool, Experiment or feature, or a TrueForge bump that needs no manual steps.
  - PATCH: fixes, docs and other dependency updates.
- **Release notes instead of a `CHANGELOG.md`.** GitHub generates them from the squash-merged PR titles. The owner adds the TrueForge version, the dates of the live checks and the accepted risks.
- **Only the latest release and `main` get fixes.** There are no release branches.
- **The owner cuts every release.** Agents don't create releases or upload to them. *(2026-12-24: `.claude/settings.json` no longer denies the commands, see [decision 0009](0009-leave-shell-commands-to-the-permission-mode.md). The rule itself stays.)*
- **`v1.0.0` ships on TrueForge 0.184.2.** 0.185 changes the Turn and Approval API, and a bump makes every live check stale, so it comes afterwards. *(2026-12-22: no version was tagged before the bump. `main` is on 0.189.0, so the first tag will be cut on that version or a later one.)*

### Before tagging

1. CI is green on the commit, and no accepted advisory in `osv-scanner.toml` is past its date.
2. Every live check in the table under the [threat model](../THREAT_MODEL.md)'s §5 ran on the TrueForge version being released, and after the last change to what it checks.
3. Every row in the threat model is mitigated, partly mitigated or accepted; none is open. *(2026-12-25: the last open one, ASI03, is accepted since the owner reduced the `gh` token's scopes, see `docs/secrets.md`.)*
4. Immutable releases are on (Settings → General → Releases), so a published release's tag can't be moved.

### Consequences

- Good: a release names a commit whose checks, TrueForge version and accepted risks are written down together.
- Good: no new workflow, token or write permission in CI.
- Bad: the gate is a list someone has to follow. Nothing enforces steps 2 and 3.
- Bad: `copier update` keeps offering release-please and `CHANGELOG.md`; keep rejecting them, now against this ADR.

# Bump TrueForge

TrueForge ships as three npm packages that move together: the server `@truefoundry/trueforge` (in `harness/`), the client `@truefoundry/trueforge-sdk` (root, `harness/`, `app/`, `mcp/`, `agents/`) and the chat UI `@truefoundry/trueforge-ui` (`app/`). The Source Snapshot pin (`snapshot.json`) must name the same server version, or `bun run dev`, the hooks and CI's `deps` job refuse to go on.

Dependabot opens the bump as one PR. Treat it as a starting point only: it doesn't re-pin the snapshot, so its `deps` job fails, and a release that changes an API needs code changes too. Do the bump on a branch of your own and close Dependabot's PR when yours merges.

## Before you start

1. Read the release notes and the diff between the two attested commits for API changes: Turns, events, Approvals, Agent specs. 0.185, for example, moved Approval answers to `POST /sessions/{id}/turns/{turn_id}/events`.
2. Check the release is at least 7 days old. `bunfig.toml` refuses anything newer, and the cooldown isn't bypassed.

## Bump

1. Branch from `main`.
2. Add each package at the exact new version with `bun add --exact`, in every workspace that lists it (`grep -rl '@truefoundry/trueforge' --include=package.json . | grep -v node_modules`). Never edit `bun.lock` by hand.
3. `bun run check:release-age` and `bun run check:pins`.
4. `bun run snapshot:pin`. It reads the npm provenance attestation, checks its sha512 against `bun.lock`, and writes the attested commit to `snapshot.json`. If there is no attestation it stops; pinning by hand (`-- --sha <commit>`) is a decision to note in the PR.
5. `bun run snapshot` fetches and generates the new snapshot read-only under `~/Library/Caches/forge-lab/trueforge-src/<sha>/`.
6. `bun run check` and `bun test` at the root. `app/src/overrides.test.ts` fails if TrueForge moved `@assistant-ui/store` or `tap`: update the root `overrides` to the versions in the snapshot's `pnpm-lock.yaml`.
7. Fix what the API changes broke. The places that talk to TrueForge directly: `lib/trueforge.ts`, `mcp/src/sessions/`, `app/src/trace/`, `experiments/lib/`, and the scripts under `harness/scripts/` and `mcp/scripts/`.
8. Run the stack ([run-the-stack.md](run-the-stack.md)). `bun run dev` checks the server's `/healthz` version against the pin.
9. Run the live checks ([run-an-experiment.md](run-an-experiment.md#live-checks-and-the-red-team)) and update the table under §5 of the [threat model](../THREAT_MODEL.md). Re-run an Experiment whose subject changed in the release; its record names the TrueForge version it ran on.
10. Update the version wherever the docs name it: the root `README.md`, `harness/README.md` ("What's pinned and why") and `docs/dependencies.md`. Then check the accepted advisories in `osv-scanner.toml` and §6 of the threat model that name a TrueForge package: a bump may fix one or bring a new one.
11. Open the PR. List what changed upstream, what you changed, and which live checks ran, then run `spec-review` and `/code-review` as `CLAUDE.md` says.

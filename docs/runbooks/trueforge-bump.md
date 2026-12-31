# Bump TrueForge

TrueForge ships as three npm packages: the server `@truefoundry/trueforge` (in `harness/`), the client `@truefoundry/trueforge-sdk` (root, `harness/`, `app/`, `mcp/`, `agents/`) and the chat UI `@truefoundry/trueforge-ui` (`app/`). They share a minor version, but the SDK and UI can lag the server by a patch release (0.184.2 runs with SDK and UI 0.184.1). The Source Snapshot pin (`snapshot.json`) must name the server's version, or `bun run dev`, the hooks and CI's `deps` job refuse to go on.

Dependabot brings TrueForge in a PR of its own (the `trueforge` group), which never merges by itself. It doesn't re-pin the snapshot, so its `deps` job fails, and a release that changes an API needs code changes too. Read it as a notice: do the bump on a branch of your own, and close Dependabot's PR once yours has merged. Don't push a re-pinned snapshot to Dependabot's branch, which would turn it green without the live checks below.

## Before you start

1. Read the release notes and the diff between the two attested commits for API changes: Turns, events, Approvals, Agent specs. 0.185, for example, takes only user messages on `POST /sessions/{id}/turns` and resumes a paused Turn from an Approval answer posted to its events, where 0.184 started a new Turn carrying the answer (found while scoping #152, see #160).
2. Check the release is at least 7 days old. `bunfig.toml` refuses anything newer, and the cooldown isn't bypassed.

## Bump

1. Branch from `main`.
2. Add each package at its own newest release that has cleared the cooldown, with `bun add --exact`, in every workspace that lists it (`grep -rl '@truefoundry/trueforge' --include=package.json . | grep -v node_modules`). Never edit `bun.lock` by hand.
3. `bun run check:release-age` and `bun run check:pins`.
4. `bun run snapshot:pin`. It reads the npm provenance attestation, checks its sha512 against `bun.lock`, and writes the attested commit to `snapshot.json`. If there is no attestation it stops; pinning by hand (`-- --sha <commit>`) is a decision to note in the PR.
5. `bun run snapshot` fetches and generates the new snapshot read-only under `~/Library/Caches/forge-lab/trueforge-src/<sha>/`.
6. `bun run check` and `bun test` at the root. `app/src/overrides.test.ts` fails if TrueForge moved `@assistant-ui/store` or `tap`: update the root `overrides` to the versions in the snapshot's `pnpm-lock.yaml`.
7. Fix what the API changes broke. The places that talk to TrueForge directly: `lib/trueforge.ts`, `mcp/src/sessions/`, `app/src/trace/`, `experiments/lib/`, and the scripts under `harness/scripts/` and `mcp/scripts/`.
8. With the stack stopped, back up the database: `cp db.sqlite db.sqlite.pre-<version>` in `~/Library/Application Support/trueforge/db/`. A new version may migrate it on its first start, and the old one may not open it afterwards. Then run the stack ([run-the-stack.md](run-the-stack.md)). `bun run dev` checks the server's `/healthz` version against the pin, and that the guard refuses a foreign host. Open TrueForge's own UI too and look for policy errors in the browser's console ([ADR 0010](../decisions/0010-guard-in-front-of-trueforge.md)).
9. Run the live checks ([run-an-experiment.md](run-an-experiment.md#live-checks-and-the-red-team)) and update the table under §5 of the [threat model](../THREAT_MODEL.md). Re-run an Experiment whose subject changed in the release; its record names the TrueForge version it ran on.
10. Update the version and commit in the root `README.md` and `harness/README.md` ("What's pinned and why"). `bun test` fails until both match `snapshot.json`. Drop each root `override` listed in `docs/dependencies.md` that the new TrueForge already satisfies, and the line that names it. Then check the accepted advisories in `osv-scanner.toml` and §6 of the threat model that name a TrueForge package: a bump may fix one or bring a new one.
11. Open the PR. List what changed upstream, what you changed, and which live checks ran, then run `spec-review` and `/code-review` as `CLAUDE.md` says.

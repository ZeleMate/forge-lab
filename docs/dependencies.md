# Dependency policy

The full reasoning is in [research/security-review.md](research/security-review.md); [SECURITY.md](../SECURITY.md) lists the rules.

- **Exact pins, one lockfile.** Every version in every `package.json` is exact (`scripts/check-pins.ts`), `bun.lock` is committed, and CI installs with `bun install --frozen-lockfile --ignore-scripts`. Never edit `bun.lock` by hand.
- **Cooldown before adopting new releases.** Bun ignores releases newer than 7 days (`minimumReleaseAge` in `bunfig.toml`); Dependabot waits 7 days. No install scripts run (`ignoreScripts = true`, no `trustedDependencies`).
- **Scanning:** OSV-Scanner (every severity, accept list in `osv-scanner.toml`) on every PR and weekly; Dependabot alerts.
- **Overrides:** some advisories are fixed by the root `overrides` in `package.json` instead of being accepted (JSON has no comments, so the note lives here): undici, node-forge, follow-redirects, body-parser, fast-uri, qs, cross-spawn (7.1.2, which fixes GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f and also lifts `@opencode-ai/sdk`'s exact pin on 7.0.6, under promptfoo) and tar (7.5.24, which fixes GHSA-ph3c-p786-j4rp under `@daytona/sdk`; the other tar advisories need 8.x, whose `tar.create` returns a web stream that this SDK can't `.pipe()`, so they stay accepted). Drop each of these at the next TrueForge bump that ships the overridden version or later. One more sits under promptfoo instead: mongodb (7.9.1, which fixes GHSA-c5cf-gf4q-92vj; `mongoose` asks for `~7.8`). Drop it when promptfoo's `natural` brings a `mongoose` that allows 7.9.
- **CI-only tools** (Copier) are locked with hashes in `.github/tools/uv.lock`, apart from the app, with the same 7-day cooldown (`exclude-newer`). uv itself is pinned by hand in `.github/actions/uv` (URL plus SHA-256; Dependabot doesn't track it).
- **Adding a dependency:** confirm it exists on the official registry, is maintained, has a compatible licence, and is worth its weight. Prefer the standard library and Bun's built-ins.
- **Allowed licences:** MIT, Apache-2.0, BSD-2/3-Clause, ISC, Unicode-3.0, MPL-2.0 (file-level). Anything else needs an ADR.

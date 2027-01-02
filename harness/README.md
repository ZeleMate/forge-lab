# harness

A pinned, local TrueForge server for forge-lab, as the `@forge-lab/harness` workspace package. It follows the hardening rules in [docs/research/security-review.md](../docs/research/security-review.md).

## Machine prerequisites (macOS)

```bash
brew install node bun python@3.13 ripgrep
```

```bash
ln -s /opt/homebrew/opt/python@3.13/libexec/bin/python3 /opt/homebrew/bin/python3
```

`ripgrep` is for the MCP server's `search_text`; without `rg`, `bun run dev` stops at the MCP server.

The link matters. TrueForge's local sandbox looks for `python3` on a **fixed** path (`/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:…`) and ignores your `$PATH`. Without the link it finds macOS's Python 3.9, which passes TrueForge's startup check but crashes the sandbox bootstrap (`TypeError: unsupported operand type(s) for |`). The link also makes 3.13 your shell's default `python3`. To undo it: `rm /opt/homebrew/bin/python3`.

At startup the server logs which Python it picked: `Local sandbox fallback is available {… "python": "…3.13…"}`.

## OpenRouter account setup (done once, on openrouter.ai)

This lives in your OpenRouter account, not in the repo:

1. **API key** named `forge-lab`, with a **credit limit** ($5 so far).
2. **Privacy**: training on prompts off; zero-data-retention endpoints only, where offered.
3. **Routing defaults** for the Auto Router (`openrouter/auto`): open-weight model families, low cost tier. They're set at account level because TrueForge drops the per-request `plugins` field.

Put the key in the repo-root `.env`, which is git-ignored (`.env.example` lists the variable name):

```
OPENROUTER_API_KEY=sk-or-v1-…
```

## Run

Install once from the repo root (one `bun.lock` for all workspace packages), then start from here:

```bash
bun install --frozen-lockfile
```

```bash
cd harness && bun run start
```

Then, with the server up, register the models. You run this yourself, because it sends the key:

```bash
bun run apply:provider
```

The UI is at http://127.0.0.1:8790. Stop the server with Ctrl-C when you're done: it has no login, so it should only run while you're using it. `start` loads `scripts/trueforge-guard.ts` first, which refuses requests from web pages and other host names ([ADR 0010](../docs/decisions/0010-guard-in-front-of-trueforge.md)). It also refuses "Approve this tool in this session" and "… for next 10 minutes" for the `sessions` tools, so each of those calls needs its own one-time Approval; don't run the `trueforge` binary without it.

## Scripts

| Script | What it does |
|---|---|
| `start` | Starts TrueForge on `127.0.0.1:8790`, behind the guard and with telemetry off |
| `apply:provider` | Upserts the `openrouter` provider: `opus-5-5` (main), `glm-5-3-flash`, `deepseek-v4-flash`, `openrouter-auto`. Takes the key from the root `.env` even if the shell has one set, and sends it straight to TrueForge: no proxy, no redirects |
| `smoke [model…]` | Tool discovery, cache reads, and (on GLM) parallel subagents, via DeepWiki. Results go to `smoke-results/` |
| `sandbox-check` | Local sandbox exec, code mode, and isolation probes (network, TrueForge on loopback, real home, repo `.env`, writes). Exits 1 unless the sandbox ran the probes unchanged and their own output shows each one as expected. Results go to `sandbox-results/` |
| `session-api-check [guard]` | What an MCP tool sees of its own Session, self-cancel, forks from paused/cancelled/error Turns, inline replay and `PATCH`. Runs a throwaway MCP server on `127.0.0.1:8799` (8791 until #33; that port now belongs to Cartographer's MCP server). Expected vs observed in `session-api-results/README.md` |
| `ts-morph-bench -- --snapshot <dir> [--runs N]` | ts-morph cold start, first and warm latency of `find_declaration` / `find_references` / `type_of`, and RSS, on Bun and Node, over a Source Snapshot fetched outside the repo. Needs no server. Expected vs observed in `ts-morph-results/README.md` |
| `typecheck` | `tsc --noEmit` with [`tsconfig.json`](tsconfig.json), which extends the root `tsconfig.base.json`. `bun run typecheck` at the root runs it in every package. `bun run check` at the root runs it after Biome |

Shared API helpers and the port constants come from the `@forge-lab/lib` workspace package ([`lib/trueforge.ts`](../lib/trueforge.ts), [`lib/ports.ts`](../lib/ports.ts)); scripts import them as `@forge-lab/lib/trueforge` and `@forge-lab/lib/ports`. A minimal hand-rolled MCP server for Experiments is in `scripts/lib/probe-mcp.ts`.

## What's pinned and why

- `@truefoundry/trueforge` **0.190.0**, exact, with the root `bun.lock` committed. npm provenance names source commit `006ffaf5`, and `bun run snapshot:pin` checks the attested sha512 against `bun.lock`. The first pin, 0.179.2, was reviewed by hand in the security research; 0.180.0 was checked at its bump (PR 65): provenance, no install scripts, and no dependency changes besides its own first-party packages. 0.184.2 came in with Dependabot's grouped bump (PR 98), which re-pinned `snapshot.json`. 0.188.0 came in by hand, with the port to paused Turns that 0.185 brought; it adds `@getzep/zep-cloud`, used only when TrueFoundry mode turns long-term memory on (off by default). 0.189.0 also came in by hand: it adds `mermaid` and its tree (d3, cytoscape and others, 90 package versions) for diagrams in the chat, and artifact tools that are always off in standalone mode. 0.190.0 came in by hand too: it swaps `prom-client` for `@prometheus-io/client`, adds `@tanstack/react-table`, and moves the check on gated tool calls from sandbox scripts to the host. Those calls are still refused, because `CODE_MODE_APPROVALS_ENABLED` is off by default. Its first start migrates the local database (two migrations), and an older TrueForge may not open it afterwards, so copy `db.sqlite` first.
- The root [`bunfig.toml`](../bunfig.toml) refuses packages published less than 7 days ago, TrueForge's included. (0.179.2 was excepted while it was 2 days old; that exception ended at the 0.180.0 bump.)
- No install script runs, ours or any dependency's: the root `bunfig.toml` sets `ignoreScripts = true`. Without it, Bun runs scripts for packages on its built-in trust list even with no `trustedDependencies` (here better-sqlite3's implicit `node-gyp rebuild`; it loads a bundled prebuilt binary, so nothing needs it). `protobufjs`'s version-warning `postinstall` is skipped too. With the isolated linker `bun pm untrusted` no longer lists skipped scripts, so check with `bun install --verbose | grep Scripts` (expect no output).
- The root `bunfig.toml` also sets `env = false`, so `bun run`, `bun <file>` and `bun -e` never load a `.env` on their own; `apply:provider` names `--env-file=../.env`. `bun install` still reads `.env` (Bun 1.4.3), another reason no install script may run. Bun reads `env = false` only from the folder a command starts in, so keep `.env` files at the repo root and in `mcp/`, never in `harness/`.

## Runtime settings (in the `start` script)

| Variable | Value | Why |
|---|---|---|
| `HOST` | `127.0.0.1` | Loopback only, never the network |
| `PORT` | `8790` | TrueForge's default |
| `DO_NOT_TRACK` | `1` | Disables OpenUI's install telemetry, as a second safeguard |
| `SENTRY_ENABLED` | `false` | Already the default; set explicitly |
| `OUTBOUND_URL_ALLOWED_HOSTS` | `["127.0.0.1"]` | TrueForge's outbound URL guard blocks loopback, so without this it refuses to register our own MCP servers on `127.0.0.1`. It allows the whole host (every port), not one URL |

TrueForge keeps its data (including the OpenRouter key, unencrypted) in `~/Library/Application Support/trueforge/db/db.sqlite`, and sandboxes under `…/trueforge/sandboxes/`.

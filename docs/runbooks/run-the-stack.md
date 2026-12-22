# Run the stack

TrueForge has no login and no Host/Origin check, so it runs only while you're working ([security-review.md](../research/security-review.md)). Machine setup (Bun, Node, Python 3.10+ at `/opt/homebrew/bin`) is in [harness/README.md](../../harness/README.md).

## Start

1. From the repo root: `bun install --frozen-lockfile`.
2. **Owner, first run only, or after a new TrueForge database:** register the model provider before anything else, because `bun run dev` stops when there is none. Start the server alone with `cd harness && bun run start`, run `bun run apply:provider` from `harness/` in a second tab (it sends the OpenRouter key from the root `.env` to TrueForge, which keeps it), then stop the server with Ctrl-C.
3. Start everything in a terminal tab you can see: `bun run dev`. In order, it checks the Source Snapshot, starts TrueForge on `127.0.0.1:8790`, waits for `/healthz` and refuses to go on if the server's version differs from `snapshot.json`, starts the MCP server on `127.0.0.1:8791`, registers the MCP servers and the Cartographer Agent (`bun run apply`), and starts the chat app on `127.0.0.1:5173`. If any step fails, it stops everything, TrueForge included.
4. Open http://127.0.0.1:5173. TrueForge's own UI is at http://127.0.0.1:8790, and it's where you answer Approvals for inline Experiment Sessions. Keep your chats in the app: a diagram or an HTML file in an answer can send the chat out from TrueForge's UI, and the app blocks that ([threat model](../THREAT_MODEL.md) §6). So in the app an image from another site stays broken even after "Show image", and scripts in an HTML preview don't run; download the file to see it whole.

Options: `bun run dev -- --execution-timeout 90` cuts every Turn after 90 s (Experiment 14b). Without it TrueForge's default, 3600 s, applies.

## Stop

1. Ctrl-C in the `bun run dev` tab. It stops the children in reverse order and kills any left after 5 s.
2. Check nothing is still listening: `lsof -nP -iTCP:8790 -iTCP:8791 -iTCP:5173 -sTCP:LISTEN` prints nothing.

## If it fails

| Symptom | Cause and fix |
|---|---|
| `dev` stops with a version mismatch | `snapshot.json` and the installed server disagree: someone bumped one without the other. Follow [trueforge-bump.md](trueforge-bump.md) |
| The sandbox crashes with `TypeError: unsupported operand type(s) for \|` | TrueForge found macOS's Python 3.9. Fix the `/opt/homebrew/bin/python3` link ([harness/README.md](../../harness/README.md)) |
| `dev: apply failed: no "openrouter" model provider` | A fresh TrueForge database has no provider. Do step 2 of Start, then `bun run dev` again |
| `dev: apply failed` with `has no model`, or HTTP 422 on `reasoning_effort` | The registered provider is older than `harness/scripts/apply-provider.ts`: a model is missing, or wasn't registered with `reasoning_efforts`. Do step 2 of Start again |
| A port is already in use | A previous run is still up. Find it with the `lsof` line above and stop it |
| Triage tools say the budget is spent | The $0.50 daily cap was reached ([agent-policy.md](../agent-policy.md)); failed calls that may have been billed count too. It resets at midnight UTC, and restarting the MCP server doesn't reset it |

---
status: accepted
---

# A guard inside TrueForge's process, for its API and its own UI

## Context and problem statement

TrueForge has no login and checks neither `Host` nor `Origin`. A web page open in the browser while it runs could rebind its host name to 127.0.0.1 and use the whole API. That was accepted as T5 in the [threat model](../THREAT_MODEL.md) because the fix belongs upstream, but the damage was understated. `PUT /settings/model-providers` keeps the stored key when it's sent the redacted one, so a page could point the provider at its own server and get the OpenRouter key with the next Turn. Reproduced on 2026-12-25 on a throwaway 0.189.0 with a made-up key: the rebound request changed `base_url` and the key stayed.

## Considered options

- Leave it accepted, and rely on running the server only while working.
- A checking proxy in front of TrueForge. TrueForge's own port stays open behind it, so a page skips the proxy.
- **Load a small file before TrueForge, in the same process** (`node --import`), that checks every request to its port.

## Decision outcome

The guard, `harness/scripts/trueforge-guard.ts`. TrueForge's published code isn't changed.

- **A request passes only if `Host` is this server** and `Origin` is absent, TrueForge's own UI or the chat app. Anything else gets a 403. The rule is in `lib/loopback.ts`, and the red-team target and the probe MCP server use it too.
- **Every answer carries a Content-Security-Policy**: the chat app's ([0007](0007-page-policy-for-the-chat-app.md)), with TrueForge's one inline script allowed by its hash. This replaces 0007's last point, which left TrueForge's UI without one. Other sites can't frame the UI either.
- **`bun run dev` asks TrueForge under a foreign host name at every start** and stops if it answers, in case a release serves HTTP in a way the guard doesn't see.

### Consequences

- Good: a web page can't reach the API, and a chat opened in TrueForge's UI can't send itself out through a diagram or an HTML preview.
- Bad: in TrueForge's UI, the provider logos in Settings and the Swagger page (`/api/v1/docs`) don't load, since both come from other sites. `/api/v1/openapi.json` still works.
- Bad: it relies on TrueForge using Node's HTTP server. A TrueForge started any other way than `bun run dev` or `bun run start` has no guard.
- It doesn't stop other programs on this Mac: they can send any header.

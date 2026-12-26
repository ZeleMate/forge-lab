---
status: accepted
---

# A Content-Security-Policy for the chat app, and none for TrueForge's own UI

## Context and problem statement

An answer can make the browser load things by itself. Since TrueForge 0.189 the chat UI draws Mermaid diagrams, whose image nodes fetch any URL, and it opens an HTML file the Agent wrote in a small frame that runs the file's scripts. Neither asks first, and neither is a tool call, so no Approval stands in the way. Text injected into a source file or a Session could use either to send the chat to someone else's server as soon as the chat is opened. Both were reproduced on 2026-12-22 in Chromium, with a stand-in TrueForge.

## Decision outcome

- **The chat app's page carries a Content-Security-Policy** (`app/index.html`): it loads from and connects to its own server only, plus Google Fonts for the UI SDK's font. The preview frame gets the same policy from the browser.
- **Inline scripts need a nonce that is new at every start** (`app/vite.config.ts`). Vite's own inline script has it; a script in a file the Agent wrote can't.
- **Script files come from the app's own server only.** *(Added 2026-12-26.)* The nonce alone doesn't ensure that: a script that has it passes it on to whatever it `import()`s, from any server. In development `@openuidev/react-lang`, under the chat UI, ran an unpinned script from `cdn.jsdelivr.net` that way. The page now carries a second policy, `script-src-elem 'self' 'unsafe-inline'`. The browser applies both, so an inline script still needs the nonce. The devtools widget that asked for the script is replaced with an empty one (`app/src/no-devtools.ts`), so it doesn't fill the console with a refusal at every start.
- **Inline styles stay allowed.** Mermaid puts its colours in `<style>` elements, and without them every shape turns black. A style can't load anything the other rules don't allow.
- **The policy is in the page and not in a header**, because Vite answers a cached page with 304 and no new headers, so a browser would keep the old policy, or none.
- **TrueForge's own UI on port 8790 stays without one.** The page is TrueForge's. Chats belong in the app; the risk is accepted in the threat model. *(2026-12-25: replaced by [0010](0010-guard-in-front-of-trueforge.md), which gives it the same policy.)*

### Consequences

- Good: opening a chat can't send it out through what an answer loads.
- Bad: an image from another site stays broken in the app, even after "Show image", and scripts in an HTML preview don't run.
- Bad: a `dns-prefetch` link can still make the browser look up a host name, which no policy rule covers.
- Bad: a TrueForge bump that loads something new from elsewhere breaks quietly, with only a line in the browser's console. Look there when something in the UI doesn't show.

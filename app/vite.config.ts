// The browser only ever talks to Vite's origin, and Vite forwards /api to TrueForge,
// so the server needs no CORS and the UI SDK can use a same-origin base URL.

import { fileURLToPath } from "node:url";
import { injectScriptHashes } from "@forge-lab/lib/csp";
import { HOST, PORTS, TRUEFORGE_ORIGIN } from "@forge-lab/lib/ports";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// `order: "post"` runs after Vite and `@vitejs/plugin-react` finish editing index.html,
// so every inline script they inject is hashed into the page's Content-Security-Policy.
const cspHashesPlugin: Plugin = {
  name: "forge-lab:csp-hashes",
  transformIndexHtml: {
    order: "post",
    handler: injectScriptHashes,
  },
};

// Vite's "open in editor" endpoint starts a program on the Mac for a plain GET, which any
// web page can send with an `<img>`. The price: clicking a file in Vite's error overlay
// no longer opens it. `configureServer` runs before Vite adds its own handlers, so this
// one answers first, for the path with or without a query.
const noOpenInEditorPlugin: Plugin = {
  name: "forge-lab:no-open-in-editor",
  configureServer(server) {
    // The leading `_` marks a parameter as unused on purpose.
    server.middlewares.use("/__open-in-editor", (_req, res) => {
      res.statusCode = 403;
      res.end("Refused: opening files in the editor is off\n");
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), cspHashesPlugin, noOpenInEditorPlugin],
  resolve: {
    // An empty stand-in for a widget that would load its code from a CDN (see the file).
    alias: { "@openuidev/devtools": fileURLToPath(new URL("./src/no-devtools.ts", import.meta.url)) },
    // These must resolve to one copy, or the SDK throws "requires an AuiProvider".
    dedupe: ["react", "react-dom", "@assistant-ui/core", "@assistant-ui/react", "@assistant-ui/store"],
  },
  server: {
    host: HOST,
    port: PORTS.vite,
    strictPort: true,
    // Vite's default lets a page on any other localhost port read these answers,
    // and through the proxy below that is the whole TrueForge API: every chat, and
    // the settings. Our own page is same-origin and needs no CORS header.
    cors: false,
    // Another page can't put the app in a frame and trick a click on Approve.
    headers: { "X-Frame-Options": "DENY" },
    proxy: {
      "/api": {
        target: TRUEFORGE_ORIGIN,
        changeOrigin: true,
        configure(proxy) {
          // Stop anything between us and the browser from buffering SSE streams.
          proxy.on("proxyRes", (res) => {
            if (res.headers["content-type"]?.includes("text/event-stream")) {
              res.headers["cache-control"] = "no-cache";
              res.headers["x-accel-buffering"] = "no";
            }
          });
        },
      },
    },
  },
});

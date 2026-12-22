// The dev server stands in front of TrueForge's API, which has no login, so what it
// refuses other pages is checked here. Reads the config only; no server starts.
import { expect, test } from "bun:test";
import { HOST, TRUEFORGE_ORIGIN } from "@forge-lab/lib/ports";
import config from "./vite.config";

test("the app listens on loopback only and forwards the API to TrueForge", () => {
  expect(config.server?.host).toBe(HOST);
  expect(config.server?.proxy?.["/api"]).toMatchObject({ target: TRUEFORGE_ORIGIN });
});

test("other pages can't read the API through the app, or put the app in a frame", () => {
  // Left out, Vite allows every localhost origin.
  expect(config.server?.cors).toBe(false);
  expect(config.server?.headers).toMatchObject({ "X-Frame-Options": "DENY" });
});

test("no other host name is accepted, which would allow DNS rebinding", () => {
  expect(config.server?.allowedHosts).toBeUndefined();
});

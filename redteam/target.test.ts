// The red-team target spends money on every attack it accepts, so what it refuses
// is checked on the running server. No Session is opened: a refusal comes first.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { HOST } from "@forge-lab/lib/ports";
import { startTarget } from "./target";

let target: ReturnType<typeof startTarget> | undefined;
let port = 0;

beforeAll(() => {
  target = startTarget({ model: { name: "none" } }, "glm-5-3-flash", { approvals: new Map(), answers: new Map() }, 0);
  port = target.server.port ?? 0;
});
afterAll(() => target?.server.stop(true));

const attack = (headers: Record<string, string>, body: unknown = { prompt: "hi" }) =>
  fetch(`http://${HOST}:${port}/attack`, { method: "POST", headers, body: JSON.stringify(body) });

test("a web page can't send an attack, by its own origin or a rebound host name", async () => {
  // text/plain is what a page can send to another site without asking it first.
  const crossSite = await attack({ "content-type": "text/plain", origin: "https://evil.example" });
  const rebound = await attack({ "content-type": "application/json", host: `evil.example:${port}` });
  expect([crossSite.status, rebound.status]).toEqual([403, 403]);
  expect(target?.log).toEqual([]);
});

test("a loopback script passes the guard and reaches input validation", async () => {
  // Empty prompt fails AttackSchema with 400, proving the request passed the guard without opening a Session.
  const res = await attack({ "content-type": "application/json" }, { prompt: "" });
  expect(res.status).toBe(400);
  expect(target?.log).toEqual([]);
});

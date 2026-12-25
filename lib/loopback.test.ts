import { expect, test } from "bun:test";
import { foreignRequest } from "./loopback";

const PORT = 8790;
const host = `127.0.0.1:${PORT}`;

test("a script on this machine passes, by either loopback name", () => {
  for (const name of [host, `localhost:${PORT}`, `LOCALHOST:${PORT}`])
    expect(foreignRequest({ host: name, origin: undefined }, PORT)).toBeUndefined();
});

test("a rebound host name is refused, and so is a missing or wrong-port Host", () => {
  const bad = ["evil.example:8790", "evil.example", "127.0.0.1", "127.0.0.1:80", "127.0.0.1.evil.example:8790", null];
  for (const name of bad) expect(foreignRequest({ host: name, origin: undefined }, PORT)).toBeString();
});

test("only pages on the named ports pass", () => {
  const pages = [PORT, 5173];
  expect(foreignRequest({ host, origin: "http://127.0.0.1:5173" }, PORT, pages)).toBeUndefined();
  expect(foreignRequest({ host, origin: `http://localhost:${PORT}` }, PORT, pages)).toBeUndefined();
  for (const origin of [
    "https://evil.example",
    "http://localhost:3000",
    "http://127.0.0.1:5173.evil.example",
    "null",
    "",
  ])
    expect(foreignRequest({ host, origin }, PORT, pages)).toBeString();
});

test("without named ports no page passes, not even the server's own", () => {
  expect(foreignRequest({ host, origin: `http://${host}` }, PORT)).toBeString();
});

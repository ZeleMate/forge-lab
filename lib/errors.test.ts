import { expect, test } from "bun:test";
import { errorText } from "./errors";

test("reads an Error's message, and turns anything else thrown into text", () => {
  expect(errorText(new TypeError("no such Turn"))).toBe("no such Turn");
  expect(errorText("plain text")).toBe("plain text");
  expect(errorText(undefined)).toBe("undefined");
});

import { describe, expect, test } from "bun:test";
import { parseExecutionTimeout } from "./dev-args";

describe("parseExecutionTimeout", () => {
  test("no flag keeps TrueForge's default", () => {
    expect(parseExecutionTimeout([])).toEqual({ ok: true, seconds: undefined });
  });

  test("reads whole seconds after the flag", () => {
    expect(parseExecutionTimeout(["--execution-timeout", "90"])).toEqual({ ok: true, seconds: 90 });
  });

  // `test.each` runs one test per row; `%p` prints the row's value in the test name.
  test.each([["abc"], ["5"], ["90.5"], ["-90"]])("refuses %p", (value) => {
    expect(parseExecutionTimeout(["--execution-timeout", value]).ok).toBe(false);
  });

  test("refuses the flag with no value", () => {
    expect(parseExecutionTimeout(["--execution-timeout"]).ok).toBe(false);
  });

  test("reads the `=` form too", () => {
    expect(parseExecutionTimeout(["--execution-timeout=90"])).toEqual({ ok: true, seconds: 90 });
  });

  // Ignored, either would start the stack with TrueForge's one-hour default.
  test.each([["--execution-timout"], ["90"]])("refuses the unknown argument %p", (arg) => {
    expect(parseExecutionTimeout([arg]).ok).toBe(false);
  });
});

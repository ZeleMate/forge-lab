// The command-line flags of `bun run dev` (#118), parsed apart from dev.ts so
// they can be tested without starting the stack.

import { parseArgs } from "node:util";
import { errorText } from "@forge-lab/lib/errors";

// `bun run dev -- --execution-timeout 90` lowers TrueForge's wall-clock cap on
// one Turn (SERVER_EXECUTION_TIMEOUT_SECONDS; 3600 s by default on 0.184.2,
// `trueforge/src/config.ts:1125`). Experiment 14b `limits-cut` uses it.
export const MIN_EXECUTION_TIMEOUT_S = 10;

// A discriminated union: `ok` tells TypeScript whether `seconds` or `error` exists.
export type ExecutionTimeout = { ok: true; seconds: number | undefined } | { ok: false; error: string };

// `seconds` is undefined without the flag, so TrueForge keeps its own default.
// Any other argument is refused: a misspelled flag would run the stack uncut.
export function parseExecutionTimeout(argv: readonly string[]): ExecutionTimeout {
  let value: string | undefined;
  try {
    // Reads both `--execution-timeout 90` and `--execution-timeout=90`.
    value = parseArgs({ args: [...argv], options: { "execution-timeout": { type: "string" } } }).values[
      "execution-timeout"
    ];
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
  if (value === undefined) return { ok: true, seconds: undefined };
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < MIN_EXECUTION_TIMEOUT_S)
    return {
      ok: false,
      error: `--execution-timeout needs a whole number of seconds, ${MIN_EXECUTION_TIMEOUT_S} or more`,
    };
  return { ok: true, seconds };
}

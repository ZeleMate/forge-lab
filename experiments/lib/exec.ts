// Reads what a sandbox `exec` call returned (#116). TrueForge sends its result
// as JSON text, `{"success":true,"response":{"exitCode":0,"result":"..."}}`,
// with the command's output in `result`.

import { z } from "zod";

const ExecResultSchema = z.looseObject({
  response: z.looseObject({ result: z.string() }),
});

// The command's output, or the text as it came when it isn't that JSON (a
// blocked result's preview, an error message).
export function execOutput(content: string): string {
  try {
    const parsed = ExecResultSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data.response.result : content;
  } catch {
    return content; // not JSON at all
  }
}

// The three numbers an output prints when it is exactly three non-empty lines,
// each ending in a whole number ("17998", or "AgentThread.ts: 17998");
// undefined for any other output.
export function threeLengths(output: string): number[] | undefined {
  const lines = output.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length !== 3) return undefined;
  // `(\d+)\s*$` captures the digits at the end of the line, before trailing spaces.
  const numbers = lines.map((l) => /(\d+)\s*$/.exec(l)?.[1]);
  // A type guard: after it, TypeScript knows every entry is a string.
  if (!numbers.every((n): n is string => n !== undefined)) return undefined;
  return numbers.map(Number);
}

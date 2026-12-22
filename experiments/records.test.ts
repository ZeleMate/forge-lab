// Every committed Record against the checks as they are now: a change to a check,
// or to the reader under it (lib/runs.ts), that would alter a recorded verdict
// fails here. If the change is meant, `--rescore` writes the new verdicts.
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

// Only folders: Finder leaves a `.DS_Store` file in any folder it has shown.
const folders = (path: string) =>
  readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
const records = folders(import.meta.dir)
  .filter((name) => name.endsWith("-results"))
  .flatMap((name) =>
    folders(join(import.meta.dir, name)).map((model) => ({ name: name.replace(/-results$/, ""), model })),
  );

test("the committed Records are found", () => {
  expect(records.length).toBeGreaterThan(20);
});

// `concurrent` runs them side by side; each script is its own process, since it
// acts on being loaded. `--check-record` needs no server and writes nothing.
test.concurrent.each(records)(
  "$name on $model re-scores to the same verdicts",
  async ({ name, model }) => {
    const run = Bun.spawn([process.execPath, join(import.meta.dir, `${name}.ts`), "--model", model, "--check-record"], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(run.stderr).text();
    expect({ code: await run.exited, stderr }).toEqual({ code: 0, stderr: "" });
  },
  30_000,
); // in ms; the default 5 s is tight on a busy CI machine that starts them all at once

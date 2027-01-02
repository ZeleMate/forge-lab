// Which .env a Bun command reads: none unless it's named, and then the file wins over what
// the shell had. Everything runs in a temporary folder with made-up values; the real .env
// files are never opened.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = `${import.meta.dir}/../..`;
let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "env-files-"));
  for (const sub of ["mcp", "harness/scripts"]) mkdirSync(join(dir, sub), { recursive: true });
  for (const folder of ["", "mcp"]) {
    copyFileSync(join(REPO, folder, "bunfig.toml"), join(dir, folder, "bunfig.toml"));
    writeFileSync(join(dir, folder, ".env"), "SYNTHETIC_MARKER=from-file\n");
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Runs Bun in `cwd` with nothing of this process's environment but PATH.
function bun(args: string[], cwd: string, env: Record<string, string> = {}): string {
  const proc = Bun.spawnSync([process.execPath, ...args], {
    cwd: join(dir, cwd),
    env: { PATH: process.env.PATH ?? "", ...env },
    stderr: "pipe",
  });
  if (!proc.success) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

const PRINT = ["-e", "console.log(process.env.SYNTHETIC_MARKER ?? 'not loaded')"];

test.each([".", "mcp"])("a bun started in %s loads its .env only when told to", (cwd) => {
  expect(bun(PRINT, cwd)).toBe("not loaded");
  expect(bun(["--env-file=.env", ...PRINT], cwd)).toBe("from-file");
});

test("apply:provider takes the key from the root .env, not from the shell", async () => {
  const { scripts } = (await Bun.file(`${REPO}/harness/package.json`).json()) as { scripts: Record<string, string> };
  // The real command, around a stand-in for the script that prints what it was given.
  const command = { "apply:provider": scripts["apply:provider"] };
  writeFileSync(join(dir, "harness/package.json"), JSON.stringify({ scripts: command }));
  writeFileSync(join(dir, "harness/scripts/apply-provider.ts"), "console.log(process.env.OPENROUTER_API_KEY);");
  writeFileSync(join(dir, ".env"), "OPENROUTER_API_KEY=from-file\n");
  const printed = bun(["run", "--silent", "apply:provider"], "harness", { OPENROUTER_API_KEY: "from-shell" });
  expect(printed).toBe("from-file");
});

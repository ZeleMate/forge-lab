// Run the real dependency CLIs against a disposable root, with no registry or user Git configuration.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@forge-lab/lib/snapshot";

export function dependencyFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "forge-deps-"));
  const env = { HOME: cwd, PATH: "/usr/bin:/bin" };
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  mkdirSync(join(cwd, "node_modules/@forge-lab/lib"), { recursive: true });
  write("node_modules/@forge-lab/lib/snapshot.ts", "export const REPO_ROOT = process.cwd();");
  for (const file of ["check-pins.ts", "lock-floors.ts", "check-release-age.ts"]) {
    copyFileSync(join(import.meta.dir, file), join(cwd, file));
  }
  for (const file of ["bunfig.toml", "bun.lock"]) copyFileSync(join(REPO_ROOT, file), join(cwd, file));
  return {
    cwd,
    write,
    run: (...args: string[]) => Bun.spawnSync([process.execPath, ...args], { cwd, env, stderr: "pipe" }),
    // A using declaration calls this method when the test leaves its scope, even on failure.
    [Symbol.dispose]() {
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

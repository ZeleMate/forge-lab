// The checks behind lefthook.yml that need more than one command (#30).
//
//   bun scripts/hooks.ts no-env <file>...   refuse staged .env files (pre-commit)
//   bun scripts/hooks.ts pre-push           refuse pushes to main, scan pushed commits (pre-push)
//   bun scripts/hooks.ts no-home-paths      refuse a real macOS home path in the index (pre-commit, CI)
//
// The hooks are the first gate on this repo; CI and the ruleset on `main` come
// after (SECURITY.md).

import { basename } from "node:path";

// Spawn tools by absolute path, never by a name looked up in whatever PATH is set.
// Homebrew's prefix on Apple silicon; #30 installs gitleaks from homebrew/core.
const GITLEAKS = "/opt/homebrew/bin/gitleaks";
const MAIN = "refs/heads/main";
// Git sends forty zeros for "no commit": a new branch's remote side, or a deletion's local side.
const NO_COMMIT = /^0{40}$/;
const GIT = "/usr/bin/git";

function fail(message: string): never {
  console.error(`hooks: ${message}`);
  process.exit(1);
}

function noEnv(files: string[]): void {
  // `.env.example` holds variable names only; every other `.env*` may hold a live key.
  const staged = files.filter(
    (file) => basename(file).toLowerCase().startsWith(".env") && basename(file) !== ".env.example",
  );
  if (staged.length > 0) {
    fail(`refusing to commit ${staged.join(", ")}; unstage with \`git restore --staged <file>\``);
  }
}

// Recorded results once carried the owner's username in sandbox paths, and
// Gitleaks doesn't flag those. `/Users/<user>` is the placeholder lib/record.ts writes.
function hasHome(text: string): boolean {
  const home = /\/users\/[^[<\s"'\x60]/i;
  if (home.test(text)) return true;
  // matchAll yields one quoted string at a time, including escaped quotes inside JSON values.
  for (const [literal] of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    try {
      if (home.test(JSON.parse(literal))) return true;
    } catch {
      // Plain text can contain quotes that aren't valid JSON.
    }
  }
  return false;
}

function noHomePaths(): void {
  // A JSON slash can be literal, backslash-escaped, or a Unicode escape.
  const grep = Bun.spawnSync(
    [GIT, "grep", "--cached", "-z", "-n", "-I", "-i", "-F", "-e", "/users/", "-e", "\\/", "-e", "\\u00", "--", "."],
    { stdout: "pipe", stderr: "ignore", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" } },
  );
  if (grep.exitCode === 1) return;
  if (grep.exitCode !== 0) fail(`git grep exited ${grep.exitCode}`);
  // NUL separates file and line even if a filename contains a colon or newline.
  const where: string[] = [];
  for (const [, file, line, text] of grep.stdout.toString().matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)) {
    if (text && hasHome(text)) where.push(`${file}:${line}`);
  }
  if (where.length) fail(`real home paths in tracked files; replace them with /Users/<user>:\n  ${where.join("\n  ")}`);
}

// Git runs pre-push with one stdin line per ref being pushed:
// "<local ref> <local sha> <remote ref> <remote sha>".
async function prePush(): Promise<void> {
  // `Bun.stdin.text()` reads all of stdin; `await` waits for it to finish.
  const lines = (await Bun.stdin.text()).split("\n").filter((line) => line.trim() !== "");
  for (const line of lines) {
    // Array destructuring with holes: `[, a]` skips the first element.
    const [, localSha, remoteRef, remoteSha] = line.split(" ");
    if (!localSha || !remoteRef || !remoteSha) fail(`unexpected pre-push line: ${line}`);
    if (remoteRef === MAIN) fail("refusing to push to main; push a branch and open a PR so CI runs first");
    if (NO_COMMIT.test(localSha)) continue; // deleting a remote branch pushes no commits

    // Only the commits no remote has yet, as far as this clone knows. Not
    // `<remote sha>..<local sha>`: after someone else pushed to the branch, git
    // doesn't know the remote's commit here, and gitleaks then scans nothing and
    // passes. If the clone is behind, this scans a few commits twice instead.
    const range = `${localSha} --not --remotes`;
    const scan = Bun.spawnSync(
      [GITLEAKS, "git", "--no-banner", "--redact", `--log-opts=${range}`, "--exit-code", "1", "."],
      // gitleaks calls `git log` itself, so its PATH only needs /usr/bin (macOS's git).
      { stdout: "inherit", stderr: "inherit", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" } },
    );
    if (scan.exitCode !== 0) fail(`gitleaks flagged commits pushed to ${remoteRef}; see its report above`);
  }
}

// `process.argv` is [bun, script, ...args]; `slice(2)` keeps the args.
const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "no-env":
    noEnv(rest);
    break;
  case "pre-push":
    await prePush();
    break;
  case "no-home-paths":
    noHomePaths();
    break;
  default:
    fail(`unknown command ${command}; use no-env, pre-push or no-home-paths`);
}

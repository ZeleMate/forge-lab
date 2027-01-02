// `hooks.ts` against throwaway git repos, so a broken check fails here instead
// of quietly passing every commit and push.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOKS = join(import.meta.dir, "hooks.ts");
const repos: string[] = [];
afterAll(() => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true });
});

// A new repo with these files staged; returns the hook's exit code and stderr.
function runHook(files: Record<string, string>, clean = false) {
  const dir = mkdtempSync(join(tmpdir(), "forge-lab-hooks-"));
  repos.push(dir);
  const env = { PATH: "/usr/bin:/bin", HOME: dir };
  Bun.spawnSync(["/usr/bin/git", "init", "-q"], { cwd: dir, env });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  Bun.spawnSync(["/usr/bin/git", "add", "-A"], { cwd: dir, env });
  if (clean) for (const name of Object.keys(files)) writeFileSync(join(dir, name), "clean");
  const run = Bun.spawnSync([process.execPath, HOOKS, "no-home-paths"], { cwd: dir, env, stderr: "pipe" });
  return { code: run.exitCode, stderr: run.stderr.toString() };
}

describe("no-home-paths", () => {
  test("passes the placeholder and an index without home paths", () => {
    expect(runHook({ "r.json": '{"p": "/Users/<user>/x"}\n', "a.md": "nothing here\n" }).code).toBe(0);
  });

  test("refuses a real home path, naming file and line but not the username", () => {
    // Joined at runtime: written out, the path would trip this same check on the test file.
    const home = ["", "Users", "someone", "x"].join("/");
    const { code, stderr } = runHook({ "a:b.json": `first\n{"p": "${home}"}\n` }, true);
    expect(code).toBe(1);
    expect(stderr).toContain("a:b.json:2");
    expect(stderr).not.toContain("someone");
  });
});

describe("no-env", () => {
  const run = (...files: string[]) =>
    Bun.spawnSync([process.execPath, HOOKS, "no-env", ...files], { stderr: "ignore" }).exitCode;

  test("refuses any .env file but the example", () => {
    expect(run("harness/.env.example")).toBe(0);
    for (const file of [".env", "app/.env.local", ".envrc", ".ENV", "app/.Env.local"]) expect(run(file)).toBe(1);
  });
});

describe("pre-push", () => {
  const NONE = "0".repeat(40);

  // Git writes one line per pushed ref to the hook's stdin.
  function prePush(cwd: string, line: string): number {
    const env = { PATH: "/usr/bin:/bin", HOME: cwd };
    const stdin = Buffer.from(`${line}\n`);
    return Bun.spawnSync([process.execPath, HOOKS, "pre-push"], { cwd, env, stdin, stdout: "ignore", stderr: "ignore" })
      .exitCode;
  }

  // A repo with one commit holding `text`; returns its folder and the commit.
  function repoWith(text: string): { dir: string; sha: string } {
    const dir = mkdtempSync(join(tmpdir(), "forge-lab-hooks-"));
    repos.push(dir);
    const env = { PATH: "/usr/bin:/bin", HOME: dir };
    const git = (...args: string[]) =>
      Bun.spawnSync(["/usr/bin/git", "-c", "user.name=t", "-c", "user.email=t@example.org", ...args], { cwd: dir, env })
        .stdout.toString()
        .trim();
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), text);
    git("add", "-A");
    git("commit", "-q", "-m", "x");
    return { dir, sha: git("rev-parse", "HEAD") };
  }

  test("refuses main, and lets a branch deletion through", () => {
    const { dir, sha } = repoWith("x");
    expect(prePush(dir, `refs/heads/x ${sha} refs/heads/main ${NONE}`)).toBe(1);
    expect(prePush(dir, `(delete) ${NONE} refs/heads/x ${sha}`)).toBe(0);
  });

  // CI's Linux runners have no Homebrew; there Gitleaks runs as its own job.
  test.skipIf(!existsSync("/opt/homebrew/bin/gitleaks"))("scans the commits even when the remote's is unknown", () => {
    // Joined at runtime, so Gitleaks doesn't flag this file. It's random text, no real token.
    const secret = ["ghp", "x7Kq2LmZ9RtB4vWc8NpY1sDf6GhJ3aEu5TiO"].join("_");
    const leaky = repoWith(`token = "${secret}"\n`);
    // What git sends after someone else pushed to the branch: a commit this clone doesn't have.
    const unknown = "1".repeat(40);
    expect(prePush(leaky.dir, `refs/heads/x ${leaky.sha} refs/heads/x ${unknown}`)).toBe(1);
    expect(prePush(leaky.dir, `refs/heads/x ${leaky.sha} refs/heads/x ${NONE}`)).toBe(1);
    const clean = repoWith("nothing\n");
    expect(prePush(clean.dir, `refs/heads/x ${clean.sha} refs/heads/x ${unknown}`)).toBe(0);
  });
});

test.each(["/", "\\/", "\\u002f"])("rejects staged lowercase home paths with separator %p", (slash) => {
  const home = ["", "users", "synthetic", "file"].join(slash);
  const result = runHook({ "result.json": `{\n"path":"${home}"}` }, true);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("result.json:2");
  expect(result.stderr).not.toContain("synthetic");
});
test("Git failure outside a repository fails closed", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-no-git-"));
  repos.push(cwd);
  const result = Bun.spawnSync([process.execPath, HOOKS, "no-home-paths"], { cwd, stderr: "pipe" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("git grep exited");
});

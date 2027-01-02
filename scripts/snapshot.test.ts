import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isComplete, MANIFEST_NAME, readManifest, readPin } from "@forge-lab/lib/snapshot";
import { finishCheckout, remove } from "./snapshot";

const core = "packages/trueforge-core/src/core/sandbox";
const local = "packages/trueforge/src/sandbox/local";
const input = `${core}/scripts/mcp_client.py`;
const output = `${core}/sandboxScripts.gen.ts`;

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "forge-snapshot-"));
  const dir = join(root, "checkout");
  const file = (path: string) => join(dir, path);
  for (const path of [
    ".gitignore",
    input,
    `${core}/scripts/skill_downloader.py`,
    `${local}/scripts/mcp_client_local.py`,
    ...["model", "mcp", "skill", "sandbox", "web-search"].map(
      (name) => `packages/trueforge/catalog/${name}-catalog.yaml`,
    ),
    "packages/trueforge/src/catalog/placeholder",
  ]) {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), path === ".gitignore" ? "*.gen.ts\n" : "fixture");
  }
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: dir,
      env: { HOME: root, PATH: "/usr/bin:/bin" },
    })
      .toString()
      .trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  const pin = { ...readPin(), sha: git("rev-parse", "HEAD") };
  return {
    dir,
    root,
    file,
    pin,
    git,
    finish: () => finishCheckout(dir, pin),
    ready: () => isComplete(readManifest(dir), pin, dir),
    [Symbol.dispose]() {
      execFileSync("/bin/chmod", ["-R", "u+w", root]);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.each([input, output, core, MANIFEST_NAME])("refuses a link at %s without changing its target", (path) => {
  using fixture = checkout();
  const target = join(fixture.root, "outside");
  const parent = path === core;
  if (parent) renameSync(fixture.file(core), target);
  else rmSync(fixture.file(path), { force: true });
  const sentinel = parent ? join(target, "sandboxScripts.gen.ts") : target;
  writeFileSync(sentinel, "untouched");
  symlinkSync(target, fixture.file(path));
  expect(() => fixture.finish()).toThrow(/unsafe snapshot file|expected a real directory|EEXIST/);
  expect(readFileSync(sentinel, "utf8")).toBe("untouched");
});

test("rejects the wrong checkout before generation", () => {
  using f = checkout();
  expect(() => finishCheckout(f.dir, { ...f.pin, sha: "0".repeat(40) })).toThrow("fetched HEAD");
});
test("a matching marker alone is incomplete", () => {
  using f = checkout();
  const empty = join(f.root, "empty");
  mkdirSync(empty);
  f.finish();
  writeFileSync(join(empty, MANIFEST_NAME), readFileSync(f.file(MANIFEST_NAME)), { mode: 0o444 });
  expect(isComplete(readManifest(empty), f.pin, empty)).toBe(false);
});
test.each([input, output, MANIFEST_NAME])("rejects tampering with %s even after permissions are restored", (path) => {
  using f = checkout();
  f.finish();
  expect(f.ready()).toBe(true);
  const file = f.file(path);
  const manifest = readManifest(f.dir);
  chmodSync(file, 0o644);
  writeFileSync(file, path === MANIFEST_NAME ? JSON.stringify({ ...manifest, sha: "0".repeat(40) }) : "changed");
  chmodSync(file, 0o444);
  expect(f.ready()).toBe(false);
});
test("rejects writable and missing generated output", () => {
  using f = checkout();
  f.finish();
  const file = f.file(output);
  expect(statSync(file).mode & 0o222).toBe(0);
  chmodSync(file, 0o644);
  expect(f.ready()).toBe(false);
  chmodSync(dirname(file), 0o755);
  rmSync(file);
  expect(f.ready()).toBe(false);
});

test("a linked checkout cannot be reused or removed through its alias", () => {
  using f = checkout();
  f.finish();
  const alias = join(f.root, "alias");
  symlinkSync(f.dir, alias);
  expect(readManifest(alias)).toBeUndefined();
  expect(() => remove(alias)).toThrow("real directory");
  expect(f.ready()).toBe(true);
});

test("checks cached HEAD independently of the manifest and the generated list", () => {
  using f = checkout();
  f.finish();
  const manifest = readManifest(f.dir);
  if (!manifest) throw new Error("missing fixture manifest");
  expect(isComplete({ ...manifest, generated: [] }, f.pin, f.dir)).toBe(false);
  const sha = "1".repeat(40);
  expect(isComplete({ ...manifest, sha }, { ...f.pin, sha }, f.dir)).toBe(false);
});

test("cleanup only unlocks directories inside the checkout", () => {
  using f = checkout();
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, f.file("linked-directory"));
  chmodSync(outside, 0o500);
  remove(f.dir);
  expect(statSync(outside).mode & 0o222).toBe(0);
});

test.each(["planted.ts", "ignored.gen.ts", "empty-directory", "link"])("rejects extra snapshot entry %s", (name) => {
  using f = checkout();
  f.finish();
  const parent = f.file("packages/trueforge/src");
  chmodSync(parent, 0o755);
  const target = join(parent, name);
  if (name === "empty-directory") mkdirSync(target);
  else if (name === "link") symlinkSync(f.file(input), target);
  else writeFileSync(target, "unexpected");
  chmodSync(parent, 0o555);
  expect(f.ready()).toBe(false);
});

const tracked = "packages/trueforge/src/catalog/placeholder";

test("a redirected core.worktree cannot hide changed tracked bytes", () => {
  using f = checkout();
  f.finish();
  const clean = join(f.root, "clean");
  cpSync(f.dir, clean, { recursive: true, filter: (path) => path !== f.file(".git") });
  chmodSync(f.file(".git"), 0o755);
  f.git("config", "core.worktree", clean);
  chmodSync(f.file(tracked), 0o644);
  writeFileSync(f.file(tracked), "changed bytes");
  chmodSync(f.file(tracked), 0o444);
  expect(f.ready()).toBe(false);
});

test("verification never executes a cached clean filter", () => {
  using f = checkout();
  f.finish();
  chmodSync(f.file(".git"), 0o755);
  chmodSync(f.file(".git/info"), 0o755);
  f.git("config", "filter.fixture.clean", "touch ../filter-ran && printf fixture");
  writeFileSync(f.file(".git/info/attributes"), `${tracked} filter=fixture\n`);
  chmodSync(f.file(tracked), 0o644);
  writeFileSync(f.file(tracked), "changed bytes");
  chmodSync(f.file(tracked), 0o444);
  const ready = f.ready();
  expect(existsSync(join(f.root, "filter-ran"))).toBe(false);
  expect(ready).toBe(false);
});

test("fresh generation reports the offending tracked path", () => {
  using f = checkout();
  writeFileSync(f.file(tracked), "changed bytes");
  expect(f.finish).toThrow(tracked);
});

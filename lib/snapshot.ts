// The Source Snapshot pin (the committed root `snapshot.json`) and where its
// fetched tree lives (#32). `scripts/snapshot.ts` writes both; the MCP server and
// `bun run dev` only read them: `import { openSnapshot } from "@forge-lab/lib/snapshot"`.
//
// Only `node:` modules here, no Bun APIs, so the MCP server could also run on Node.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { serverVersion } from "./trueforge";

// `import.meta.dirname` is the folder of this file (Bun and Node 20.11+), so the
// paths below don't depend on the directory a command was started in.
export const REPO_ROOT = join(import.meta.dirname, "..");
export const PIN_FILE = join(REPO_ROOT, "snapshot.json");
// Written inside the fetched tree last, so a tree without it is an interrupted fetch.
export const MANIFEST_NAME = ".source-snapshot.json";

export const PACKAGE = "@truefoundry/trueforge";
// forge-lab's own cache folder, outside the repo: the Source Snapshot and the
// triage budget counter live here. forge-lab runs on macOS (see AGENTS.md); CI
// points the snapshot elsewhere with SOURCE_SNAPSHOT_DIR and never starts the server.
export const CACHE_DIR = join(homedir(), "Library/Caches/forge-lab");
export const DEFAULT_CACHE_ROOT = join(CACHE_DIR, "trueforge-src");

export type SnapshotPin = {
  version: string; // the npm version, as /healthz reports it
  sha: string; // the commit the npm provenance attestation names
  tagSha: string | null; // what the `v<version>` git tag points at (a later commit, kept as an alias)
  repo: string; // the git remote, from the attestation's workflow repository
  subjectDigest: string | null; // the attested tarball sha512 (hex); null when pinned by hand with --sha
};

// `&` combines two object types: everything a pin has, plus two more fields.
export type SnapshotManifest = SnapshotPin & { fetchedAt: string; generated: string[] };

const SHA = /^[0-9a-f]{40}$/;
export function isSha(value: string): boolean {
  return SHA.test(value);
}

// A type guard: when it returns true, the compiler treats `value` as a SnapshotPin.
function isPin(value: unknown): value is SnapshotPin {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const nullableString = (x: unknown) => x === null || typeof x === "string";
  return (
    typeof v.version === "string" &&
    typeof v.sha === "string" &&
    isSha(v.sha) &&
    nullableString(v.tagSha) &&
    typeof v.repo === "string" &&
    nullableString(v.subjectDigest)
  );
}

export function readPin(): SnapshotPin {
  if (!existsSync(PIN_FILE)) throw new Error(`${PIN_FILE} is missing; run \`bun run snapshot:pin\``);
  const pin: unknown = JSON.parse(readFileSync(PIN_FILE, "utf8"));
  if (!isPin(pin)) throw new Error(`${PIN_FILE} is not a valid pin {version, sha, tagSha, repo, subjectDigest}`);
  return pin;
}

// The TrueForge version harness/package.json pins (the one `bun install` installs).
export function harnessPinVersion(): string {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "harness/package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const version = pkg.devDependencies?.[PACKAGE];
  if (!version) throw new Error(`harness/package.json does not pin ${PACKAGE}`);
  return version;
}

// The folder that holds one `<sha>/` per fetched snapshot. SOURCE_SNAPSHOT_DIR
// replaces it (not the `<sha>` folder itself), e.g. for a throwaway Experiment.
export function cacheRoot(): string {
  const root = process.env.SOURCE_SNAPSHOT_DIR || DEFAULT_CACHE_ROOT;
  if (!isAbsolute(root)) throw new Error(`SOURCE_SNAPSHOT_DIR must be an absolute path, got ${root}`);
  return root;
}

export function snapshotDir(sha: string): string {
  return join(cacheRoot(), sha);
}

// ---------- generate ----------

// Our own rewrite of upstream's 3 `build:gen` scripts at 198a2ead. Each reads
// files from the snapshot and wraps their text in a `JSON.stringify` string
// constant; the output matches theirs byte for byte, header line included.
type GenFile = { out: string; script: string; body: (read: (path: string) => string) => string };

const CATALOGS = [
  ["model-catalog.yaml", "shippedModelCatalogYaml", "modelCatalog.gen.ts"],
  ["mcp-catalog.yaml", "shippedMcpCatalogYaml", "mcpCatalog.gen.ts"],
  ["skill-catalog.yaml", "shippedSkillCatalogYaml", "skillCatalog.gen.ts"],
  ["sandbox-catalog.yaml", "shippedSandboxCatalogYaml", "sandboxCatalog.gen.ts"],
  ["web-search-catalog.yaml", "shippedWebSearchCatalogYaml", "webSearchCatalog.gen.ts"],
] as const;

const S = JSON.stringify; // short alias: the generated files are mostly `S(read(...))`

const GEN_FILES: GenFile[] = [
  // packages/trueforge-core/scripts/generate-sandbox-scripts.mjs
  {
    out: "packages/trueforge-core/src/core/sandbox/sandboxScripts.gen.ts",
    script: "generate-sandbox-scripts.mjs",
    body: (read) => {
      const dir = "packages/trueforge-core/src/core/sandbox/scripts";
      return `export const sandboxScripts = {
  mcpClient: ${S(read(`${dir}/mcp_client.py`))},
  skillDownloader: ${S(read(`${dir}/skill_downloader.py`))},
} as const;
`;
    },
  },
  // packages/trueforge/scripts/generate-local-sandbox-scripts.mjs
  {
    out: "packages/trueforge/src/sandbox/local/sandboxScripts.gen.ts",
    script: "generate-local-sandbox-scripts.mjs",
    body: (read) => `export const sandboxScripts = {
  mcpClientLocal: ${S(read("packages/trueforge/src/sandbox/local/scripts/mcp_client_local.py"))},
} as const;
`,
  },
  // packages/trueforge/scripts/generate-catalog.mjs: one file per catalog YAML
  ...CATALOGS.map(([yaml, exportName, outName]) => ({
    out: `packages/trueforge/src/catalog/${outName}`,
    script: "generate-catalog.mjs",
    body: (read: (path: string) => string) =>
      `export const ${exportName} = ${S(read(`packages/trueforge/catalog/${yaml}`))} as const;\n`,
  })),
];

// Check each component before descending. macOS itself aliases /var and /tmp to /private.
export function assertDirectory(path: string, allowMissing = false): void {
  const absolute = resolve(path);
  const canonical = process.platform === "darwin" ? absolute.replace(/^\/(var|tmp)(?=\/|$)/, "/private/$1") : absolute;
  let current = "/";
  for (const component of canonical.split("/").filter(Boolean)) {
    current = join(current, component);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat && allowMissing) return;
    if (!stat?.isDirectory()) throw new Error(`expected a real directory at ${current}`);
  }
}

function readRegular(path: string, readOnly = false) {
  assertDirectory(dirname(path));
  const stat = lstatSync(path);
  if (!stat.isFile() || (readOnly && (stat.mode & 0o222) !== 0)) throw new Error(`unsafe snapshot file: ${path}`);
  return readFileSync(path);
}

export function expectedFiles(dir: string) {
  const read = (path: string) => readRegular(join(dir, path)).toString("utf8");
  return GEN_FILES.map((file) => ({
    path: file.out,
    content: `// AUTO-GENERATED by scripts/${file.script} — do not edit.\n${file.body(read)}`,
  }));
}

export function writeNew(dir: string, path: string, content: string) {
  const target = join(dir, path);
  assertDirectory(dirname(target));
  // wx atomically refuses any existing leaf, including a dangling symlink.
  writeFileSync(target, content, { flag: "wx" });
}

export function readManifest(dir: string): SnapshotManifest | undefined {
  try {
    return JSON.parse(readRegular(join(dir, MANIFEST_NAME), true).toString("utf8")) as SnapshotManifest;
  } catch {
    return undefined;
  }
}

// Git ignores some untracked files. Walk every entry, including ignored files and empty directories.
function exactTree(dir: string, files: Set<string>): void {
  const directories = new Set<string>();
  for (const file of files) {
    for (let parent = dirname(file); parent !== "."; parent = dirname(parent)) directories.add(parent);
  }
  function visit(relative: string): void {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (path === ".git") continue; // cleanCheckout already required a real .git directory.
      if (entry.isSymbolicLink()) throw new Error(`unexpected snapshot symlink: ${path}`);
      if (entry.isDirectory()) {
        if (!directories.has(path)) throw new Error(`unexpected snapshot directory: ${path}`);
        visit(path);
      } else if (!entry.isFile() || !files.delete(path)) throw new Error(`unexpected snapshot entry: ${path}`);
    }
  }
  visit("");
  if (files.size) throw new Error(`missing snapshot file: ${files.values().next().value}`);
}

// Only read Git objects. Worktree diffs would honor the cache's core.worktree and clean filters.
function gitObjects(dir: string, args: string[], input?: string) {
  return execFileSync(
    "/usr/bin/git",
    [
      `--git-dir=${join(dir, ".git")}`,
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    {
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1" },
      input,
      stdio: ["pipe", "pipe", "pipe"],
      // The pinned checkout has about 45 MB of blobs. Bound the total response from a damaged cache.
      maxBuffer: 128 * 1024 * 1024,
    },
  );
}

type BlobEntry = { oid: string; path: string; executable: boolean };

function verifyBlobs(dir: string, entries: BlobEntry[]) {
  const input = entries.map(({ oid }) => `${oid}\n`).join("");
  const batch = gitObjects(dir, ["cat-file", "--batch"], input);
  let offset = 0;
  for (const { oid, path, executable } of entries) {
    const newline = batch.indexOf(10, offset);
    if (newline < 0) throw new Error(`missing Git blob header for ${path}`);
    const match = /^([0-9a-f]{40}) blob (0|[1-9][0-9]*)$/.exec(batch.toString("utf8", offset, newline));
    if (!match || match[1] !== oid) throw new Error(`invalid Git blob header for ${path} (${oid})`);
    const size = Number(match[2]);
    const start = newline + 1;
    const end = start + size;
    if (!Number.isSafeInteger(size) || batch[end] !== 10) throw new Error(`invalid Git blob length for ${path}`);
    const file = join(dir, path);
    if (Boolean(lstatSync(file).mode & 0o100) !== executable) throw new Error(`changed executable mode: ${path}`);
    // subarray shares the batch's memory, so comparing a binary blob needs no second copy of it.
    if (!readRegular(file).equals(batch.subarray(start, end))) throw new Error(`snapshot differs from Git: ${path}`);
    offset = end + 1;
  }
  if (offset !== batch.length) throw new Error("unexpected trailing data from git cat-file --batch");
}

function cleanCheckout(dir: string, sha: string) {
  assertDirectory(join(dir, ".git"));
  const head = gitObjects(dir, ["rev-parse", "HEAD"]).toString().trim();
  if (head !== sha) throw new Error(`snapshot HEAD is ${head}, expected ${sha}`);
  const tree = gitObjects(dir, ["ls-tree", "-rz", sha]).toString().split("\0");
  if (tree.pop() !== "") throw new Error("truncated git ls-tree output");
  const entries = tree.map((line) => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(line);
    if (!match?.[2] || !match[3] || isAbsolute(match[3]) || match[3].split("/").includes(".."))
      throw new Error(`invalid Git tree entry: ${JSON.stringify(line)}`);
    return { oid: match[2], path: match[3], executable: match[1] === "100755" };
  });
  exactTree(dir, new Set([...entries.map((entry) => entry.path), ...GEN_FILES.map((file) => file.out), MANIFEST_NAME]));
  verifyBlobs(dir, entries);
}

export function verifySnapshot(manifest: SnapshotManifest | undefined, pin: SnapshotPin, dir: string): void {
  if (
    !isPin(manifest) ||
    manifest.sha !== pin.sha ||
    manifest.version !== pin.version ||
    manifest.repo !== pin.repo ||
    manifest.tagSha !== pin.tagSha ||
    manifest.subjectDigest !== pin.subjectDigest ||
    typeof manifest.fetchedAt !== "string" ||
    !Number.isFinite(Date.parse(manifest.fetchedAt)) ||
    !Array.isArray(manifest.generated)
  )
    throw new Error(`invalid or mismatched ${MANIFEST_NAME} for ${pin.sha}`);
  cleanCheckout(dir, pin.sha);
  const files = expectedFiles(dir);
  if (manifest.generated.length !== files.length) throw new Error(`wrong generated file count in ${MANIFEST_NAME}`);
  for (const [index, { path, content }] of files.entries()) {
    if (manifest.generated[index] !== path) throw new Error(`expected ${path} in ${MANIFEST_NAME}`);
    if (!readRegular(join(dir, path), true).equals(Buffer.from(content)))
      throw new Error(`changed generated file: ${path}`);
  }
}

export function isComplete(manifest: SnapshotManifest | undefined, pin: SnapshotPin, dir: string): boolean {
  try {
    verifySnapshot(manifest, pin, dir);
    return true;
  } catch {
    // A partial restore, malformed repository or unreadable file is a cache miss.
    return false;
  }
}

// For the MCP server: the pinned snapshot's folder, or an error (#32: no degraded mode).
export function openSnapshot(): { dir: string; manifest: SnapshotManifest } {
  const pin = readPin();
  const dir = snapshotDir(pin.sha);
  const manifest = readManifest(dir);
  // After `isComplete` returns true, `manifest` is still typed `| undefined`;
  // checking it again here lets the compiler narrow it.
  if (!manifest || !isComplete(manifest, pin, dir)) {
    throw new Error(`no complete Source Snapshot for ${pin.version} at ${dir}; run \`bun run snapshot\``);
  }
  return { dir, manifest };
}

// For `bun run dev` (#35): the running server must be the version the snapshot pins.
export async function checkServerVersion(): Promise<{ ok: boolean; server: string; pinned: string }> {
  const [server, pinned] = [await serverVersion(), readPin().version];
  return { ok: server === pinned, server, pinned };
}

// The Source Snapshot lifecycle (#32, #34): a pinned, read-only copy of
// TrueForge's source for Cartographer to read.
//
//   bun run snapshot             ensure: fetch and generate the pinned snapshot if it's missing
//   bun run snapshot:pin         write snapshot.json for the installed TrueForge (only when bumping it)
//   bun run snapshot:pin -- --sha <commit>    pin by hand when there is no attestation
//   bun scripts/snapshot.ts check-pin       snapshot.json's version = harness/package.json's pin (#30's hook)
//   bun scripts/snapshot.ts check-server    snapshot.json's version = the running server's /healthz
//
// The snapshot is untrusted data. It is fetched outside the repo, its
// dependencies are never installed, and none of its code runs: the 7 `*.gen.ts`
// files its 3 generator scripts would write are written by `generate` below instead.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// `parseArgs` is Node's built-in command-line parser; Bun ships it too.
import { parseArgs } from "node:util";
import { errorText } from "@forge-lab/lib/errors";
import {
  cacheRoot,
  checkServerVersion,
  harnessPinVersion,
  isComplete,
  isSha,
  MANIFEST_NAME,
  PACKAGE,
  REPO_ROOT,
  readManifest,
  readPin,
  type SnapshotManifest,
  type SnapshotPin,
  snapshotDir,
} from "@forge-lab/lib/snapshot";
import { defaultFetch, type FetchFn } from "@forge-lab/lib/trueforge";
import { z } from "zod";

const DEFAULT_REPO = "https://github.com/truefoundry/trueforge";
const GITHUB_REPO = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;
const SLSA_V1 = "https://slsa.dev/provenance/v1";

// Spawn tools by absolute path, never by a name looked up in whatever PATH is set.
const GIT = "/usr/bin/git";
const CHMOD = "/bin/chmod";

// Optional runtime overrides so tests can exercise the full lifecycle against
// temp directories, local bare git repos, and injected fetch/server callbacks.
export type SnapshotRuntime = {
  repoRoot?: string;
  cacheRoot?: string;
  fetch?: FetchFn;
  serverVersion?: () => Promise<string>;
  defaultRepo?: string;
  resolveTag?: (repo: string, version: string) => string | null;
  log?: (line: string) => void;
  warn?: (line: string) => void;
};

// Runs a tool with a small, explicit environment and returns its trimmed stdout.
function run(cmd: string[], cwd?: string): string {
  const env = { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", GIT_TERMINAL_PROMPT: "0" };
  const proc = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString().trim();
}

// Git, with the fetched repository's hooks and fsmonitor switched off.
function git(dir: string, ...args: string[]): string {
  return run([GIT, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args]);
}

// ---------- attestation ----------

// The registry's answer, with only the parts we read. zod checks the value while
// the script runs, where a TypeScript type alone would just be believed.
const Attestations = z.object({
  attestations: z.array(
    z.object({ predicateType: z.string(), bundle: z.object({ dsseEnvelope: z.object({ payload: z.string() }) }) }),
  ),
});

// Only the parts of an in-toto statement (the decoded DSSE payload) we read.
const Statement = z.object({
  subject: z.array(z.object({ name: z.string(), digest: z.object({ sha512: z.string().optional() }) })),
  predicate: z.object({
    buildDefinition: z.object({
      externalParameters: z.object({ workflow: z.object({ repository: z.string() }) }),
      resolvedDependencies: z.array(z.object({ digest: z.object({ gitCommit: z.string().optional() }).optional() })),
    }),
  }),
});

// Parses `value`, or throws a message that names each wrong field (that's what
// `z.prettifyError` prints). `z.ZodType<T>` is any schema whose result is a `T`.
function read<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`${what} has an unexpected shape:\n${z.prettifyError(parsed.error)}`);
}

// Base64 JSON, as the DSSE envelope carries its payload.
function decode(payload: string): unknown {
  try {
    return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch (error) {
    throw new Error("the attestation's payload isn't base64 JSON", { cause: error });
  }
}

type AttestedBuild = { sha: string; repo: string; subjectDigest: string };

// Reads npm's provenance attestation for one TrueForge version (#32): which git
// commit the published tarball was built from. `locked` is bun.lock's sha512 for
// the same version, in hex. The attestation's signature is not checked (#32: no
// Sigstore); that digest matching is what ties the commit to the tarball we run.
// Everything here is untrusted input: any unexpected field throws.
function attestedBuild(body: unknown, version: string, locked: string): AttestedBuild {
  const { attestations } = read(Attestations, body, "the registry's answer");
  const slsa = attestations.find((a) => a.predicateType === SLSA_V1);
  if (!slsa) throw new Error(`${PACKAGE}@${version} has no ${SLSA_V1} attestation`);
  const statement = read(Statement, decode(slsa.bundle.dsseEnvelope.payload), "the attestation");

  const subjectName = `pkg:npm/${encodeURIComponent("@")}${PACKAGE.slice(1)}@${version}`;
  const subjectDigest = statement.subject.find((s) => s.name === subjectName)?.digest.sha512;
  if (!subjectDigest) throw new Error(`the attestation has no sha512 subject ${subjectName}`);
  if (subjectDigest !== locked) {
    const [attested, lock] = [subjectDigest.slice(0, 16), locked.slice(0, 16)];
    throw new Error(`attested sha512 ${attested}… != bun.lock's ${lock}…; refusing to pin`);
  }

  const build = statement.predicate.buildDefinition;
  const sha = build.resolvedDependencies[0]?.digest?.gitCommit ?? "";
  const repo = build.externalParameters.workflow.repository;
  if (!isSha(sha)) throw new Error(`the attestation names no git commit (got "${sha}")`);
  if (!GITHUB_REPO.test(repo)) throw new Error(`the attestation's repository "${repo}" is not a GitHub https URL`);
  return { sha, repo, subjectDigest };
}

// ---------- pin ----------

// bun.lock records the tarball's integrity as `sha512-<base64>`; the attestation
// gives the same digest as hex.
function lockfileDigest(version: string, repoRoot: string): string {
  // bun.lock is JSON with trailing commas, which `JSON.parse` rejects; Bun.JSONC accepts it.
  const lock = Bun.JSONC.parse(readFileSync(join(repoRoot, "bun.lock"), "utf8")) as {
    packages: Record<string, unknown[]>;
  };
  const entry = lock.packages[PACKAGE];
  // A lockfile package entry is a tuple: [id, registry, metadata, integrity].
  const [id, , , integrity] = entry ?? [];
  if (id !== `${PACKAGE}@${version}`) throw new Error(`bun.lock has ${String(id)}, not ${PACKAGE}@${version}`);
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    throw new Error(`bun.lock has no sha512 for ${id}`);
  }
  return Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
}

function installedVersion(repoRoot: string): string {
  const file = join(repoRoot, "harness/node_modules", PACKAGE, "package.json");
  if (!existsSync(file)) throw new Error(`${PACKAGE} is not installed; run \`bun install\` at the repo root`);
  const { version } = JSON.parse(readFileSync(file, "utf8")) as { version: string };
  const pinned = harnessPinVersion(repoRoot);
  if (version !== pinned) {
    throw new Error(`installed ${PACKAGE} is ${version} but harness/package.json pins ${pinned}`);
  }
  return version;
}

async function fetchAttestedBuild(version: string, repoRoot: string, fetchFn: FetchFn): Promise<AttestedBuild> {
  // `encodeURIComponent` turns the scope's `/` into `%2F`, as the registry expects.
  const url = `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(PACKAGE)}@${version}`;
  const res = await fetchFn(url);
  if (res.status === 404) {
    throw new Error(`no attestation for ${PACKAGE}@${version}; pin by hand with --sha <commit>`);
  }
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return attestedBuild(await res.json(), version, lockfileDigest(version, repoRoot));
}

// The `v<version>` tag, which upstream moves past the attested commit (source-snapshot.md).
function tagSha(repo: string, version: string): string | null {
  const tag = `refs/tags/v${version}`;
  const lines = run([GIT, "ls-remote", repo, tag, `${tag}^{}`])
    .split("\n")
    .filter(Boolean);
  // An annotated tag lists twice; the `^{}` line is the commit it points at.
  const line = lines.find((l) => l.endsWith("^{}")) ?? lines[0];
  return line?.split("\t")[0] ?? null;
}

export async function pinSnapshot(shaOverride?: string, runtime?: SnapshotRuntime): Promise<SnapshotPin> {
  const repoRoot = runtime?.repoRoot ?? REPO_ROOT;
  const fetchFn = runtime?.fetch ?? defaultFetch;
  const defaultRepo = runtime?.defaultRepo ?? DEFAULT_REPO;
  const resolveTag = runtime?.resolveTag ?? tagSha;
  const log = runtime?.log ?? ((line) => console.log(line));
  const warn = runtime?.warn ?? ((line) => console.warn(line));

  const version = installedVersion(repoRoot);
  let pinned: SnapshotPin;
  if (shaOverride !== undefined) {
    if (!isSha(shaOverride)) throw new Error(`--sha must be a full 40-character commit, got ${shaOverride}`);
    warn(`snapshot: pinning ${version} to ${shaOverride} by hand; no attestation was checked`);
    pinned = {
      version,
      sha: shaOverride,
      tagSha: resolveTag(defaultRepo, version),
      repo: defaultRepo,
      subjectDigest: null,
    };
  } else {
    const { sha, repo, subjectDigest } = await fetchAttestedBuild(version, repoRoot, fetchFn);
    pinned = { version, sha, tagSha: resolveTag(repo, version), repo, subjectDigest };
  }
  writeFileSync(join(repoRoot, "snapshot.json"), `${JSON.stringify(pinned, null, 2)}\n`);
  log(`snapshot: pinned ${PACKAGE}@${version} to ${pinned.sha} (tag v${version} = ${pinned.tagSha ?? "none"})`);
  return pinned;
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

function generate(dir: string): string[] {
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  for (const file of GEN_FILES) {
    const header = `// AUTO-GENERATED by scripts/${file.script} — do not edit.\n`;
    writeFileSync(join(dir, file.out), header + file.body(read));
  }
  return GEN_FILES.map((f) => f.out);
}

// ---------- ensure ----------

// A read-only tree can't be deleted until it's writable again.
function remove(dir: string): void {
  run([CHMOD, "-R", "u+w", dir]);
  rmSync(dir, { recursive: true, force: true });
}

export function ensureSnapshot(runtime?: SnapshotRuntime): { dir: string; manifest: SnapshotManifest } {
  const log = runtime?.log ?? ((line) => console.log(line));
  const pinned = readPin(runtime?.repoRoot);
  const root = cacheRoot(runtime?.cacheRoot);
  const dir = snapshotDir(pinned.sha, root);
  const existing = readManifest(dir);
  if (existing && isComplete(existing, pinned)) {
    log(`snapshot: ${pinned.version} (${pinned.sha.slice(0, 8)}) is ready at ${dir}`);
    return { dir, manifest: existing };
  }
  if (existsSync(dir)) {
    log(`snapshot: ${dir} is incomplete; fetching it again`);
    remove(dir);
  }

  // Fetch into a side folder and rename it into place at the end, so `<sha>/`
  // only ever exists complete. `{ recursive: true }` also makes the parents.
  mkdirSync(root, { recursive: true });
  const partial = `${dir}.partial`;
  if (existsSync(partial)) remove(partial);
  mkdirSync(partial);

  const started = performance.now();
  log(`snapshot: fetching ${pinned.repo} at ${pinned.sha} into ${partial}`);
  git(partial, "init", "--quiet");
  git(partial, "remote", "add", "origin", pinned.repo);
  git(partial, "fetch", "--quiet", "--depth", "1", "--no-tags", "origin", pinned.sha);
  git(partial, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD");
  const head = git(partial, "rev-parse", "HEAD");
  if (head !== pinned.sha) throw new Error(`fetched HEAD is ${head}, expected ${pinned.sha}`);

  const generated = generate(partial);
  // `satisfies` checks the object against the type without widening it.
  const manifest = { ...pinned, fetchedAt: new Date().toISOString(), generated } satisfies SnapshotManifest;
  writeFileSync(join(partial, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  run([CHMOD, "-R", "a-w", partial]);
  // The rename needs write access to `root`, not to the read-only tree itself.
  renameSync(partial, dir);
  log(`snapshot: ${pinned.version} ready at ${dir} (${Math.round(performance.now() - started)} ms)`);

  // Only after a successful fetch: drop every other snapshot (#32).
  for (const name of readdirSync(root)) {
    const sha = name.replace(/\.partial$/, "");
    if (isSha(sha) && name !== pinned.sha) {
      log(`snapshot: removing old snapshot ${name}`);
      remove(join(root, name));
    }
  }
  return { dir, manifest };
}

// ---------- checks ----------

export function checkPin(runtime?: SnapshotRuntime): void {
  const log = runtime?.log ?? ((line) => console.log(line));
  const [pinned, harness] = [readPin(runtime?.repoRoot).version, harnessPinVersion(runtime?.repoRoot)];
  if (pinned !== harness) {
    throw new Error(
      `snapshot.json pins ${pinned} but harness/package.json pins ${harness}; run \`bun run snapshot:pin\``,
    );
  }
  log(`snapshot: snapshot.json and harness/package.json both pin ${pinned}`);
}

export async function checkServer(runtime?: SnapshotRuntime): Promise<void> {
  const log = runtime?.log ?? ((line) => console.log(line));
  const { ok, server, pinned } = await checkServerVersion({
    serverVersion: runtime?.serverVersion,
    repoRoot: runtime?.repoRoot,
  });
  if (!ok) throw new Error(`the server on /healthz is ${server}, but snapshot.json pins ${pinned}; refusing`);
  log(`snapshot: the server and snapshot.json are both ${pinned}`);
}

// ---------- main ----------

// `import.meta.main` is true only when this file is run directly, not imported by tests.
if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({
      args: process.argv.slice(2), // argv[0] is bun, argv[1] this file
      options: { sha: { type: "string" } },
      allowPositionals: true,
    });

    switch (positionals[0] ?? "ensure") {
      case "ensure":
        ensureSnapshot();
        break;
      case "pin":
        await pinSnapshot(values.sha);
        break;
      case "check-pin":
        checkPin();
        break;
      case "check-server":
        await checkServer();
        break;
      default:
        throw new Error(`unknown command ${positionals[0]}; use ensure, pin, check-pin or check-server`);
    }
  } catch (error) {
    console.error(`snapshot: ${errorText(error)}`);
    process.exit(1);
  }
}

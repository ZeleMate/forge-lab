// End-to-end tests for the Source Snapshot lifecycle (`scripts/snapshot.ts`):
// provenance attestation verification, manual `--sha` pinning + git tag resolution,
// full snapshot fetch/generate/chmod/atomic-rename/pruning against a local bare git
// repo, and pin/server version checks. No network calls and no global mutations.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MANIFEST_NAME, openSnapshot, PACKAGE, readPin, type SnapshotPin } from "@forge-lab/lib/snapshot";
import type { FetchFn } from "@forge-lab/lib/trueforge";
import { checkPin, checkServer, ensureSnapshot, pinSnapshot } from "./snapshot";

const GIT = "/usr/bin/git";
const CHMOD = "/bin/chmod";

const VERSION = "1.2.3";
const SHA = "a".repeat(40);
const OTHER_SHA = "e".repeat(40);
const DIGEST_HEX = "b".repeat(128);
const DIGEST_SRI = `sha512-${Buffer.from(DIGEST_HEX, "hex").toString("base64")}`;
const REPO = "https://github.com/truefoundry/trueforge";
const SUBJECT = `pkg:npm/%40${PACKAGE.slice(1)}@${VERSION}`;

const tempDirs: string[] = [];

function makeTempDir(prefix = "forge-lab-snapshot-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeJson(path: string, value: unknown): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Runs git in tests with isolated identity and signing disabled so host git
// config (e.g. commit.gpgsign) never interferes.
function testGit(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(
    [
      GIT,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      "-C",
      cwd,
      ...args,
    ],
    {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: process.env.HOME ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString().trim();
}

// Read-only snapshot trees (`chmod -R a-w`) must be made writable again before deletion.
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    Bun.spawnSync([CHMOD, "-R", "u+w", dir], { stdout: "pipe", stderr: "pipe" });
    rmSync(dir, { recursive: true, force: true });
  }
});

// Builds a temp repoRoot with harness/package.json, installed package, and bun.lock.
function makeRepoRoot(
  options: { harnessVersion?: string; installedVersion?: string | null; lockEntry?: unknown[] | null } = {},
): string {
  const repoRoot = makeTempDir("forge-lab-repo-");
  const harnessVersion = options.harnessVersion ?? VERSION;
  writeJson(join(repoRoot, "harness/package.json"), {
    devDependencies: { [PACKAGE]: harnessVersion },
  });

  if (options.installedVersion !== null) {
    writeJson(join(repoRoot, "harness/node_modules", PACKAGE, "package.json"), {
      name: PACKAGE,
      version: options.installedVersion ?? harnessVersion,
    });
  }

  const lockEntry =
    options.lockEntry === undefined ? [`${PACKAGE}@${harnessVersion}`, "", {}, DIGEST_SRI] : options.lockEntry;
  const packages: Record<string, unknown[]> = lockEntry ? { [PACKAGE]: lockEntry } : {};
  // Trailing comma mirrors Bun's JSONC bun.lock format.
  writeText(join(repoRoot, "bun.lock"), `{\n  "packages": ${JSON.stringify(packages, null, 2)},\n}\n`);
  return repoRoot;
}

// Builds a registry attestation payload; each test overrides one field to check refusals.
function attestationResponse({
  subject = SUBJECT,
  digest = DIGEST_HEX,
  sha = SHA,
  repo = REPO,
  type = "https://slsa.dev/provenance/v1",
  includeSha512 = true,
  includeCommit = true,
}: {
  subject?: string;
  digest?: string;
  sha?: string;
  repo?: string;
  type?: string;
  includeSha512?: boolean;
  includeCommit?: boolean;
} = {}) {
  const statement = {
    subject: [{ name: subject, digest: includeSha512 ? { sha512: digest } : {} }],
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { repository: repo } },
        resolvedDependencies: includeCommit ? [{ digest: { gitCommit: sha } }] : [],
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(statement)).toString("base64");
  return { attestations: [{ predicateType: type, bundle: { dsseEnvelope: { payload } } }] };
}

function jsonFetch(body: unknown, status = 200): { fetch: FetchFn; urls: string[] } {
  const urls: string[] = [];
  const fetch: FetchFn = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, urls };
}

// Upstream source files that `generate()` reads and wraps into the 7 `*.gen.ts` files.
const SEED_FILES: Record<string, string> = {
  "packages/trueforge-core/src/core/sandbox/scripts/mcp_client.py": "# mcp client\nprint('ok')\n",
  "packages/trueforge-core/src/core/sandbox/scripts/skill_downloader.py": "# skill downloader\nprint('dl')\n",
  "packages/trueforge/src/sandbox/local/scripts/mcp_client_local.py": "# local mcp\nprint('local')\n",
  "packages/trueforge/catalog/model-catalog.yaml": "models:\n  - id: opus\n",
  "packages/trueforge/catalog/mcp-catalog.yaml": "servers:\n  - name: source\n",
  "packages/trueforge/catalog/skill-catalog.yaml": "skills:\n  - name: research\n",
  "packages/trueforge/catalog/sandbox-catalog.yaml": "sandboxes:\n  - name: local\n",
  "packages/trueforge/catalog/web-search-catalog.yaml": "providers:\n  - name: web\n",
  // Ensures `packages/trueforge/src/catalog/` exists in git checkouts, as upstream has.
  "packages/trueforge/src/catalog/index.ts": "export {};\n",
};

// Creates a real local bare git repo with one seeded commit (and optional second commit + tag).
function makeBareUpstreamRepo(options: { tagKind?: "annotated" | "lightweight" | "none"; tagVersion?: string } = {}) {
  const bareDir = makeTempDir("forge-lab-bare-");
  const workDir = makeTempDir("forge-lab-work-");
  testGit(bareDir, "init", "--bare", "--quiet");
  // GitHub enables SHA1-in-want for pinned commits even when tags move past them.
  testGit(bareDir, "config", "uploadpack.allowAnySHA1InWant", "true");

  testGit(workDir, "init", "--quiet");
  for (const [rel, content] of Object.entries(SEED_FILES)) {
    writeText(join(workDir, rel), content);
  }
  testGit(workDir, "add", ".");
  testGit(workDir, "commit", "--quiet", "-m", "initial trueforge source");
  const firstSha = testGit(workDir, "rev-parse", "HEAD");
  testGit(workDir, "remote", "add", "origin", bareDir);
  testGit(workDir, "push", "--quiet", "origin", "main");

  let taggedCommitSha: string | null = null;
  const tagName = `v${options.tagVersion ?? VERSION}`;
  if (options.tagKind === "annotated") {
    // Upstream moves the version tag onto a later release commit after the attested build commit.
    writeText(join(workDir, "RELEASE.txt"), "release bump\n");
    testGit(workDir, "add", "RELEASE.txt");
    testGit(workDir, "commit", "--quiet", "-m", "tag bump");
    taggedCommitSha = testGit(workDir, "rev-parse", "HEAD");
    testGit(workDir, "tag", "-a", tagName, "-m", `release ${tagName}`);
    testGit(workDir, "push", "--quiet", "origin", "main", tagName);
  } else if (options.tagKind === "lightweight") {
    taggedCommitSha = firstSha;
    testGit(workDir, "tag", tagName);
    testGit(workDir, "push", "--quiet", "origin", tagName);
  }

  return { bareDir, repoUrl: `file://${bareDir}`, firstSha, taggedCommitSha };
}

// ---------- pinSnapshot: attestation path ----------

describe("pinSnapshot (attestation)", () => {
  test("writes snapshot.json when the attested tarball matches bun.lock", async () => {
    const repoRoot = makeRepoRoot();
    const { fetch, urls } = jsonFetch(attestationResponse());
    const logs: string[] = [];
    const tagCalls: [string, string][] = [];

    const pinned = await pinSnapshot(undefined, {
      repoRoot,
      fetch,
      resolveTag: (repo, version) => {
        tagCalls.push([repo, version]);
        return OTHER_SHA;
      },
      log: (line) => logs.push(line),
    });

    const expected: SnapshotPin = {
      version: VERSION,
      sha: SHA,
      tagSha: OTHER_SHA,
      repo: REPO,
      subjectDigest: DIGEST_HEX,
    };
    expect(pinned).toEqual(expected);
    expect(readPin(repoRoot)).toEqual(expected);
    expect(urls).toEqual([
      `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(PACKAGE)}@${VERSION}`,
    ]);
    expect(tagCalls).toEqual([[REPO, VERSION]]);
    expect(logs.join("\n")).toContain(`pinned ${PACKAGE}@${VERSION} to ${SHA} (tag v${VERSION} = ${OTHER_SHA})`);
  });

  test("refuses HTTP 404 from the registry and writes no snapshot.json", async () => {
    const repoRoot = makeRepoRoot();
    const { fetch } = jsonFetch({ error: "not found" }, 404);
    await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow(
      `no attestation for ${PACKAGE}@${VERSION}; pin by hand with --sha <commit>`,
    );
    expect(existsSync(join(repoRoot, "snapshot.json"))).toBe(false);
  });

  test("refuses non-OK HTTP responses from the registry", async () => {
    const repoRoot = makeRepoRoot();
    const { fetch } = jsonFetch({ error: "unavailable" }, 503);
    await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow("-> HTTP 503");
    expect(existsSync(join(repoRoot, "snapshot.json"))).toBe(false);
  });

  test("refuses when bun.lock holds another tarball", async () => {
    const repoRoot = makeRepoRoot();
    const { fetch } = jsonFetch(attestationResponse({ digest: "c".repeat(128) }));
    await expect(
      pinSnapshot(undefined, {
        repoRoot,
        fetch,
        resolveTag: () => {
          throw new Error("resolveTag must not be called on refusal");
        },
      }),
    ).rejects.toThrow("refusing to pin");
    expect(existsSync(join(repoRoot, "snapshot.json"))).toBe(false);
  });

  // Every attestation refusal case previously in scripts/attestation.test.ts.
  test.each([
    ["another version's subject", { subject: SUBJECT.replace(VERSION, "1.2.4") }, "no sha512 subject"],
    ["a subject with no sha512 digest", { includeSha512: false }, "no sha512 subject"],
    ["a branch name instead of a commit", { sha: "main" }, "names no git commit"],
    ["missing resolvedDependencies commit", { includeCommit: false }, "names no git commit"],
    ["an option in place of a repository", { repo: "--upload-pack=x" }, "not a GitHub https URL"],
    ["another host", { repo: "https://github.com.example.org/a/b" }, "not a GitHub https URL"],
    ["no provenance attestation", { type: "https://example.org/other" }, "has no https://slsa.dev"],
  ])("refuses %s", async (_name, change, message) => {
    const repoRoot = makeRepoRoot();
    const { fetch } = jsonFetch(attestationResponse(change));
    await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow(message);
    expect(existsSync(join(repoRoot, "snapshot.json"))).toBe(false);
  });

  test("refuses an empty attestations array", async () => {
    const repoRoot = makeRepoRoot();
    const { fetch } = jsonFetch({ attestations: [] });
    await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow("has no https://slsa.dev");
  });

  test("refuses an answer that isn't the registry's shape", async () => {
    for (const body of [null, {}, { attestations: "none" }, { attestations: [{ predicateType: 1 }] }]) {
      const repoRoot = makeRepoRoot();
      const { fetch } = jsonFetch(body);
      await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow(
        "the registry's answer has an unexpected shape",
      );
    }
  });

  test.each([
    ["isn't JSON", "<html>", "isn't base64 JSON"],
    ["is null", "null", "the attestation has an unexpected shape"],
    ["has a subject that isn't a list", '{"subject":{"find":1}}', "the attestation has an unexpected shape"],
  ])("refuses a DSSE payload that %s", async (_name, text, message) => {
    const repoRoot = makeRepoRoot();
    const body = attestationResponse();
    for (const a of body.attestations) a.bundle.dsseEnvelope.payload = Buffer.from(text).toString("base64");
    const { fetch } = jsonFetch(body);
    await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow(message);
  });

  test("refuses when bun.lock has a missing or different TrueForge version", async () => {
    const missingRoot = makeRepoRoot({ lockEntry: null });
    await expect(
      pinSnapshot(undefined, { repoRoot: missingRoot, fetch: jsonFetch(attestationResponse()).fetch }),
    ).rejects.toThrow(`bun.lock has undefined, not ${PACKAGE}@${VERSION}`);

    const wrongVersionRoot = makeRepoRoot({ lockEntry: [`${PACKAGE}@9.9.9`, "", {}, DIGEST_SRI] });
    await expect(
      pinSnapshot(undefined, { repoRoot: wrongVersionRoot, fetch: jsonFetch(attestationResponse()).fetch }),
    ).rejects.toThrow(`bun.lock has ${PACKAGE}@9.9.9, not ${PACKAGE}@${VERSION}`);
  });

  test("refuses when bun.lock has no sha512 integrity", async () => {
    const repoRoot = makeRepoRoot({ lockEntry: [`${PACKAGE}@${VERSION}`, "", {}, "sha1-deadbeef"] });
    const { fetch } = jsonFetch(attestationResponse());
    await expect(pinSnapshot(undefined, { repoRoot, fetch })).rejects.toThrow(
      `bun.lock has no sha512 for ${PACKAGE}@${VERSION}`,
    );
  });

  test("refuses when TrueForge is not installed or mismatches harness/package.json", async () => {
    const notInstalled = makeRepoRoot({ installedVersion: null });
    await expect(pinSnapshot(undefined, { repoRoot: notInstalled, fetch: jsonFetch({}).fetch })).rejects.toThrow(
      `${PACKAGE} is not installed`,
    );

    const mismatched = makeRepoRoot({ harnessVersion: VERSION, installedVersion: "1.2.4" });
    await expect(pinSnapshot(undefined, { repoRoot: mismatched, fetch: jsonFetch({}).fetch })).rejects.toThrow(
      `installed ${PACKAGE} is 1.2.4 but harness/package.json pins ${VERSION}`,
    );
  });
});

// ---------- pinSnapshot: manual --sha override + real git tagSha ----------

describe("pinSnapshot (--sha override and tagSha)", () => {
  test.each(["main", "abc123", ""])("rejects invalid --sha %j", async (badSha) => {
    const repoRoot = makeRepoRoot();
    await expect(pinSnapshot(badSha, { repoRoot })).rejects.toThrow(
      `--sha must be a full 40-character commit, got ${badSha}`,
    );
    expect(existsSync(join(repoRoot, "snapshot.json"))).toBe(false);
  });

  test("pins by hand and peels an annotated v<version> tag against a real bare git repo", async () => {
    const repoRoot = makeRepoRoot();
    const { repoUrl, firstSha, taggedCommitSha } = makeBareUpstreamRepo({ tagKind: "annotated" });
    const logs: string[] = [];
    const warns: string[] = [];

    const pinned = await pinSnapshot(firstSha, {
      repoRoot,
      defaultRepo: repoUrl,
      log: (line) => logs.push(line),
      warn: (line) => warns.push(line),
    });

    expect(taggedCommitSha).not.toBeNull();
    expect(taggedCommitSha).not.toBe(firstSha);
    expect(pinned).toEqual({
      version: VERSION,
      sha: firstSha,
      tagSha: taggedCommitSha,
      repo: repoUrl,
      subjectDigest: null,
    });
    expect(readPin(repoRoot)).toEqual(pinned);
    expect(warns.join("\n")).toContain("no attestation was checked");
    expect(logs.join("\n")).toContain(`tag v${VERSION} = ${taggedCommitSha}`);
  });

  test("resolves a lightweight tag and handles missing tags against a real bare git repo", async () => {
    const lightRoot = makeRepoRoot();
    const light = makeBareUpstreamRepo({ tagKind: "lightweight" });
    const lightPin = await pinSnapshot(light.firstSha, {
      repoRoot: lightRoot,
      defaultRepo: light.repoUrl,
      log: () => {},
      warn: () => {},
    });
    expect(lightPin.tagSha).toBe(light.firstSha);

    const untaggedRoot = makeRepoRoot();
    const untagged = makeBareUpstreamRepo({ tagKind: "none" });
    const untaggedPin = await pinSnapshot(untagged.firstSha, {
      repoRoot: untaggedRoot,
      defaultRepo: untagged.repoUrl,
      log: () => {},
      warn: () => {},
    });
    expect(untaggedPin.tagSha).toBeNull();
  });
});

// ---------- ensureSnapshot ----------

describe("ensureSnapshot", () => {
  function setupPinnedRepo(repoUrl: string, sha: string, version = VERSION) {
    const repoRoot = makeTempDir("forge-lab-ensure-repo-");
    const root = makeTempDir("forge-lab-ensure-cache-");
    const pin: SnapshotPin = {
      version,
      sha,
      tagSha: null,
      repo: repoUrl,
      subjectDigest: null,
    };
    writeJson(join(repoRoot, "snapshot.json"), pin);
    return { repoRoot, cacheRoot: root, pin };
  }

  test("fetches, generates all 7 *.gen.ts files, writes manifest, chmods read-only, and is idempotent", () => {
    const { repoUrl, firstSha } = makeBareUpstreamRepo();
    const { repoRoot, cacheRoot: root, pin } = setupPinnedRepo(repoUrl, firstSha);
    const logs: string[] = [];

    const first = ensureSnapshot({ repoRoot, cacheRoot: root, log: (line) => logs.push(line) });
    expect(first.dir).toBe(join(root, firstSha));
    expect(existsSync(`${first.dir}.partial`)).toBe(false);

    // Every one of the 7 generated files must carry its exact upstream header and JSON-encoded body.
    const expectedFiles: Record<string, string> = {
      "packages/trueforge-core/src/core/sandbox/sandboxScripts.gen.ts":
        "// AUTO-GENERATED by scripts/generate-sandbox-scripts.mjs — do not edit.\n" +
        `export const sandboxScripts = {\n` +
        `  mcpClient: ${JSON.stringify(SEED_FILES["packages/trueforge-core/src/core/sandbox/scripts/mcp_client.py"])},\n` +
        `  skillDownloader: ${JSON.stringify(SEED_FILES["packages/trueforge-core/src/core/sandbox/scripts/skill_downloader.py"])},\n` +
        `} as const;\n`,
      "packages/trueforge/src/sandbox/local/sandboxScripts.gen.ts":
        "// AUTO-GENERATED by scripts/generate-local-sandbox-scripts.mjs — do not edit.\n" +
        `export const sandboxScripts = {\n` +
        `  mcpClientLocal: ${JSON.stringify(SEED_FILES["packages/trueforge/src/sandbox/local/scripts/mcp_client_local.py"])},\n` +
        `} as const;\n`,
      "packages/trueforge/src/catalog/modelCatalog.gen.ts":
        "// AUTO-GENERATED by scripts/generate-catalog.mjs — do not edit.\n" +
        `export const shippedModelCatalogYaml = ${JSON.stringify(SEED_FILES["packages/trueforge/catalog/model-catalog.yaml"])} as const;\n`,
      "packages/trueforge/src/catalog/mcpCatalog.gen.ts":
        "// AUTO-GENERATED by scripts/generate-catalog.mjs — do not edit.\n" +
        `export const shippedMcpCatalogYaml = ${JSON.stringify(SEED_FILES["packages/trueforge/catalog/mcp-catalog.yaml"])} as const;\n`,
      "packages/trueforge/src/catalog/skillCatalog.gen.ts":
        "// AUTO-GENERATED by scripts/generate-catalog.mjs — do not edit.\n" +
        `export const shippedSkillCatalogYaml = ${JSON.stringify(SEED_FILES["packages/trueforge/catalog/skill-catalog.yaml"])} as const;\n`,
      "packages/trueforge/src/catalog/sandboxCatalog.gen.ts":
        "// AUTO-GENERATED by scripts/generate-catalog.mjs — do not edit.\n" +
        `export const shippedSandboxCatalogYaml = ${JSON.stringify(SEED_FILES["packages/trueforge/catalog/sandbox-catalog.yaml"])} as const;\n`,
      "packages/trueforge/src/catalog/webSearchCatalog.gen.ts":
        "// AUTO-GENERATED by scripts/generate-catalog.mjs — do not edit.\n" +
        `export const shippedWebSearchCatalogYaml = ${JSON.stringify(SEED_FILES["packages/trueforge/catalog/web-search-catalog.yaml"])} as const;\n`,
    };

    expect(first.manifest.generated).toEqual(Object.keys(expectedFiles));
    expect(first.manifest).toMatchObject(pin);
    expect(Number.isNaN(Date.parse(first.manifest.fetchedAt))).toBe(false);

    for (const [rel, expectedText] of Object.entries(expectedFiles)) {
      const fullPath = join(first.dir, rel);
      expect(readFileSync(fullPath, "utf8")).toBe(expectedText);
      // No write bits (owner/group/other) after `chmod -R a-w`.
      expect(statSync(fullPath).mode & 0o222).toBe(0);
    }

    // Snapshot root directory and manifest are read-only too.
    expect(statSync(first.dir).mode & 0o222).toBe(0);
    expect(statSync(join(first.dir, MANIFEST_NAME)).mode & 0o222).toBe(0);

    // `openSnapshot` from `@forge-lab/lib/snapshot` accepts the produced tree.
    expect(openSnapshot({ repoRoot, cacheRoot: root })).toEqual(first);

    // Second call is idempotent: reuses existing snapshot without re-fetching.
    logs.length = 0;
    const second = ensureSnapshot({ repoRoot, cacheRoot: root, log: (line) => logs.push(line) });
    expect(second).toEqual(first);
    expect(logs.join("\n")).toContain("is ready at");
  });

  test("recovers from a leftover read-only .partial directory and an incomplete <sha> directory", () => {
    const { repoUrl, firstSha } = makeBareUpstreamRepo();
    const { repoRoot, cacheRoot: root } = setupPinnedRepo(repoUrl, firstSha);

    const targetDir = join(root, firstSha);
    const partialDir = `${targetDir}.partial`;
    writeText(join(targetDir, "stale.txt"), "incomplete");
    writeText(join(partialDir, "leftover.txt"), "partial");
    Bun.spawnSync([CHMOD, "-R", "a-w", targetDir, partialDir]);

    const logs: string[] = [];
    const result = ensureSnapshot({ repoRoot, cacheRoot: root, log: (line) => logs.push(line) });

    expect(logs.join("\n")).toContain("is incomplete; fetching it again");
    expect(existsSync(partialDir)).toBe(false);
    expect(existsSync(join(result.dir, "stale.txt"))).toBe(false);
    expect(openSnapshot({ repoRoot, cacheRoot: root })).toEqual(result);
  });

  test("prunes old snapshots only after a successful fetch and leaves non-SHA entries alone", () => {
    const { repoUrl, firstSha } = makeBareUpstreamRepo();
    const { repoRoot, cacheRoot: root } = setupPinnedRepo(repoUrl, firstSha);

    const oldSnapshot = join(root, OTHER_SHA);
    const oldPartial = join(root, `${"d".repeat(40)}.partial`);
    const keepFile = join(root, "keep.txt");
    writeText(join(oldSnapshot, "old.txt"), "old");
    writeText(join(oldPartial, "old-partial.txt"), "old partial");
    writeText(keepFile, "unrelated");
    Bun.spawnSync([CHMOD, "-R", "a-w", oldSnapshot, oldPartial]);

    const logs: string[] = [];
    ensureSnapshot({ repoRoot, cacheRoot: root, log: (line) => logs.push(line) });

    expect(existsSync(oldSnapshot)).toBe(false);
    expect(existsSync(oldPartial)).toBe(false);
    expect(existsSync(keepFile)).toBe(true);
    expect(logs.join("\n")).toContain(`removing old snapshot ${OTHER_SHA}`);
  });

  test("keeps old snapshots intact when fetching the new pin fails", () => {
    const { repoUrl } = makeBareUpstreamRepo();
    const missingSha = "f".repeat(40);
    const { repoRoot, cacheRoot: root } = setupPinnedRepo(repoUrl, missingSha);

    const oldSnapshot = join(root, OTHER_SHA);
    writeText(join(oldSnapshot, "old.txt"), "must survive");

    expect(() => ensureSnapshot({ repoRoot, cacheRoot: root, log: () => {} })).toThrow("exited");
    expect(existsSync(oldSnapshot)).toBe(true);
  });
});

// ---------- checkPin and checkServer ----------

describe("checkPin", () => {
  test("passes when snapshot.json and harness/package.json pin the same version", () => {
    const repoRoot = makeRepoRoot({ harnessVersion: VERSION });
    writeJson(join(repoRoot, "snapshot.json"), {
      version: VERSION,
      sha: SHA,
      tagSha: null,
      repo: REPO,
      subjectDigest: null,
    });
    const logs: string[] = [];
    checkPin({ repoRoot, log: (line) => logs.push(line) });
    expect(logs.join("\n")).toContain(`both pin ${VERSION}`);
  });

  test("throws when snapshot.json and harness/package.json disagree", () => {
    const repoRoot = makeRepoRoot({ harnessVersion: "1.2.4" });
    writeJson(join(repoRoot, "snapshot.json"), {
      version: VERSION,
      sha: SHA,
      tagSha: null,
      repo: REPO,
      subjectDigest: null,
    });
    expect(() => checkPin({ repoRoot, log: () => {} })).toThrow(
      `snapshot.json pins ${VERSION} but harness/package.json pins 1.2.4`,
    );
  });
});

describe("checkServer", () => {
  test("passes when the server version matches snapshot.json", async () => {
    const repoRoot = makeTempDir("forge-lab-server-");
    writeJson(join(repoRoot, "snapshot.json"), {
      version: VERSION,
      sha: SHA,
      tagSha: null,
      repo: REPO,
      subjectDigest: null,
    });
    const logs: string[] = [];
    await checkServer({ repoRoot, serverVersion: async () => VERSION, log: (line) => logs.push(line) });
    expect(logs.join("\n")).toContain(`are both ${VERSION}`);
  });

  test("throws when the server version differs from snapshot.json", async () => {
    const repoRoot = makeTempDir("forge-lab-server-");
    writeJson(join(repoRoot, "snapshot.json"), {
      version: VERSION,
      sha: SHA,
      tagSha: null,
      repo: REPO,
      subjectDigest: null,
    });
    await expect(checkServer({ repoRoot, serverVersion: async () => "9.9.9", log: () => {} })).rejects.toThrow(
      `the server on /healthz is 9.9.9, but snapshot.json pins ${VERSION}; refusing`,
    );
  });
});

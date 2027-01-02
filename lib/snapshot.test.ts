// Unit tests for `@forge-lab/lib/snapshot`: pin/manifest parsing, path overrides,
// completion checks, and server-version comparison without mutating globals.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  cacheRoot,
  checkServerVersion,
  harnessPinVersion,
  isComplete,
  isSha,
  MANIFEST_NAME,
  openSnapshot,
  PACKAGE,
  readManifest,
  readPin,
  type SnapshotManifest,
  type SnapshotPin,
  snapshotDir,
} from "./snapshot";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const VALID_PIN: SnapshotPin = {
  version: "1.2.3",
  sha: SHA,
  tagSha: OTHER_SHA,
  repo: "https://github.com/truefoundry/trueforge",
  subjectDigest: "c".repeat(128),
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-lab-lib-snapshot-"));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isSha", () => {
  test("accepts 40 lowercase hex characters", () => {
    expect(isSha("0123456789abcdef0123456789abcdef01234567")).toBe(true);
  });

  test.each(["", "main", "a".repeat(39), "a".repeat(41), "A".repeat(40), `${"a".repeat(39)}g`])(
    "rejects %j",
    (value) => {
      expect(isSha(value)).toBe(false);
    },
  );
});

describe("cacheRoot and snapshotDir", () => {
  test("returns an absolute path by default and honors an absolute override", () => {
    expect(isAbsolute(cacheRoot())).toBe(true);
    const root = makeTempDir();
    expect(cacheRoot(root)).toBe(root);
    expect(snapshotDir(SHA, root)).toBe(join(root, SHA));
  });

  test.each(["relative/path", ".", ""])("rejects non-absolute override %j", (bad) => {
    expect(() => cacheRoot(bad)).toThrow("SOURCE_SNAPSHOT_DIR must be an absolute path");
    expect(() => snapshotDir(SHA, bad)).toThrow("SOURCE_SNAPSHOT_DIR must be an absolute path");
  });
});

describe("readPin", () => {
  test("reads a valid pin with either populated or null optional fields", () => {
    const repoRoot = makeTempDir();
    writeJson(join(repoRoot, "snapshot.json"), VALID_PIN);
    expect(readPin(repoRoot)).toEqual(VALID_PIN);

    const manualPin: SnapshotPin = { ...VALID_PIN, tagSha: null, subjectDigest: null };
    writeJson(join(repoRoot, "snapshot.json"), manualPin);
    expect(readPin(repoRoot)).toEqual(manualPin);
  });

  test("throws when snapshot.json is missing", () => {
    const repoRoot = makeTempDir();
    expect(() => readPin(repoRoot)).toThrow("is missing; run `bun run snapshot:pin`");
  });

  test.each([
    ["null", null],
    ["a non-object", "not-an-object"],
    ["a non-SHA commit", { ...VALID_PIN, sha: "main" }],
    ["a missing version", { ...VALID_PIN, version: undefined }],
    ["a numeric tagSha", { ...VALID_PIN, tagSha: 123 }],
    ["a missing repo", { ...VALID_PIN, repo: 42 }],
    ["a boolean subjectDigest", { ...VALID_PIN, subjectDigest: false }],
  ])("rejects %s", (_label, body) => {
    const repoRoot = makeTempDir();
    writeJson(join(repoRoot, "snapshot.json"), body);
    expect(() => readPin(repoRoot)).toThrow("is not a valid pin");
  });
});

describe("harnessPinVersion", () => {
  test("reads the pinned TrueForge version from harness/package.json", () => {
    const repoRoot = makeTempDir();
    mkdirSync(join(repoRoot, "harness"), { recursive: true });
    writeJson(join(repoRoot, "harness/package.json"), { devDependencies: { [PACKAGE]: "1.2.3" } });
    expect(harnessPinVersion(repoRoot)).toBe("1.2.3");
  });

  test("throws when harness/package.json does not pin TrueForge", () => {
    const repoRoot = makeTempDir();
    mkdirSync(join(repoRoot, "harness"), { recursive: true });
    writeJson(join(repoRoot, "harness/package.json"), { devDependencies: {} });
    expect(() => harnessPinVersion(repoRoot)).toThrow(`harness/package.json does not pin ${PACKAGE}`);
  });
});

describe("isComplete and readManifest", () => {
  const manifest: SnapshotManifest = { ...VALID_PIN, fetchedAt: "2027-01-01T00:00:00.000Z", generated: [] };

  test("matches only when both sha and version agree", () => {
    expect(isComplete(manifest, VALID_PIN)).toBe(true);
    expect(isComplete(undefined, VALID_PIN)).toBe(false);
    expect(isComplete({ ...manifest, sha: OTHER_SHA }, VALID_PIN)).toBe(false);
    expect(isComplete({ ...manifest, version: "9.9.9" }, VALID_PIN)).toBe(false);
  });

  test("readManifest returns undefined when missing and parses when present", () => {
    const dir = makeTempDir();
    expect(readManifest(dir)).toBeUndefined();
    writeJson(join(dir, MANIFEST_NAME), manifest);
    expect(readManifest(dir)).toEqual(manifest);
  });
});

describe("openSnapshot", () => {
  const manifest: SnapshotManifest = {
    ...VALID_PIN,
    fetchedAt: "2027-01-01T00:00:00.000Z",
    generated: ["packages/trueforge/src/catalog/modelCatalog.gen.ts"],
  };

  function setup(manifestOverride?: SnapshotManifest | null) {
    const repoRoot = makeTempDir();
    const root = makeTempDir();
    writeJson(join(repoRoot, "snapshot.json"), VALID_PIN);
    const dir = join(root, VALID_PIN.sha);
    mkdirSync(dir, { recursive: true });
    if (manifestOverride !== null) {
      writeJson(join(dir, MANIFEST_NAME), manifestOverride ?? manifest);
    }
    return { repoRoot, root, dir };
  }

  test("returns dir and manifest for a complete snapshot", () => {
    const { repoRoot, root, dir } = setup();
    expect(openSnapshot({ repoRoot, cacheRoot: root })).toEqual({ dir, manifest });
  });

  test("throws when the manifest is missing", () => {
    const { repoRoot, root } = setup(null);
    expect(() => openSnapshot({ repoRoot, cacheRoot: root })).toThrow(
      `no complete Source Snapshot for ${VALID_PIN.version}`,
    );
  });

  test("throws when manifest sha does not match the pin", () => {
    const { repoRoot, root } = setup({ ...manifest, sha: OTHER_SHA });
    expect(() => openSnapshot({ repoRoot, cacheRoot: root })).toThrow("no complete Source Snapshot");
  });

  test("throws when manifest version does not match the pin", () => {
    const { repoRoot, root } = setup({ ...manifest, version: "1.2.4" });
    expect(() => openSnapshot({ repoRoot, cacheRoot: root })).toThrow("no complete Source Snapshot");
  });
});

describe("checkServerVersion", () => {
  test("reports ok when the injected server version matches snapshot.json", async () => {
    const repoRoot = makeTempDir();
    writeJson(join(repoRoot, "snapshot.json"), VALID_PIN);
    const res = await checkServerVersion({ repoRoot, serverVersion: async () => "1.2.3" });
    expect(res).toEqual({ ok: true, server: "1.2.3", pinned: "1.2.3" });
  });

  test("reports mismatch when the server version differs or is unreachable", async () => {
    const repoRoot = makeTempDir();
    writeJson(join(repoRoot, "snapshot.json"), VALID_PIN);
    expect(await checkServerVersion({ repoRoot, serverVersion: async () => "1.2.4" })).toEqual({
      ok: false,
      server: "1.2.4",
      pinned: "1.2.3",
    });
    expect(await checkServerVersion({ repoRoot, serverVersion: async () => "unreachable" })).toEqual({
      ok: false,
      server: "unreachable",
      pinned: "1.2.3",
    });
  });
});

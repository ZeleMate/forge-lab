// Lowest versions bun.lock may resolve for packages a root override lifts past
// what their parents ask for. Called from check-pins.ts, so it runs in CI's
// `local / deps` job and in the git hooks. Reads bun.lock only: no network.
//
// It fails when:
// - any copy of a package resolves below its floor (the override was lost, or
//   lowered), or the package is gone from bun.lock (drop the override and its
//   floor);
// - a parent now asks for a range other than the one the override was written
//   against (a TrueForge bump moved it: re-check whether the override is still
//   needed, or now forces a version the parent no longer accepts).

export type Floor = {
  // The lowest version bun.lock may resolve.
  min: string;
  // Why the floor exists, shown when it fails.
  why: string;
  // The range every parent asked for when the override was written. Omit when
  // the parents' range doesn't decide whether the override is still needed.
  parentRange?: string;
};

export const LOCK_FLOORS: Record<string, Floor> = {
  "@daytona/sdk": {
    min: "0.240.0",
    why: "older versions .pipe() the web stream tar 8's tar.create returns (docs/dependencies.md)",
    parentRange: "^0.218.0",
  },
  tar: {
    min: "8.1.12",
    why: "tar 7 carries 23 advisories: #176 removed their 22 accepts from osv-scanner.toml, and the 7.5.24 override had fixed the 23rd. 8.1.5 carries GHSA-4fq2-59rh-c7cw and GHSA-2h56-6pjq-xv8m",
  },
};

// A registry entry in bun.lock is `[name@version, url, metadata, integrity]`;
// a workspace is `[name@workspace:path]`.
const fields = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"] as const;
// Partial makes each dependency table optional, and typeof fields[number] selects the allowed table names.
type Tables = Partial<Record<(typeof fields)[number], Record<string, string>>>;
type Entry = [string, string?, Tables?, string?];

function splitId(id: string): { name: string; version: string } {
  // The `@` before the version, not the one that starts a scope.
  const at = id.lastIndexOf("@");
  return { name: id.slice(0, at), version: id.slice(at + 1) };
}

export function checkLockFloors(lockText: string, floors: Record<string, Floor> = LOCK_FLOORS): string[] {
  // bun.lock is JSON with trailing commas, which `JSON.parse` rejects; Bun.JSONC accepts it.
  const lock = Bun.JSONC.parse(lockText) as { packages?: Record<string, Entry>; workspaces?: Record<string, Tables> };
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [id, , meta] of Object.values(lock.packages ?? {})) {
    const { name, version } = splitId(id);
    const floor = floors[name];
    if (floor && !version.startsWith("workspace:")) {
      seen.add(name);
      // `Bun.semver.order` returns -1 when the first version is lower.
      if (Bun.semver.order(version, floor.min) < 0) {
        problems.push(`bun.lock: ${name} resolves to ${version}, below ${floor.min}: ${floor.why}`);
      }
    }
    checkParent(id, meta);
  }
  for (const [path, meta] of Object.entries(lock.workspaces ?? {})) checkParent(path || "root", meta);

  function checkParent(id: string, meta?: Tables) {
    for (const field of fields) {
      for (const [dep, range] of Object.entries(meta?.[field] ?? {})) {
        const asked = floors[dep]?.parentRange;
        if (asked !== undefined && range !== asked) {
          problems.push(
            `bun.lock: ${id} now asks for ${dep} ${range}, not ${asked}: re-check the root override of ${dep}, then update its floor in scripts/lock-floors.ts`,
          );
        }
      }
    }
  }
  for (const name of Object.keys(floors)) {
    if (!seen.has(name)) {
      problems.push(`bun.lock: ${name} is gone: drop its root override and its floor in scripts/lock-floors.ts`);
    }
  }
  return problems;
}

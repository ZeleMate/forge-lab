// Tests for lock-floors.ts, on small bun.lock files shaped like the real one.
//
//   bun test scripts/lock-floors.test.ts

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "@forge-lab/lib/snapshot";
import { checkLockFloors } from "./lock-floors";

// The entries the floors read, as bun.lock has them. The trailing commas are
// bun.lock's own (JSONC).
function lock({ daytona = "0.240.0", tar = "8.1.12", asks = "^0.218.0" } = {}): string {
  return `{
  "lockfileVersion": 2,
  "packages": {
    "@forge-lab/lib": ["@forge-lab/lib@workspace:lib"],
    "@daytona/sdk": ["@daytona/sdk@${daytona}", "", { "dependencies": { "tar": "^7.5.23 || ^8.0.0" } }, "sha512-x"],
    "@truefoundry/trueforge": ["@truefoundry/trueforge@0.184.2", "", { "dependencies": { "@daytona/sdk": "${asks}" } }, "sha512-y"],
    "tar": ["tar@${tar}", "", {}, "sha512-z"],
  },
}`;
}

describe("checkLockFloors", () => {
  test("passes at the floors", () => {
    expect(checkLockFloors(lock())).toEqual([]);
  });

  test("passes above the floors", () => {
    expect(checkLockFloors(lock({ daytona: "0.241.0", tar: "8.2.0" }))).toEqual([]);
  });

  test("fails when the override is lost and @daytona/sdk falls back to 0.218.0", () => {
    const problems = checkLockFloors(lock({ daytona: "0.218.0" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@daytona/sdk resolves to 0.218.0, below 0.240.0");
  });

  test("fails when tar falls back to 7.x", () => {
    const problems = checkLockFloors(lock({ tar: "7.5.24" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("tar resolves to 7.5.24, below 8.1.12");
  });

  test("fails on a lower copy nested under another package", () => {
    const nested = lock().replace(
      '"tar": ["tar@8.1.12", "", {}, "sha512-z"],',
      '"tar": ["tar@8.1.12", "", {}, "sha512-z"],\n    "promptfoo/tar": ["tar@6.2.1", "", {}, "sha512-w"],',
    );
    expect(checkLockFloors(nested)).toEqual([expect.stringContaining("tar resolves to 6.2.1")]);
  });

  test("fails when a TrueForge bump moves the range the override was written against", () => {
    const problems = checkLockFloors(lock({ asks: "^2.12.0" }));
    expect(problems).toEqual([expect.stringContaining("now asks for @daytona/sdk ^2.12.0, not ^0.218.0")]);
  });

  test("fails when a floored package leaves bun.lock", () => {
    const gone = lock().replace(/\n {4}"tar": \["tar@[^\n]*/, "");
    expect(checkLockFloors(gone)).toEqual([expect.stringContaining("tar is gone")]);
  });

  test("the repo's bun.lock meets its floors", () => {
    expect(checkLockFloors(readFileSync(join(REPO_ROOT, "bun.lock"), "utf8"))).toEqual([]);
  });
});

test.each(["optionalDependencies", "peerDependencies"])("checks %s even alongside a matching dependency", (field) => {
  const parent = { dependencies: { "@daytona/sdk": "^0.218.0" }, [field]: { "@daytona/sdk": "^1.0.0" } };
  const data = Bun.JSONC.parse(lock()) as { packages: Record<string, unknown[]> };
  data.packages.parent = ["parent@1.0.0", "", parent, "sha512-x"];
  expect(checkLockFloors(JSON.stringify(data))).toEqual([
    expect.stringContaining("parent@1.0.0 now asks for @daytona/sdk ^1.0.0"),
  ]);
});

test("checks workspace parent ranges", () => {
  const data = {
    ...(Bun.JSONC.parse(lock()) as object),
    workspaces: { app: { peerDependencies: { "@daytona/sdk": "^1.0.0" } } },
  };
  expect(checkLockFloors(JSON.stringify(data))).toEqual([
    expect.stringContaining("app now asks for @daytona/sdk ^1.0.0"),
  ]);
});

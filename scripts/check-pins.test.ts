import { describe, expect, test } from "bun:test";
import { checkBunfig, checkManifest } from "./check-pins";

describe("checkManifest", () => {
  test("passes exact versions, a prerelease and a link to our own workspace", () => {
    const manifest = { dependencies: { zod: "4.6.7", x: "1.0.0-rc.1", "@forge-lab/lib": "workspace:*" } };
    expect(checkManifest("package.json", manifest)).toEqual([]);
  });

  test.each([["^1.2.3"], ["~1.2.3"], ["*"], ["latest"], ["1.x"], [">=1.0.0"], ["github:a/b"], ["https://x.dev/a.tgz"]])(
    "refuses %p",
    (version) => {
      expect(checkManifest("package.json", { dependencies: { a: version } })).toHaveLength(1);
    },
  );

  // Every table Bun installs from or overrides with, so a range can't hide in one.
  test.each([
    ["dependencies"],
    ["devDependencies"],
    ["optionalDependencies"],
    ["peerDependencies"],
    ["overrides"],
    ["resolutions"],
  ])("looks in %s", (field) => {
    expect(checkManifest("package.json", { [field]: { a: "^1.0.0" } })).toEqual([
      `package.json: ${field}.a is "^1.0.0"; pin an exact version like 1.2.3`,
    ]);
  });

  test("refuses trusted install scripts and someone else's workspace link", () => {
    expect(checkManifest("p", { trustedDependencies: [] })).toHaveLength(1);
    expect(checkManifest("p", { dependencies: { other: "workspace:*" } })).toHaveLength(1);
  });
});

describe("checkBunfig", () => {
  const good = "env = false\n[install]\nignoreScripts = true\nexact = true\nminimumReleaseAge = 604800\n";

  test("passes the rules as they are", () => {
    expect(checkBunfig(good)).toEqual([]);
  });

  test.each([
    ["env = false", "env = true", "env = false"],
    ["ignoreScripts = true", "ignoreScripts = false", "ignoreScripts"],
    ["exact = true", "", "exact = true"],
    ["604800", "86400", "minimumReleaseAge"],
  ])("refuses %p turned into %p", (from, to, named) => {
    const problems = checkBunfig(good.replace(from, to));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(named);
  });

  test("an empty file breaks every rule", () => {
    expect(checkBunfig("")).toHaveLength(4);
  });
});

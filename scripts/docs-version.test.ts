// The docs name the TrueForge version and its commit in three places. A bump once left
// them on 0.180.0 for weeks, so this compares them with the pin. `check-pin`
// (snapshot.ts) already keeps the pin itself equal to the installed version.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT, readPin } from "@forge-lab/lib/snapshot";

const pin = readPin();
const commit = pin.sha.slice(0, 8);

// Each line is matched by the words around the version, so rewording it fails here too, not silently.
const NAMED: [file: string, line: RegExp, expected: string[]][] = [
  ["README.md", /\*\*Harness:\*\* TrueForge (\S+),/, [pin.version]],
  ["README.md", /Source Snapshot pin \((\S+) → attested commit `(\w+)`\)/, [pin.version, commit]],
  ["harness/README.md", /^- `@truefoundry\/trueforge` \*\*(\S+)\*\*.*? source commit `(\w+)`/m, [pin.version, commit]],
];

// `test.each` runs the test once per row.
test.each(NAMED)("%s names the pinned TrueForge: %s", async (file, line, expected) => {
  const text = await Bun.file(join(REPO_ROOT, file)).text();
  // `slice(1)` drops the whole match and keeps the captured groups.
  expect(text.match(line)?.slice(1) ?? `no line in ${file} matches ${line}`).toEqual(expected);
});

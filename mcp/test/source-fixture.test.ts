// The source tools on the tiny fixture tree: refusals, the `any` flag, and
// what a symlink out of the root can and can't reach.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { SourceSnapshot } from "../src/source/snapshot";
import { call, connect, FIXTURE_SHA, fixtureCopy, fixtureSnapshot, testDeps } from "./helpers";

const SHA7 = FIXTURE_SHA.slice(0, 7);
let client: Client;
let snapshot: SourceSnapshot;
let outside: string;
let root: string;
beforeAll(async () => {
  const copy = fixtureCopy();
  outside = copy.outside;
  root = copy.root;
  snapshot = fixtureSnapshot(copy.root);
  ({ client } = await connect(testDeps(snapshot), "source"));
});

describe("refusals", () => {
  test("read_file refuses `..` out of the root", async () => {
    const r = await call(client, "read_file", { path: "packages/../../outside.ts" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: the path climbs out of the snapshot");
  });

  test("read_file refuses a sibling folder whose name starts with the root's", async () => {
    const sibling = `${root}-evil`;
    mkdirSync(sibling);
    writeFileSync(join(sibling, "x.ts"), "export const x = 1;\n");
    const r = await call(client, "read_file", { path: `../${basename(sibling)}/x.ts` });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: the path climbs out of the snapshot");
  });

  test("read_file refuses an absolute path", async () => {
    for (const path of [outside, "/etc/passwd"]) {
      const r = await call(client, "read_file", { path });
      expect(r.isError, path).toBe(true);
      expect(r.text, path).toStartWith("refused: absolute paths aren't allowed");
    }
  });

  test("read_file refuses a NUL byte in the path", async () => {
    const r = await call(client, "read_file", { path: "packages/trueforge/src/server.ts\0" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: the path contains a NUL byte");
  });

  test("read_file refuses a path that doesn't exist", async () => {
    const r = await call(client, "read_file", { path: "packages/nope.ts" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: packages/nope.ts doesn't exist in the snapshot");
  });

  test("read_file refuses a symlink that leads out of the root", async () => {
    const r = await call(client, "read_file", { path: "packages/trueforge/src/escape.ts" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: the path is a symlink that leads out of the snapshot");
  });

  test("read_file refuses a directory", async () => {
    const r = await call(client, "read_file", { path: "packages/trueforge/src" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: packages/trueforge/src is a directory");
  });

  test("read_file refuses out-of-range line bounds", async () => {
    const pastEnd = await call(client, "read_file", { path: "packages/trueforge/src/server.ts", start_line: 999 });
    expect(pastEnd.isError).toBe(true);
    expect(pastEnd.text).toStartWith("refused: packages/trueforge/src/server.ts has only");
    const reversed = await call(client, "read_file", {
      path: "packages/trueforge/src/server.ts",
      start_line: 4,
      end_line: 2,
    });
    expect(reversed.isError).toBe(true);
    expect(reversed.text).toStartWith("refused: end_line is before start_line");
  });

  test("search_text refuses an absolute, climbing or NUL-byte glob", async () => {
    for (const glob of ["/etc/*", "../*", "!../*", "packages/../../x", "packages/\0*.ts", "!\0*"]) {
      const r = await call(client, "search_text", { pattern: "secret", globs: [glob] });
      expect(r.isError, glob).toBe(true);
    }
    const nul = await call(client, "search_text", { pattern: "secret", globs: ["packages/\0*.ts"] });
    expect(nul.text).toStartWith("refused: the glob contains a NUL byte");
  });

  test("search_text doesn't follow the symlink out of the root", async () => {
    const r = await call(client, "search_text", { pattern: "outside the snapshot" });
    expect(r.isError).toBe(false);
    expect(r.data.matches).toEqual([]);
  });

  // Without `--`, ripgrep reads these as options: `-f` opens the file it names, and
  // the error about a bad pattern in it repeats its text.
  test("search_text takes a pattern that looks like an option literally", async () => {
    const copy = fixtureCopy();
    writeFileSync(join(copy.root, "flags.md"), "run rg --files here\nor -f/etc/hosts there\n");
    const { client: c } = await connect(testDeps(fixtureSnapshot(copy.root)), "source");
    for (const [pattern, line] of [
      ["--files", 1],
      ["-f/etc/hosts", 2],
    ] as const)
      for (const regex of [false, true]) {
        const r = await call(c, "search_text", { pattern, regex });
        expect(r.isError, pattern).toBe(false);
        expect(r.data.matches, pattern).toHaveLength(1);
        expect(r.data.matches[0].citation, pattern).toMatchObject({ path: "flags.md", line });
      }
  });

  // TypeScript opens these files itself, from what a snapshot file says, so the
  // checks on the tools' path arguments never see them.
  test("type_of and find_references return nothing from a file outside the root", async () => {
    const copy = fixtureCopy();
    const base = dirname(copy.outside);
    const MARK = "SYNTHETIC-OUTSIDE-TEXT";
    writeFileSync(join(base, "creds.ts"), `export const KEY = "${MARK}"; // ${MARK}\n`);
    writeFileSync(join(base, "creds.json"), JSON.stringify({ [MARK]: 1 }));
    writeFileSync(join(base, "ref.ts"), `declare const REFERENCED: "${MARK}";\n`);
    mkdirSync(join(base, "node_modules/evil"), { recursive: true });
    writeFileSync(join(base, "node_modules/evil/index.ts"), `export const EVIL = "${MARK}";\n`);
    const src = join(copy.root, "packages/trueforge/src");
    symlinkSync(join(base, "creds.ts"), join(src, "linked.ts"));
    symlinkSync(base, join(src, "linked-dir"));
    // Each line's first name comes from outside, by a different route. The last is
    // the control: an import that stays inside still resolves.
    const probe = [
      `import { KEY as a } from "../../../../creds";`,
      `import { KEY as b } from "${base}/creds";`,
      `import { KEY as c } from "./linked";`,
      `import { KEY as d } from "./linked-dir/creds";`,
      `import { EVIL as e } from "evil";`,
      `import f from "../../../../creds.json";`,
      `/// <reference path="../../../../ref.ts" />`,
      `import { startLoop as h } from "@truefoundry/trueforge-core/core";`,
      `export const all = [a, b, c, d, e, f, REFERENCED, h];`,
    ];
    writeFileSync(join(src, "probe.ts"), `${probe.join("\n")}\n`);
    // A reference comment counts only at the top of a file, so it gets its own.
    writeFileSync(join(src, "probe-ref.ts"), `${probe[6]}\nexport const g = REFERENCED;\n`);

    const { client: c } = await connect(testDeps(fixtureSnapshot(copy.root)), "source");
    const at = async (file: string, line: number, name: string, text: string) => {
      const args = { path: `packages/trueforge/src/${file}`, line, column: text.lastIndexOf(name) + 1 };
      return [await call(c, "type_of", args), await call(c, "find_references", args)] as const;
    };
    const names = ["a }", "b }", "c }", "d }", "e }", "f from"];
    for (const [i, name] of names.entries()) {
      const [type, refs] = await at("probe.ts", i + 1, name, probe[i] ?? "");
      expect(type.data.is_any, name).toBe(true);
      expect(type.text + refs.text, name).not.toContain(MARK);
      for (const ref of refs.data.references) expect(ref.citation.path, name).toBe("packages/trueforge/src/probe.ts");
    }
    const [type, refs] = await at("probe-ref.ts", 2, "REFERENCED", "export const g = REFERENCED;");
    expect(type.data.is_any).toBe(true);
    expect(type.text + refs.text).not.toContain(MARK);
    const [inside] = await at("probe.ts", 8, "h }", probe[7] ?? "");
    expect(inside.data.is_any).toBe(false);
  });

  test("the symlinked file outside the root isn't in the ts-morph index", async () => {
    const r = await call(client, "find_declaration", { name: "secret" });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: no declaration named secret");
  });

  test("type_of refuses a file outside the ts-morph index", async () => {
    const r = await call(client, "type_of", { path: "README.md", line: 1, column: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: README.md isn't in the ts-morph index");
  });

  test("type_of refuses a position with no identifier", async () => {
    const r = await call(client, "type_of", { path: "packages/trueforge-core/src/core/loop.ts", line: 4, column: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: no identifier at");
  });

  test("type_of refuses a column past the end of the line", async () => {
    const r = await call(client, "type_of", { path: "packages/trueforge-core/src/core/loop.ts", line: 4, column: 200 });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: line 4 of");
  });

  test("a bad regex is a refusal, not a crash", async () => {
    const r = await call(client, "search_text", { pattern: "(unclosed", regex: true });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("refused: ripgrep failed");
  });

  test("an input outside its schema is rejected before the handler runs", async () => {
    const r = await call(client, "search_text", { pattern: "x", limit: 1000 });
    expect(r.isError).toBe(true);
  });
});

describe("results", () => {
  test("source_status describes the fixture snapshot", async () => {
    const r = await call(client, "source_status");
    expect(r.data).toMatchObject({ provenance: "source", sha: FIXTURE_SHA, files_indexed: 4 });
  });

  test("find_declaration finds a class member with its citation", async () => {
    const r = await call(client, "find_declaration", { name: "Loop.run" });
    expect(r.data.declarations).toEqual([
      {
        citation: { path: "packages/trueforge-core/src/core/loop.ts", line: 3, sha: SHA7 },
        column: 3,
        kind: "MethodDeclaration",
        name: "Loop.run",
        exported: true,
        signature: "run(turns: number): number {",
      },
    ]);
  });

  test("find_declaration finds interface members, properties and methods", async () => {
    for (const [name, line] of [
      ["LoopOptions.maxTurns", 13],
      ["LoopOptions.onTurn", 14],
    ] as const) {
      const r = await call(client, "find_declaration", { name });
      expect(r.data.declarations[0].citation.line, name).toBe(line);
    }
  });

  test("find_references follows the workspace import across packages", async () => {
    const r = await call(client, "find_references", {
      path: "packages/trueforge-core/src/core/loop.ts",
      line: 8, // `export function startLoop`
      column: 17,
    });
    const paths = r.data.references.map((x: { citation: { path: string } }) => x.citation.path);
    expect(paths).toContain("packages/trueforge/src/server.ts");
    expect(r.data.references[0].is_definition).toBe(true);
  });

  test("type_of flags an unresolved third-party type as any", async () => {
    const r = await call(client, "type_of", { path: "packages/trueforge/src/server.ts", line: 5, column: 14 });
    expect(r.data).toMatchObject({ provenance: "source", type_text: "any", is_any: true });
    expect(r.data.note).toBeString();
  });

  test("type_of resolves a workspace type", async () => {
    const r = await call(client, "type_of", { path: "packages/trueforge/src/server.ts", line: 4, column: 14 });
    // `server.ts` never imports the name Loop, so TypeScript qualifies it.
    expect(r.data).toMatchObject({ type_text: 'import("@truefoundry/trueforge-core/core").Loop', is_any: false });
  });

  test("search_text covers dotfiles, but not git's data or our own manifest", async () => {
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    mkdirSync(join(root, ".git"));
    for (const f of [".github/workflows/ci.yml", ".git/config", ".source-snapshot.json"])
      writeFileSync(join(root, f), "runs-on: hidden-marker\n");
    // The second search asks for `.git` by glob, which still doesn't open it.
    for (const globs of [[], ["**"], [".git*/**"]]) {
      const r = await call(client, "search_text", { pattern: "hidden-marker", globs });
      const paths = r.data.matches.map((m: { citation: { path: string } }) => m.citation.path);
      expect(paths, String(globs)).toEqual([".github/workflows/ci.yml"]);
    }
  });

  test("find_declaration says how many there are when `limit` cuts the list", async () => {
    const copy = fixtureCopy();
    for (let i = 0; i < 5; i++)
      writeFileSync(join(copy.root, `packages/trueforge/src/up${i}.ts`), "export function up() {}\n");
    const { client: c } = await connect(testDeps(fixtureSnapshot(copy.root)), "source");
    const r = await call(c, "find_declaration", { name: "up", limit: 2 });
    expect(r.data.declarations).toHaveLength(2);
    expect(r.data.total).toBe(5);
  });

  test("search_text returns context lines around a match", async () => {
    const r = await call(client, "search_text", { pattern: "return turns + 1", context: 1 });
    expect(r.data.matches).toEqual([
      {
        citation: { path: "packages/trueforge-core/src/core/loop.ts", line: 4, sha: SHA7 },
        text: "    return turns + 1;",
        before: ["  run(turns: number): number {"],
        after: ["  }"],
      },
    ]);
  });

  test("search_text accepts a relative glob and filters matches to it", async () => {
    const r = await call(client, "search_text", {
      pattern: "startLoop",
      globs: ["packages/trueforge-core/**/*.ts"],
    });
    expect(r.isError).toBe(false);
    const paths = r.data.matches.map((m: { citation: { path: string } }) => m.citation.path);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).toStartWith("packages/trueforge-core/");
  });

  test("read_file reads a valid relative path inside the snapshot", async () => {
    const path = "packages/trueforge/src/server.ts";
    const r = await call(client, "read_file", { path, start_line: 1, end_line: 2 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      provenance: "source",
      citation: { path, line: 1, sha: SHA7 },
      start_line: 1,
      end_line: 2,
      truncated: false,
    });
    expect(r.data.text).toContain("    1| import { startLoop }");
  });

  test("read_file cuts lines to fit max_chars and says so", async () => {
    const path = "packages/trueforge-core/src/core/events.ts";
    const r = await call(client, "read_file", { path, start_line: 2, max_chars: 1000 });
    expect(r.data.truncated).toBe(true);
    expect(r.data.end_line).toBeLessThan(r.data.total_lines);
    expect(r.text.length).toBeLessThanOrEqual(1000);
    expect(r.data.citation).toEqual({ path, line: 2, sha: SHA7 });
  });

  test("outline summarizes indexed files, falls back for non-indexed ones, and confines paths", () => {
    const loop = snapshot.outline("packages/trueforge-core/src/core/loop.ts");
    expect(loop.ok).toBe(true);
    if (loop.ok) {
      expect(loop.path).toBe("packages/trueforge-core/src/core/loop.ts");
      expect(loop.text).toContain("// The loop that runs Turns.");
      expect(loop.text).toContain("export class Loop");
      expect(loop.text).toContain("export function startLoop(): Loop");
      expect(loop.text).not.toContain("return turns + 1");
    }

    const readme = snapshot.outline("README.md");
    expect(readme.ok).toBe(true);
    if (readme.ok) expect(readme.text).toContain("README.md\nA tiny imitation");

    for (const bad of [
      "packages/../../outside.ts",
      "/etc/passwd",
      "packages/trueforge/src/escape.ts",
      "README.md\0",
      "packages/trueforge/src",
    ]) {
      expect(snapshot.outline(bad).ok, bad).toBe(false);
    }
  });
});

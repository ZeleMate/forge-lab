// Read-only code index over the Source Snapshot's harness packages (#22, #23):
// one long-lived ts-morph Project plus confined file reads and outlines.
//
// Uses only `node:` modules and ts-morph, with no Bun APIs, so both Bun and
// Node (22.18+ native type-stripping) run this file directly.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
// Inline `type` marks imports that vanish when types are stripped at runtime.
import {
  type FileSystemHost,
  type Identifier,
  InMemoryFileSystemHost,
  Node,
  Project,
  type SourceFile,
  ts,
} from "ts-morph";

// The two packages that hold the harness internals.
export const HARNESS_PACKAGES = ["packages/trueforge", "packages/trueforge-core"] as const;

export const OUTLINE_MAX_CHARS = 2_000;
const HEADER_CHARS = 600;
const HEAD_CHARS = 200;
const SNIPPET_CHARS = 160;
const MAX_LINE_CHARS = 1_000;

export type QueryError = { ok: false; reason: string; hint: string };

export type ReadFileOptions = { startLine?: number; endLine?: number };
export type ReadFileResult =
  { ok: true; path: string; startLine: number; endLine: number; totalLines: number; lines: string[] } | QueryError;

export type Declaration = {
  kind: string;
  name: string;
  path: string;
  line: number;
  column: number;
  exported: boolean;
  signature: string;
};

export type Reference = {
  path: string;
  line: number;
  column: number;
  isDefinition: boolean;
  enclosingSymbol: string | undefined;
  snippet: string;
};

export type ReferencesResult = { ok: true; references: Reference[] } | QueryError;
export type TypeOfResult = { ok: true; path: string; line: number; typeText: string; isAny: boolean } | QueryError;
export type OutlineResult = { ok: true; path: string; text: string } | { ok: false; path: string; reason: string };
export type ImportHealth = { resolved: number; workspaceUnresolved: number; externalUnresolved: number };

export type CodeIndex = {
  readonly root: string;
  readonly filesIndexed: number;
  readFile(path: string, opts?: ReadFileOptions): ReadFileResult;
  findDeclarations(name: string): Declaration[];
  findReferences(path: string, line: number, column: number): ReferencesResult;
  typeOf(path: string, line: number, column: number): TypeOfResult;
  outline(path: string, maxChars?: number): OutlineResult;
  importHealth(): ImportHealth;
  preEmitDiagnosticCount(): number;
};

// A discriminated union: checking `ok` narrows which other fields exist.
type Resolved = { ok: true; path: string; rel: string } | { ok: false; reason: string };
type IdentifierAt = { ok: true; node: Identifier; rel: string } | QueryError;

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

// Keeps every path inside the Source Snapshot root (LLM05). Arguments come from
// a model that reads untrusted source files, so `..`, absolute paths, NUL bytes,
// and symlinks pointing outside the root are all refused here.
function resolveInside(root: string, rel: string): Resolved {
  if (rel.includes("\0")) return { ok: false, reason: "the path contains a NUL byte" };
  if (isAbsolute(rel)) return { ok: false, reason: "absolute paths aren't allowed" };
  const full = resolve(root, rel);
  if (!within(root, full)) return { ok: false, reason: "the path climbs out of the snapshot" };
  if (!existsSync(full)) return { ok: false, reason: `${rel} doesn't exist in the snapshot` };
  // The lexical check above can't see symlinks; resolving the real path can.
  const real = realpathSync(full);
  if (!within(root, real)) return { ok: false, reason: "the path is a symlink that leads out of the snapshot" };
  return { ok: true, path: real, rel: relative(root, real) };
}

// The snapshot has no node_modules, so `@truefoundry/trueforge-core/...` would
// resolve to nothing. Rebuild the workspace link from trueforge-core's
// package.json `exports` map instead: every entry with a `trueforge-dev`
// condition becomes a TypeScript `paths` entry pointing at the `src/*.ts` file.
function workspacePaths(root: string): Record<string, string[]> {
  const pkgDir = join(root, "packages/trueforge-core");
  // `as { ... }` asserts the parsed JSON shape for the compiler; it isn't checked at runtime.
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
    name: string;
    exports: Record<string, unknown>;
  };
  const paths: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    // `typeof x === "object"` is also true for null, so null needs its own check.
    if (typeof target !== "object" || target === null) continue;
    const dev = (target as Record<string, { types?: string } | undefined>)["trueforge-dev"];
    if (!dev?.types) continue;
    const key = subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`; // "./core" -> ".../core"
    paths[key] = [join(pkgDir, dev.types)];
  }
  return paths;
}

// ts-morph's file system, confined to the Source Snapshot. TypeScript opens files
// on its own while it resolves imports, `/// <reference>` comments and symlinks,
// so checking the tools' path arguments isn't enough: anything whose real path is
// outside the root doesn't exist here. The index only reads, so the methods that
// change files are refused.
function confinedFileSystem(root: string): FileSystemHost {
  const real = new Project({ skipAddingFilesFromTsConfig: true }).getFileSystem();
  const inside = (path: string): boolean => {
    try {
      return within(root, realpathSync(path));
    } catch {
      return false; // it doesn't exist, or can't be opened
    }
  };
  // A file outside is looked up in an empty file system instead, which fails the way
  // ts-morph expects of a missing file; any other error would fail every type query.
  const nowhere = new InMemoryFileSystemHost();
  const fileSystemFor = (path: string): FileSystemHost => (inside(path) ? real : nowhere);
  // A function returning `never` can stand in for a method of any return type.
  const readOnly = (): never => {
    throw new Error("the Source Snapshot is read-only");
  };
  return {
    isCaseSensitive: () => real.isCaseSensitive(),
    getCurrentDirectory: () => root,
    realpathSync: (path) => (inside(path) ? real.realpathSync(path) : path),
    fileExistsSync: (path) => inside(path) && real.fileExistsSync(path),
    directoryExistsSync: (path) => inside(path) && real.directoryExistsSync(path),
    readFileSync: (path, encoding) => fileSystemFor(path).readFileSync(path, encoding),
    // Empty, not an error: ts-morph may walk into a linked folder while it builds
    // the index, and one bad link mustn't stop the server.
    readDirSync: (path) => (inside(path) ? real.readDirSync(path).filter((entry) => inside(entry.name)) : []),
    globSync: (patterns) => real.globSync(patterns).filter(inside),
    // `async` turns a throw into a rejected promise, as these methods' callers expect.
    fileExists: async (path) => inside(path) && real.fileExists(path),
    directoryExists: async (path) => inside(path) && real.directoryExists(path),
    readFile: async (path, encoding) => fileSystemFor(path).readFile(path, encoding),
    glob: async (patterns) => (await real.glob(patterns)).filter(inside),
    delete: async () => readOnly(),
    deleteSync: readOnly,
    writeFile: async () => readOnly(),
    writeFileSync: readOnly,
    mkdir: async () => readOnly(),
    mkdirSync: readOnly,
    move: async () => readOnly(),
    moveSync: readOnly,
    copy: async () => readOnly(),
    copySync: readOnly,
  };
}

// One Project over an explicit file list: no tsconfig graph, no dependency walk,
// and no diagnostics (`getPreEmitDiagnostics` would type-check all of it).
function buildProject(root: string): Project {
  const project = new Project({
    fileSystem: confinedFileSystem(root),
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    compilerOptions: {
      // ts-morph re-exports its bundled TypeScript as `ts`.
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      customConditions: ["trueforge-dev"],
      lib: ["lib.esnext.d.ts"],
      types: [], // don't go looking for @types packages; there are none
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      noEmit: true,
      paths: workspacePaths(root),
    },
  });
  for (const pkg of HARNESS_PACKAGES) project.addSourceFilesAtPaths(join(root, pkg, "src/**/*.ts"));
  return project;
}

function lineText(file: SourceFile, line: number): string {
  const starts = file.compilerNode.getLineStarts(); // cached by TypeScript per file
  return file
    .getFullText()
    .slice(starts[line - 1], starts[line])
    .trim()
    .slice(0, SNIPPET_CHARS);
}

function isExported(file: SourceFile, name: string): boolean {
  const owner = file.getClass(name) ?? file.getInterface(name);
  return owner?.isExported() ?? false;
}

// A declaration up to its body, on one line: `export class Foo extends Bar`.
function declarationHead(node: Node): string {
  const text = node.getText();
  const brace = text.indexOf("{");
  const cut = brace > 0 ? text.slice(0, brace) : (text.split("\n")[0] ?? "");
  return cut.replace(/\s+/g, " ").trim().slice(0, HEAD_CHARS);
}

// One indexed file as a triage candidate (#17): its header comment and the
// first line of every exported declaration, keeping each file around 140 tokens.
function outlineSourceFile(file: SourceFile): string {
  const header = (file.getStatements()[0]?.getLeadingCommentRanges() ?? [])
    .map((r) => r.getText())
    .join("\n")
    .slice(0, HEADER_CHARS);
  const heads: string[] = [];
  // `getExportedDeclarations` maps each exported name to its declarations,
  // including ones re-exported from other files.
  for (const [, decls] of file.getExportedDeclarations())
    for (const d of decls) if (d.getSourceFile() === file && Node.isStatement(d)) heads.push(declarationHead(d));
  return [header, ...heads].filter(Boolean).join("\n");
}

export function createCodeIndex(rootDir: string): CodeIndex {
  // Canonicalize once so every `within()` and `relative()` comparison holds,
  // even when `rootDir` is relative or passes through a macOS `/var` symlink.
  const root = realpathSync(rootDir);
  const project = buildProject(root);
  const filesIndexed = project.getSourceFiles().length;

  const relPath = (file: SourceFile) => relative(root, file.getFilePath());

  function identifierAt(path: string, line: number, column: number): IdentifierAt {
    const where = `${path}:${line}:${column}`;
    const fail = (reason: string, hint: string): IdentifierAt => ({ ok: false, reason, hint });
    const file = resolveInside(root, path);
    if (!file.ok) return fail(file.reason, "a path from find_declaration or search_text");
    const source = project.getSourceFile(file.path);
    if (!source)
      return fail(
        `${file.rel} isn't in the ts-morph index`,
        "read_file or search_text; only the indexed packages' src/*.ts are indexed",
      );
    const starts = source.compilerNode.getLineStarts();
    if (line < 1 || line > starts.length)
      return fail(`${file.rel} has only ${starts.length} lines`, "a line from find_declaration");
    // TypeScript asserts (throws) on a column past the end of the line, so check first.
    const lineEnd = (starts[line] ?? source.getEnd() + 1) - (starts[line - 1] ?? 0);
    if (column < 1 || column > lineEnd)
      return fail(`line ${line} of ${file.rel} is shorter than column ${column}`, "a column from find_declaration");
    const pos = source.compilerNode.getPositionOfLineAndCharacter(line - 1, column - 1);
    const node = source.getDescendantAtPos(pos);
    if (!node || !Node.isIdentifier(node))
      return fail(`no identifier at ${where}`, "the column find_declaration returns for the name");
    return { ok: true, node, rel: file.rel };
  }

  return {
    root,
    filesIndexed,

    readFile(path, opts = {}) {
      const file = resolveInside(root, path);
      if (!file.ok)
        return {
          ok: false,
          reason: file.reason,
          hint: "a path relative to the snapshot root, from search_text or find_declaration",
        };
      if (!statSync(file.path).isFile())
        return { ok: false, reason: `${path} is a directory`, hint: "search_text with a glob for that folder" };
      const lines = readFileSync(file.path, "utf8").split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop(); // a trailing newline isn't another line
      const startLine = opts.startLine ?? 1;
      if (startLine < 1) return { ok: false, reason: "start_line must be at least 1", hint: "start_line ≥ 1" };
      if (startLine > lines.length)
        return { ok: false, reason: `${path} has only ${lines.length} lines`, hint: "a smaller start_line" };
      const endLine = Math.min(opts.endLine ?? startLine + 199, startLine + 399, lines.length);
      if (endLine < startLine)
        return { ok: false, reason: "end_line is before start_line", hint: "end_line ≥ start_line" };
      return {
        ok: true,
        path: file.rel,
        startLine,
        endLine,
        totalLines: lines.length,
        // Cap each line so one minified line can't blow past a caller's character budget.
        lines: lines.slice(startLine - 1, endLine).map((l) => l.slice(0, MAX_LINE_CHARS)),
      };
    },

    // AST only: walks top-level declarations by name, never asks the type checker.
    // "Class.member" looks inside a class or interface.
    findDeclarations(name) {
      const [outer, member] = name.split(".", 2);
      if (!outer) return [];
      const out: Declaration[] = [];
      for (const file of project.getSourceFiles()) {
        const iface = member ? file.getInterface(outer) : undefined;
        const candidates = member
          ? [
              file.getClass(outer)?.getMember(member),
              // Interfaces have no getMember: a member is a property or a method signature.
              iface?.getProperty(member) ?? iface?.getMethod(member),
            ]
          : [
              file.getClass(outer),
              file.getFunction(outer),
              file.getInterface(outer),
              file.getTypeAlias(outer),
              file.getEnum(outer),
              file.getVariableDeclaration(outer),
            ];
        for (const decl of candidates) {
          if (!decl) continue;
          // A class's name node is `Identifier | undefined` (for `export default class {}`);
          // these were found by name, so `?? decl` only satisfies the compiler.
          const nameNode = (Node.hasName(decl) ? decl.getNameNode() : undefined) ?? decl;
          const start = file.getLineAndColumnAtPos(nameNode.getStart());
          out.push({
            path: relPath(file),
            line: start.line,
            column: start.column,
            kind: decl.getKindName(),
            name,
            // `Node.isExportGetable` narrows `decl` so the compiler knows `.isExported()` exists.
            exported: member ? isExported(file, outer) : Node.isExportGetable(decl) && decl.isExported(),
            signature: lineText(file, decl.getStartLineNumber()),
          });
        }
      }
      // Exported declarations first, then by path and position, so results are deterministic.
      return out.sort(
        (a, b) =>
          Number(b.exported) - Number(a.exported) ||
          a.path.localeCompare(b.path) ||
          a.line - b.line ||
          a.column - b.column,
      );
    },

    // Type-aware: TypeScript's language service builds the Program and checker on first use.
    findReferences(path, line, column) {
      const at = identifierAt(path, line, column);
      if (!at.ok) return at;
      const references = at.node
        .findReferences()
        // One referenced symbol per definition (more through re-exports); `flatMap`
        // maps each to its references and flattens the lists into one.
        .flatMap((symbol) => symbol.getReferences())
        .map((entry) => {
          const node = entry.getNode();
          const file = node.getSourceFile();
          const pos = file.getLineAndColumnAtPos(node.getStart());
          const enclosing = node
            .getAncestors()
            .find((a) => Node.isFunctionDeclaration(a) || Node.isMethodDeclaration(a) || Node.isClassDeclaration(a));
          return {
            path: relPath(file),
            line: pos.line,
            column: pos.column,
            isDefinition: entry.isDefinition() ?? false, // `??` falls back only on null/undefined
            enclosingSymbol: enclosing && Node.hasName(enclosing) ? enclosing.getName() : undefined,
            snippet: lineText(file, pos.line),
          };
        })
        // Definitions first, then by path and line, so a cut keeps the most useful.
        .sort(
          (a, b) => Number(b.isDefinition) - Number(a.isDefinition) || a.path.localeCompare(b.path) || a.line - b.line,
        );
      return { ok: true, references };
    },

    typeOf(path, line, column) {
      const at = identifierAt(path, line, column);
      if (!at.ok) return at;
      const type = at.node.getType();
      return {
        ok: true,
        path: at.rel,
        line,
        // Passing the node prints names as they read at that spot, not `import("...").Name`.
        typeText: type.getText(at.node).slice(0, 300),
        isAny: type.isAny(),
      };
    },

    outline(path, maxChars = OUTLINE_MAX_CHARS) {
      const resolved = resolveInside(root, path);
      if (!resolved.ok) return { ok: false, path, reason: resolved.reason };
      const indexed = project.getSourceFile(resolved.path);
      let body: string;
      try {
        body = indexed ? outlineSourceFile(indexed) : readFileSync(resolved.path, "utf8").slice(0, maxChars);
      } catch {
        return { ok: false, path, reason: "not a readable file in the snapshot" };
      }
      return { ok: true, path: resolved.rel, text: `${resolved.rel}\n${body}`.slice(0, maxChars) };
    },

    // How much of the import graph resolves. Workspace imports should all resolve
    // (that's what `paths` is for); third-party ones can't, because the snapshot
    // has no node_modules, so their types degrade to `any`.
    importHealth() {
      let workspaceUnresolved = 0;
      let externalUnresolved = 0;
      let resolved = 0;
      for (const file of project.getSourceFiles()) {
        for (const decl of file.getImportDeclarations()) {
          if (decl.getModuleSpecifierSourceFile()) resolved++;
          else if (
            decl.getModuleSpecifierValue().startsWith(".") ||
            decl.getModuleSpecifierValue().startsWith("@truefoundry/")
          )
            workspaceUnresolved++;
          else externalUnresolved++;
        }
      }
      return { resolved, workspaceUnresolved, externalUnresolved };
    },

    // Full semantic check across every indexed file. No MCP tool calls it;
    // ts-morph-bench.ts uses it to measure the upper bound on event-loop blocking.
    preEmitDiagnosticCount() {
      return project.getPreEmitDiagnostics().length;
    },
  };
}

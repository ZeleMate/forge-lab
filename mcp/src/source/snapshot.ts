// The Source Snapshot query boundary (#22, #23): combines the pinned tree's
// metadata, its ts-morph CodeIndex, and ripgrep text search behind one
// path-confined interface. Built once before the server listens so no tool call
// ever waits on a half-built index.

import { openSnapshot } from "@forge-lab/lib/snapshot";
import {
  type CodeIndex,
  createCodeIndex,
  type Declaration,
  HARNESS_PACKAGES,
  type OutlineResult,
  type ReadFileOptions,
  type ReadFileResult,
  type ReferencesResult,
  type TypeOfResult,
} from "./code-index";
import { requireRipgrep, type SearchOptions, type SearchResult, search } from "./ripgrep";

export type {
  Declaration,
  OutlineResult,
  ReadFileOptions,
  ReadFileResult,
  ReferencesResult,
  SearchOptions,
  SearchResult,
  TypeOfResult,
};
export { HARNESS_PACKAGES };

export type SnapshotMeta = {
  version: string;
  sha: string;
  tagSha: string | null;
  fetchedAt: string;
};

export type SourceSnapshot = SnapshotMeta & {
  readonly root: string;
  readonly filesIndexed: number;
  search(opts: SearchOptions, limit: number): Promise<SearchResult>;
  readFile(path: string, opts?: ReadFileOptions): ReadFileResult;
  findDeclarations(name: string): Declaration[];
  findReferences(path: string, line: number, column: number): ReferencesResult;
  typeOf(path: string, line: number, column: number): TypeOfResult;
  outline(path: string, maxChars?: number): OutlineResult;
};

// Builds a SourceSnapshot over any directory (production or a fixture tree).
export function createSourceSnapshot(root: string, meta: SnapshotMeta): SourceSnapshot {
  const index: CodeIndex = createCodeIndex(root);
  return {
    root: index.root,
    version: meta.version,
    sha: meta.sha,
    tagSha: meta.tagSha,
    fetchedAt: meta.fetchedAt,
    filesIndexed: index.filesIndexed,
    search: (opts, limit) => search(index.root, opts, limit),
    readFile: (path, opts) => index.readFile(path, opts),
    findDeclarations: (name) => index.findDeclarations(name),
    findReferences: (path, line, column) => index.findReferences(path, line, column),
    typeOf: (path, line, column) => index.typeOf(path, line, column),
    outline: (path, maxChars) => index.outline(path, maxChars),
  };
}

// The pinned Source Snapshot from `bun run snapshot`. Throws when the snapshot
// or ripgrep is missing: the server has no degraded mode (#32), and tests fail
// rather than skip (#54).
export function openSourceSnapshot(): SourceSnapshot {
  requireRipgrep();
  const { dir, manifest } = openSnapshot();
  return createSourceSnapshot(dir, manifest);
}

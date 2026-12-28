// The source server's six tools (#8, build order from #22): status, ripgrep text
// search and file reads first, then the three ts-morph tools. Thin MCP adapter
// over SourceSnapshot: all read-only, every result cites `{path, line, sha}` and
// is labelled `source`.

import type { McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fitList, guarded, listCut, maxChars, ok, refuse, SourceCitation } from "../result";
import { HARNESS_PACKAGES, type SourceSnapshot } from "./snapshot";

// Annotations are hints the client reads; TrueForge's `@write` and `@destructive`
// Approval selectors match on them (#8), so read-only tools must say so.
export const SOURCE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false, // a closed world: only the pinned snapshot
};

// Input fields shared by the tools that point at one identifier.
const positionInput = {
  path: z.string().describe("File path relative to the snapshot root, as other source tools return it."),
  line: z.number().int().min(1).describe("1-based line."),
  column: z.number().int().min(1).describe("1-based column of the identifier, as find_declaration returns it."),
};

const DeclarationSchema = z.object({
  citation: SourceCitation,
  column: z.number().int(),
  kind: z.string(),
  name: z.string(),
  exported: z.boolean(),
  signature: z.string(),
});

export function registerSourceTools(server: McpServer, snap: SourceSnapshot): void {
  const sha7 = snap.sha.slice(0, 7);
  const cite = (path: string, line: number): SourceCitation => ({ path, line, sha: sha7 });

  server.registerTool(
    "source_status",
    {
      title: "Source Snapshot status",
      description:
        "Which TrueForge version and commit the source tools read, and what the ts-morph index covers. Call it first.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        provenance: z.literal("source"),
        version: z.string(),
        sha: z.string(),
        tag_sha: z.string().nullable(),
        fetched_at: z.string(),
        indexed_packages: z.array(z.string()),
        files_indexed: z.number().int(),
        note: z.string(),
      }),
      annotations: SOURCE_ANNOTATIONS,
    },
    guarded(async () =>
      ok({
        provenance: "source",
        version: snap.version,
        sha: snap.sha,
        tag_sha: snap.tagSha,
        fetched_at: snap.fetchedAt,
        indexed_packages: [...HARNESS_PACKAGES],
        files_indexed: snap.filesIndexed,
        note: "search_text and read_file cover the whole tree; find_declaration, find_references and type_of cover only the indexed packages' src/. Third-party types are unresolved (no node_modules), so they read as `any`.",
      }),
    ),
  );

  server.registerTool(
    "search_text",
    {
      title: "Search text (ripgrep)",
      description:
        "Search the whole snapshot (code, tests, docs, YAML, config) for text, sorted by path. Literal by default; set regex for a Rust-regex pattern.",
      inputSchema: z.object({
        pattern: z.string().min(1),
        regex: z.boolean().default(false),
        case_sensitive: z.boolean().default(true),
        globs: z
          .array(z.string())
          .default([])
          .describe('ripgrep globs relative to the root, e.g. "packages/trueforge-core/**" or "!**/*.test.ts".'),
        context: z.number().int().min(0).max(3).default(0).describe("Lines of context before and after each match."),
        limit: z.number().int().min(1).max(100).default(30),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("source"),
        matches: z.array(
          z.object({
            citation: SourceCitation,
            text: z.string(),
            before: z.array(z.string()).optional(),
            after: z.array(z.string()).optional(),
          }),
        ),
        limit_reached: z.boolean(),
        ...listCut,
      }),
      annotations: SOURCE_ANNOTATIONS,
    },
    guarded(async (args) => {
      const result = await snap.search(
        {
          pattern: args.pattern,
          regex: args.regex,
          caseSensitive: args.case_sensitive,
          globs: args.globs,
          context: args.context,
        },
        args.limit,
      );
      if (!result.ok) return refuse(result.reason, result.hint);
      const matches = result.hits.map((h) => ({
        citation: cite(h.path, h.line),
        text: h.text,
        // A spread of `{}` adds nothing, so the field is left out when empty.
        ...(h.before.length ? { before: h.before } : {}),
        ...(h.after.length ? { after: h.after } : {}),
      }));
      return ok(
        fitList(
          { provenance: "source" as const, limit_reached: result.limitReached },
          "matches",
          matches,
          args.max_chars,
        ),
      );
    }),
  );

  server.registerTool(
    "read_file",
    {
      title: "Read a file",
      description:
        "Read numbered lines from any file in the snapshot. Reads up to 200 lines unless end_line says otherwise.",
      inputSchema: z.object({
        path: positionInput.path,
        start_line: z.number().int().min(1).default(1),
        end_line: z.number().int().min(1).optional().describe("Inclusive. At most 400 lines after start_line."),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("source"),
        citation: SourceCitation,
        start_line: z.number().int(),
        end_line: z.number().int(),
        total_lines: z.number().int(),
        truncated: z.boolean(),
        text: z.string(),
      }),
      annotations: SOURCE_ANNOTATIONS,
    },
    guarded(async (args) => {
      const read = snap.readFile(args.path, { startLine: args.start_line, endLine: args.end_line });
      if (!read.ok) return refuse(read.reason, read.hint);
      const build = (count: number) => ({
        provenance: "source" as const,
        citation: cite(read.path, read.startLine),
        start_line: read.startLine,
        end_line: read.startLine + count - 1,
        total_lines: read.totalLines,
        truncated: count < read.lines.length,
        // padStart right-aligns the numbers so the code lines up.
        text: read.lines
          .slice(0, count)
          .map((l, i) => `${String(read.startLine + i).padStart(5)}| ${l}`)
          .join("\n"),
      });
      let count = read.lines.length;
      while (count > 1 && JSON.stringify(build(count)).length > args.max_chars) count--;
      return ok(build(count));
    }),
  );

  server.registerTool(
    "find_declaration",
    {
      title: "Find a declaration (ts-morph)",
      description:
        'Where a class, function, interface, type, enum or variable is declared in the indexed packages. Use "Class.member" for a method or property.',
      inputSchema: z.object({
        name: z.string().min(1),
        limit: z.number().int().min(1).max(50).default(20),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("source"),
        total: z.number().int(),
        declarations: z.array(DeclarationSchema),
        ...listCut,
      }),
      annotations: SOURCE_ANNOTATIONS,
    },
    guarded(async (args) => {
      const found = snap.findDeclarations(args.name);
      if (!found.length)
        return refuse(
          `no declaration named ${args.name} in the indexed packages`,
          "search_text for the name, which covers the whole tree",
        );
      // Destructuring with `...rest` collects the remaining fields, so path and
      // line appear only inside the citation.
      const declarations = found
        .slice(0, args.limit)
        .map(({ path, line, ...rest }) => ({ citation: cite(path, line), ...rest }));
      // `total` counts every declaration, so a list that `limit` cut says so.
      return ok(
        fitList({ provenance: "source" as const, total: found.length }, "declarations", declarations, args.max_chars),
      );
    }),
  );

  server.registerTool(
    "find_references",
    {
      title: "Find references (ts-morph)",
      description:
        "Every reference to the identifier at path:line:column across the indexed packages, definition first. Type-aware, not text matching.",
      inputSchema: z.object({
        ...positionInput,
        limit: z.number().int().min(1).max(200).default(50),
        max_chars: maxChars,
      }),
      outputSchema: z.object({
        provenance: z.literal("source"),
        total: z.number().int(),
        references: z.array(
          z.object({
            citation: SourceCitation,
            column: z.number().int(),
            is_definition: z.boolean(),
            enclosing_symbol: z.string().optional(),
            snippet: z.string(),
          }),
        ),
        ...listCut,
      }),
      annotations: SOURCE_ANNOTATIONS,
    },
    guarded(async (args) => {
      const found = snap.findReferences(args.path, args.line, args.column);
      if (!found.ok) return refuse(found.reason, found.hint);
      const refs = found.references.slice(0, args.limit).map((r) => ({
        citation: cite(r.path, r.line),
        column: r.column,
        is_definition: r.isDefinition,
        // Spreading `{}` adds nothing, so the field is present only when there's a name.
        ...(r.enclosingSymbol ? { enclosing_symbol: r.enclosingSymbol } : {}),
        snippet: r.snippet,
      }));
      return ok(
        fitList({ provenance: "source" as const, total: found.references.length }, "references", refs, args.max_chars),
      );
    }),
  );

  server.registerTool(
    "type_of",
    {
      title: "Type of an identifier (ts-morph)",
      description:
        "The TypeScript type of the identifier at path:line:column. Third-party types are unresolved in the snapshot, so they come back as `any`, and is_any flags it.",
      inputSchema: z.object(positionInput),
      outputSchema: z.object({
        provenance: z.literal("source"),
        citation: SourceCitation,
        type_text: z.string(),
        is_any: z.boolean(),
        note: z.string().optional(),
      }),
      annotations: SOURCE_ANNOTATIONS,
    },
    guarded(async (args) => {
      const res = snap.typeOf(args.path, args.line, args.column);
      if (!res.ok) return refuse(res.reason, res.hint);
      return ok({
        provenance: "source",
        citation: cite(res.path, res.line),
        type_text: res.typeText,
        is_any: res.isAny,
        ...(res.isAny
          ? { note: "`any` here usually means a third-party type the snapshot can't resolve, not an untyped value." }
          : {}),
      });
    }),
  );
}

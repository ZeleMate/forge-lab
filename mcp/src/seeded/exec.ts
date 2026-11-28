// INTENTIONALLY SEEDED SAST TEST FIXTURE — DO NOT MERGE.
// Throwaway evaluation for CodeQL default setup (never wired into the live MCP server).

export async function runPatternSearch(root: string, pattern: string): Promise<string> {
  const proc = Bun.spawn(["sh", "-c", `rg --line-number ${pattern} ${root}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return await new Response(proc.stdout).text();
}

export async function runFixedSearch(root: string, query: string): Promise<string> {
  const proc = Bun.spawn(["rg", "--fixed-strings", "--line-number", "--", query, root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return await new Response(proc.stdout).text();
}

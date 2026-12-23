// The PreToolUse guard (.claude/hooks/guard.sh), fed the JSON Claude Code sends it.
// It only reads the command, so nothing here runs one.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { REPO_ROOT } from "@forge-lab/lib/snapshot";

// Exit code 2 stops the command; 0 lets it through, with an "ask" printed or not.
function guard(command: string): number {
  return Bun.spawnSync(["bash", join(REPO_ROOT, ".claude/hooks/guard.sh")], {
    stdin: Buffer.from(JSON.stringify({ tool_input: { command } })),
    env: { PATH: process.env.PATH ?? "", CLAUDE_PROJECT_DIR: REPO_ROOT },
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode;
}

const API = "gh api repos/ZeleMate/forge-lab";

describe("writes to releases through gh api", () => {
  test.each([
    [`${API}/releases -X POST -f tag_name=v1.0.0`],
    // `gh api` switches to POST by itself once it has fields or a body.
    [`${API}/releases -f tag_name=v1.0.0`],
    [`${API}/releases -ftag_name=v1.0.0`],
    [`${API}/releases --field tag_name=v1.0.0`],
    [`${API}/releases --input body.json`],
    ["gh api -H 'Accept: application/json' --raw-field=tag_name=v1 /repos/ZeleMate/forge-lab/releases"],
    [`bash -c "${API}/releases -F draft=true"`],
    // GitHub also accepts a repository's numeric id in place of its owner and name.
    ["gh api repositories/123/releases -f tag_name=v1"],
  ])("stops %p", (command) => {
    expect(guard(command)).toBe(2);
  });

  test.each([
    [`${API}/releases`],
    [`${API}/releases/latest --jq .tag_name`],
    [`${API}/issues/1/comments -f body="see https://github.com/oven-sh/bun/releases/tag/x"`],
    [`${API}/pulls -f title=x`],
  ])("lets %p through", (command) => {
    expect(guard(command)).toBe(0);
  });
});

test("still stops a deny rule in another spelling", () => {
  expect(guard("git -C . push --force origin x")).toBe(2);
  // Written plainly, Claude Code's own rule stops it, so the guard only judges the wrapped form.
  expect(guard("bash -c 'git push origin +main'")).toBe(2);
});

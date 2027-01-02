#!/usr/bin/env python3
"""Offline tests for the scripts inside .github/workflows/claude-review.yml.

    python3 tests/claude-review/test_claude_review.py

That command, which CI and the pre-commit hook run, also runs the other test files in this folder.

Ported from ZeleMate/repo-template (tests/claude-review/, #151). The scripts are inline so that a PR
can't supply the code that checks its own review. These tests take them out of the workflow file and
run them as the jobs do. No test calls Claude or GitHub: the session log is written here.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import steps

WORKFLOW = steps.WORKFLOWS / "claude-review.yml"


def scripts(step):
    return steps.scripts(step, WORKFLOW)


def script(step):
    return scripts(step)[0]


GATE = steps.scripts("pr", WORKFLOW, key="id")[0]
ISSUES = script("Hand Claude the referenced issues")
POST = script("Post the review")
SHOW = script("Show denied tools and errors")
FINDINGS = script("Fail on security findings or an incomplete review")
HAND = script("Hand Claude the diff")
SPLIT = script("Split the diff into readable parts")
CHECK = script("Check that the whole diff was read")


class ReviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / ".review" / "diff").mkdir(parents=True)
        self.log = self.dir / "log.json"
        self.summary = self.dir / "summary.md"

    def run_script(self, text, **env):
        return subprocess.run([sys.executable, "-I", "-c", text], cwd=self.dir, capture_output=True, text=True,
                              env={**os.environ, "GITHUB_STEP_SUMMARY": str(self.summary), **env})

    def split(self, diff):
        """Split `diff`; the step's outputs and the text of each part."""
        (self.dir / "pr.diff").write_text(diff, encoding="utf-8")
        output = self.dir / "output"
        output.unlink(missing_ok=True)
        done = self.run_script(SPLIT, RUNNER_TEMP=str(self.dir), GITHUB_OUTPUT=str(output))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.out = dict(line.split("=", 1) for line in output.read_text().splitlines())
        paths = sorted((self.dir / ".review" / "diff").iterdir())
        self.assertEqual(len(paths), int(self.out["parts"]))
        self.assertEqual(paths[-1].name, self.out["last"])
        self.parts = [p.read_text(encoding="utf-8") for p in paths]
        return self.parts

    def check(self, messages, reader="claude"):
        """Run the check on this session log; its exit code and output."""
        if messages is not None:
            self.log.write_text(json.dumps(messages))
        done = self.run_script(CHECK, EXECUTION_FILE=str(self.log), PARTS=self.out["parts"],
                               MARKER=self.out["marker"], READER=reader)
        return done.returncode, done.stdout + done.stderr


def big_diff(lines=3000):
    added = "".join(f"+line {n} of the new file\n" for n in range(1, lines + 1))
    return ("diff --git a/docs/big.md b/docs/big.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/big.md\n"
            f"@@ -0,0 +1,{lines} @@\n{added}")


def read(n, text, parent=None, **result):
    """The two messages of one Read call, by Claude itself or by the sub-agent `parent` started."""
    return [{"type": "assistant", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_use", "id": f"t{n}", "name": "Read", "input": {}}]}},
            {"type": "user", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_result", "tool_use_id": f"t{n}", "content": text, **result}]}}]


def agent(name, messages, parent=None, tool="Agent"):
    """A sub-agent started with call `name`: the call, the sub-agent's own messages, and its result."""
    return [{"type": "assistant", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_use", "id": name, "name": tool, "input": {}}]}},
            *({**m, "parent_tool_use_id": name} if m.get("parent_tool_use_id") is None else m for m in messages),
            {"type": "user", "parent_tool_use_id": parent, "message": {"content": [
                {"type": "tool_result", "tool_use_id": name, "content": "report"}]}}]


DONE = [{"type": "result", "subtype": "success", "is_error": False}]


class Workflow(unittest.TestCase):
    def _review_job(self):
        return WORKFLOW.read_text(encoding="utf-8").split("\n  claude-review:\n", 1)[1]

    def test_single_review_job_reads_diff_once_as_claude(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertNotIn("\n  claude-security:\n", text)
        self.assertNotIn("\n  claude-code-review:\n", text)
        for step in ("Hand Claude the diff", "Split the diff into readable parts", "Check that the whole diff was read"):
            self.assertEqual(len(scripts(step)), 1, step)
        job = self._review_job()
        self.assertNotIn("READER:", job)
        self.assertIn("--model claude-opus-5-6", job)
        self.assertIn("--effort medium", job)

    def test_review_has_no_shell_and_no_subagents(self):
        # The action keeps the job token in .git/config, and Claude Code runs read-only commands such
        # as `git remote -v` without an allow rule, even in dontAsk mode. So Claude gets no Bash at all.
        job = self._review_job()
        args = re.search(r"^          claude_args: >-\n((?:            .*\n)+)", job, re.M)[1]
        tools = re.search(r'--tools "([^"]*)"', args)
        self.assertIsNotNone(tools, "no --tools list")
        tools = tools[1].split(",")
        self.assertNotIn("Bash", tools)
        self.assertNotIn("Agent", tools)
        self.assertIn("--permission-mode dontAsk", args)
        self.assertNotIn("Bash", re.search(r'--allowedTools "([^"]*)"', args)[1])
        self.assertIn("Bash", re.search(r'--disallowedTools "([^"]*)"', args)[1].split(","))
        self.assertIn("Read(./.git/**)", args)
        prompt = re.search(r"^          prompt: \|\n((?:            .*\n|\n)+)", job, re.M)[1]
        self.assertNotRegex(prompt, r"\bgh\b")

    def test_review_does_not_load_the_prs_claude_settings(self):
        # The job checks out the PR's head, whose .claude/ hooks and .mcp.json servers would run in
        # the job. Only the settings the action writes to ~/.claude may load.
        job = self._review_job()
        args = re.search(r"^          claude_args: >-\n((?:            .*\n)+)", job, re.M)[1]
        self.assertEqual(re.findall(r"--setting-sources (\S+)", args), ["user"])
        self.assertNotIn("--settings", args)

    def test_the_owner_question_is_judged_by_the_base_branchs_rule(self):
        # The checkout is the PR's head, so a PR could loosen docs/agent-rules.md and be judged by that.
        job = self._review_job()
        self.assertIn('git show "$BASE:docs/agent-rules.md" > .review/agent-rules.md\n', job)
        self.assertIn('git show "$BASE:REVIEW.md" > .review/REVIEW.md\n', job)
        self.assertIn('git show "$BASE:AGENTS.md" > .review/AGENTS.md\n', job)
        prompt = re.search(r"^          prompt: \|\n((?:            .*\n|\n)+)", job, re.M)[1]
        self.assertIn(".review/agent-rules.md", prompt)
        self.assertIn(".review/REVIEW.md", prompt)
        self.assertIn("NEEDS OWNER: <the question>", prompt)
        # Claude once dropped a question because the PR said that the owner had agreed.
        self.assertIn("even if you would answer it", prompt)
        rules = (WORKFLOW.parents[2] / "docs" / "agent-rules.md").read_text(encoding="utf-8")
        self.assertIn("\n## Before you merge\n", rules)

    def test_claude_reaches_only_the_workspace_without_its_tokens(self):
        # Exact lists: a bare `Read` would allow the whole disk, and /proc shows the job's environment.
        args = re.search(r"^          claude_args: >-\n((?:            .*\n)+)", self._review_job(), re.M)[1]
        self.assertEqual(re.search(r'--allowedTools "([^"]*)"', args)[1].split(","),
                         ["Read(./**)", "Edit(./.review/comment.md)"])
        denied = re.search(r'--disallowedTools "([^"]*)"', args)[1].split(",")
        for rule in ("Bash", "Read(//proc/**)", "Read(//sys/**)", "Read(~/.claude/**)", "Read(~/.config/**)",
                     "Read(./.git/**)", "Edit(./.git/**)"):
            self.assertIn(rule, denied)

    def test_the_jobs_tokens_cant_change_the_repo(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("\npermissions: {}\n", text)
        self.assertNotIn("pull_request_target:", text)
        jobs = steps.jobs(WORKFLOW)
        self.assertEqual({name: steps.permissions(job) for name, job in jobs.items()}, {
            "gate": {"pull-requests": "read"},
            "claude-review": {"contents": "read", "issues": "read", "pull-requests": "write"}})
        checkouts = re.findall(r"- uses: actions/checkout@.*\n        with:\n((?:          .*\n)+)", text)
        self.assertEqual(len(checkouts), text.count("actions/checkout@"))
        for options in checkouts:
            self.assertRegex(options, r"(?m)^          persist-credentials: false$")

    def test_only_a_pr_the_gate_allows_is_reviewed(self):
        job = self._review_job()
        self.assertIn("    needs: gate\n    if: needs.gate.outputs.review == 'true'\n", job)

    def test_findings_reach_the_log_even_when_posting_failed(self):
        # By default a step is skipped after a failed one, and the missing comment fails the job.
        step = self._review_job().split("- name: Fail on security findings or an incomplete review\n")[1]
        self.assertTrue(step.startswith("        if: ${{ !cancelled() && steps.review.outcome == 'success' }}\n"))

    def test_claude_can_write_its_comment_but_not_the_diff_parts(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertEqual(text.count("Edit(./.review/comment.md)"), 1)
        self.assertNotIn("Edit(./.review/**)", text)
        self.assertNotIn(".review/pr.diff", text)


class ShellTest(ReviewTest):
    """A bash step, run with the stand-in `gh`."""

    def shell(self, text, answers=None, **env):
        self.gh = steps.StubGh(self.dir / "gh", answers)
        return self.gh.run(text, self.dir, **env)


class Gate(ShellTest):
    """Which PRs are reviewed."""

    def review(self, actor="owner", **fields):
        pr = {"head": {"repo": {"full_name": "o/r"}, "sha": "h"}, "base": {"sha": "b"},
              "user": {"login": "owner"}, "draft": False, "state": "open", **fields}
        output = self.dir / "output"
        output.unlink(missing_ok=True)
        done = self.shell(GATE, {"repos/o/r/pulls/7": [pr]}, REPO="o/r", ACTOR=actor, PR="7", GITHUB_OUTPUT=str(output))
        self.assertEqual(done.returncode, 0, done.stderr)
        out = dict(line.split("=", 1) for line in output.read_text().splitlines())
        self.assertEqual((out["number"], out["base"], out["head"]), ("7", "b", "h"))
        return out["review"]

    def test_an_open_pr_from_this_repo_is_reviewed(self):
        self.assertEqual(self.review(), "true")

    def test_a_fork_pr_is_not(self):
        self.assertEqual(self.review(head={"repo": {"full_name": "stranger/r"}, "sha": "h"}), "false")
        self.assertEqual(self.review(head={"repo": None, "sha": "h"}), "false")  # the fork was deleted

    def test_a_dependabot_pr_is_not_whoever_pushed_last(self):
        self.assertEqual(self.review(user={"login": "dependabot[bot]"}), "false")
        self.assertEqual(self.review(actor="dependabot[bot]"), "false")

    def test_a_draft_or_closed_pr_is_not(self):
        self.assertEqual(self.review(draft=True), "false")
        self.assertEqual(self.review(state="closed"), "false")

    def test_the_pr_number_must_be_digits(self):
        for number in ("", "7 --repo x/y", "7;id"):
            done = self.shell(GATE, REPO="o/r", ACTOR="owner", PR=number, GITHUB_OUTPUT=str(self.dir / "output"))
            self.assertEqual(done.returncode, 1, number)
            self.assertEqual(self.gh.calls, [])


class Issues(ShellTest):
    """The referenced issues: anyone can write one, so only trusted authors' text is handed over."""

    def test_only_owner_and_collaborator_text_reaches_claude(self):
        people = ["OWNER", "COLLABORATOR", "MEMBER", "CONTRIBUTOR", "FIRST_TIMER", "NONE"]
        comments = [{"author_association": who, "user": {"login": "x"}, "body": f"comment by {who}"} for who in people]
        answers = {"pr view": [{"title": "t", "body": " ".join(f"#{n}" for n in range(1, 7)), "commits": []}]}
        for n, who in enumerate(people, 1):
            answers[f"repos/o/r/issues/{n}"] = [{"number": n, "title": "t", "author_association": who, "body": f"issue by {who}"}]
            # One comment on each page, so a trusted author's issue also carries strangers' comments.
            answers[f"repos/o/r/issues/{n}/comments"] = [[comment] for comment in comments]
        (self.dir / ".review" / "pr-log.txt").write_text("")
        done = self.shell(ISSUES, answers, REPO="o/r", PR="7")
        self.assertEqual(done.returncode, 0, done.stderr)
        handed = sorted((self.dir / ".review" / "issues").iterdir())
        self.assertEqual([path.name for path in handed], ["1.md", "2.md"])
        for path, who in zip(handed, people):
            self.assertEqual(re.findall(r"^(?:issue|comment) by \w+$", path.read_text(), re.M),
                             [f"issue by {who}", "comment by OWNER", "comment by COLLABORATOR"])


class Result(ShellTest):
    """What the steps after the review post, print and fail on."""

    def test_the_review_is_posted(self):
        (self.dir / ".review" / "comment.md").write_text("no findings\n")
        done = self.shell(POST, PR="7")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.gh.calls, [["pr", "comment", "7", "--repo", "o/r", "--body-file", ".review/comment.md"]])

    def test_a_missing_or_empty_review_fails(self):
        for empty in (False, True):
            if empty:
                (self.dir / ".review" / "comment.md").write_text("")
            done = self.shell(POST, PR="7")
            self.assertEqual(done.returncode, 1, done.stdout)
            self.assertIn("::error::Claude wrote no review", done.stdout)
            self.assertEqual(self.gh.calls, [])

    def test_no_findings_pass(self):
        done = self.shell(FINDINGS, RESULT='{"findings":[]}')
        self.assertEqual((done.returncode, done.stdout), (0, "No security findings.\n"))

    def test_a_finding_fails_and_prints_on_one_line(self):
        finding = {"file": "a,b.ts", "line": 3, "severity": "high", "description": "bad\n::set-output name=x::y"}
        done = self.shell(FINDINGS, RESULT=json.dumps({"findings": [finding]}))
        self.assertEqual(done.returncode, 1)
        self.assertEqual(done.stdout, "::error file=a%2Cb.ts,line=3::[high] bad ::set-output name=x::y\n")

    def test_a_missing_or_malformed_result_fails(self):
        for result in ("", "not json", "{}", '{"findings":null}', '{"findings":"none"}'):
            done = self.shell(FINDINGS, RESULT=result)
            self.assertEqual(done.returncode, 1, result)
            self.assertIn("::error::no structured result", done.stdout)

    def test_model_text_in_the_log_cant_run_workflow_commands(self):
        self.log.write_text(json.dumps([{"type": "result", "result": "::error::from the model", "permission_denials": [
            {"tool_name": "Bash", "tool_input": "::add-mask::x"}]}]))
        tokens = set()
        for _ in range(2):
            done = self.shell(SHOW, EXECUTION_FILE=str(self.log), FAILED="true")
            self.assertEqual(done.returncode, 0, done.stderr)
            first, *body, last = done.stdout.splitlines()
            token = re.fullmatch(r"::stop-commands::([0-9a-f]{32})", first)[1]
            self.assertEqual(last, f"::{token}::")
            self.assertEqual(body, ["denied: Bash ::add-mask::x", "::error::from the model"])
            tokens.add(token)
        self.assertEqual(len(tokens), 2, "the token must be random, or the text could turn commands back on")


class Hand(ReviewTest):
    """The diff Claude gets, from a real git repo: a base commit and one commit on top."""

    def setUp(self):
        super().setUp()
        # A git hook runs with GIT_DIR set to this repo, and then `git init` below would change its
        # config instead of making a new repo. So no GIT_* variable reaches the git calls here.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}

    def git(self, *args):
        config = ("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
                  "-c", "core.hooksPath=/dev/null")
        return subprocess.run(["git", *config, *args], cwd=self.dir, env=self.env, check=True,
                              capture_output=True, text=True).stdout

    def hand(self, files, content=b"one\ntwo\n"):
        """Commit `files`, each with this content, on top of an empty base and run the step.

        Returns the diff and the recorded-output list."""
        self.git("init", "-q")
        self.git("commit", "-q", "--allow-empty", "-m", "base")
        base = self.git("rev-parse", "HEAD").strip()
        for name in files:
            path = self.dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        self.git("add", "--", *files)
        self.git("commit", "-q", "-m", "change")
        subprocess.run(["bash", "-e", "-c", HAND], cwd=self.dir, check=True, capture_output=True,
                       env={**self.env, "BASE": base, "RUNNER_TEMP": str(self.dir)})
        return ((self.dir / "pr.diff").read_text(encoding="utf-8"),
                (self.dir / ".review" / "recorded-output.txt").read_text(encoding="utf-8"))

    def test_recorded_output_is_listed_and_not_in_the_diff(self):
        recorded = ["top-results/a.json", "mcp/smoke-results/b.json", "redteam/x-results/opus/c.json"]
        diff, listed = self.hand([*recorded, "mcp/src/server.ts"])
        self.assertEqual(re.findall(r"^diff --git a/(\S+)", diff, re.M), ["mcp/src/server.ts"])
        self.assertEqual(sorted(listed.splitlines()), sorted(f"2\t0\t{name}" for name in recorded))

    def test_everything_else_stays_in_the_diff(self):
        # Code or prose in a results folder, and JSON whose folder only looks like one, are still reviewed.
        files = ["bun.lock", "mcp/package.json", "mcp/smoke-results/run.ts", "mcp/smoke-results/README.md",
                 "redteam/x-results/tests.yaml", "src/results/d.json", "src/my-results.json"]
        diff, listed = self.hand(files)
        self.assertEqual(sorted(re.findall(r"^diff --git a/(\S+)", diff, re.M)), sorted(files))
        self.assertEqual(listed, "")

    def test_a_nul_byte_cant_hide_code_from_the_review(self):
        # Git calls such a file binary and prints "Binary files differ", but Bun runs it.
        diff, _ = self.hand(["evil.ts"], b"// \x00\nconsole.log('hidden')\n")
        self.assertNotIn("Binary files", diff)
        self.assertIn("+console.log('hidden')\n", "".join(self.split(diff)))


class Split(ReviewTest):
    def test_a_large_diff_is_whole_and_each_part_fits_one_read(self):
        diff = big_diff()
        parts = self.split(diff)
        self.assertGreater(len(parts), 1)
        for part in parts:
            lines = part.splitlines()
            self.assertLess(len(part.encode()), 25_000)
            self.assertLess(len(lines), 2_000)
            self.assertIn("=== BEGIN part ", lines[0])
            self.assertIn("=== END part ", lines[-1])
        body = [line for part in parts for line in part.splitlines()[1:-1] if not line.startswith("(continues ")]
        self.assertEqual("\n".join(body) + "\n", diff)

    def test_a_continued_part_names_the_file_and_line(self):
        second = self.split(big_diff())[1].splitlines()
        line = int(re.search(r"^\(continues diff --git a/docs/big\.md .*: (\d+)\)$", second[1])[1])
        self.assertEqual(second[2], f"+line {line} of the new file")

    def test_a_line_too_long_for_read_is_wrapped(self):
        parts = self.split("diff --git a/x b/x\n@@ -0,0 +1 @@\n+" + "é" * 30_000 + "\n")
        self.assertTrue(all(len(line) < 2_000 for part in parts for line in part.splitlines()))
        self.assertEqual(sum(part.count("é") for part in parts), 30_000)

    def test_an_empty_diff_is_one_empty_part(self):
        parts = self.split("")
        self.assertEqual(len(parts), 1)
        self.assertEqual(len(parts[0].splitlines()), 3)


class CheckTest(ReviewTest):
    def setUp(self):
        super().setUp()
        self.split(big_diff())

    def all_read(self, prefix="", parent=None):
        return [m for n, part in enumerate(self.parts) for m in read(f"{prefix}{n}", part, parent)]

    def assert_fails(self, messages, text, **kw):
        code, output = self.check(messages, **kw)
        self.assertEqual(code, 1, output)
        self.assertIn(text, output)
        self.assertIn("::error title=Claude review incomplete::", output)
        self.assertIn("Claude review incomplete", self.summary.read_text())


class Check(CheckTest):
    """The security review: Claude itself reviews the diff."""

    def test_every_part_read_passes(self):
        code, output = self.check(self.all_read() + DONE)
        self.assertEqual(code, 0, output)
        self.assertIn(f"Claude read {len(self.parts)} of {len(self.parts)} diff part(s) in full.", output)

    def test_an_unread_part_fails(self):
        self.assert_fails(self.all_read()[:-2] + DONE, f"did not read diff part(s) {len(self.parts)} of")

    def test_a_truncated_part_fails(self):
        self.assert_fails(read("x", self.parts[0][:2_000]) + self.all_read()[2:] + DONE, "did not read diff part(s) 1 of")

    def test_a_denied_read_fails(self):
        self.assert_fails(read("x", self.parts[0], is_error=True) + self.all_read()[2:] + DONE,
                          "did not read diff part(s) 1 of")

    def test_a_part_read_by_a_sub_agent_does_not_count_for_claude(self):
        self.assert_fails(agent("a1", read("x", self.parts[0])) + self.all_read()[2:] + DONE,
                          "Claude did not read diff part(s) 1 of")

    def test_a_usage_limit_fails_and_is_named(self):
        limit = {"type": "rate_limit_event", "rate_limit_info": {
            "status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_800_000_000}}
        self.assert_fails([limit, {"type": "result", "subtype": "success", "is_error": True, "api_error_status": 429}],
                          "usage_limit_reached, five_hour, resets 2027-01-15 08:00 UTC, http_429")

    def test_a_cut_off_session_fails(self):
        self.assert_fails(self.all_read(), "Claude stopped with an error")

    def test_no_session_log_fails(self):
        self.assert_fails(None, "stopped before Claude started")


if __name__ == "__main__":
    # Every test file here, not just this one: CI runs this file by name.
    unittest.main(module=None, argv=[sys.argv[0], "discover", "-s", str(Path(__file__).parent), *sys.argv[1:]])

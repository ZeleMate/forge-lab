#!/usr/bin/env python3
"""Offline tests for the scripts inside .github/workflows/claude-review.yml.

    python3 tests/claude-review/test_claude_review.py

Ported from ZeleMate/repo-template (tests/claude-review/, #151). The scripts are inline so that a PR
can't supply the code that checks its own review. These tests take them out of the workflow file and
run them as the jobs do. No test calls Claude or GitHub: the session log is written here.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "claude-review.yml"


def scripts(step):
    """The run: block of each step with this name, in file order."""
    bodies = WORKFLOW.read_text(encoding="utf-8").split(f"- name: {step}\n")[1:]
    blocks = (re.search(r"^        run: \|\n((?:          .*\n|\n)+)", body, re.M)[1] for body in bodies)
    return [textwrap.dedent(block).rstrip("\n") + "\n" for block in blocks]


def script(step):
    return scripts(step)[0]


SPLIT = script("Split the diff into readable parts")
CHECK = script("Check that the whole diff was read")


def claude_args(job):
    """The flags this job passes to Claude, each with its value as one string."""
    args = re.search(r"^          claude_args: >-\n((?:            .*\n)+)", job, re.M)[1]
    words, flags = shlex.split(" ".join(args.split("\n"))), {}
    for flag, value in zip(words[::2], words[1::2]):
        assert flag.startswith("--") and flag not in flags, flag
        flags[flag] = value
    return flags


def jobs():
    code, security = WORKFLOW.read_text(encoding="utf-8").split("\n  claude-security:\n")
    return {"code review": code, "security review": security}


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
    def test_both_jobs_carry_the_same_scripts(self):
        for step in ("Split the diff into readable parts", "Check that the whole diff was read"):
            copies = scripts(step)
            self.assertEqual(len(copies), 2, step)
            self.assertEqual(copies[0], copies[1], step)

    def test_the_code_review_checks_its_sub_agents_and_the_security_review_claude(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        code, security = text.split("\n  claude-security:\n")
        self.assertIn("READER: sub-agents\n", code)
        self.assertIn("READER: claude\n", security)
        self.assertNotIn("READER: claude\n", code)

    def test_the_code_review_runs_its_sub_agents_in_the_foreground(self):
        # A sub-agent in the background is cut off when Claude's turn ends, mid-read.
        code, security = WORKFLOW.read_text(encoding="utf-8").split("\n  claude-security:\n")
        self.assertIn('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1"\n', code)

    def test_neither_review_has_a_shell(self):
        # The action writes the job token into .git/config's origin URL, and Claude Code runs
        # read-only commands such as `git remote -v` without an allow rule, even in dontAsk mode.
        for name, job in jobs().items():
            with self.subTest(name):
                args = claude_args(job)
                self.assertEqual(args["--permission-mode"], "dontAsk")
                tools = args["--tools"].split(",")
                self.assertNotIn("Bash", tools)
                self.assertNotIn("default", tools)
                self.assertNotIn("Bash", args["--allowedTools"])
                denied = args["--disallowedTools"].split(",")
                for rule in ("Bash", "Read(./.git/**)", "Edit(./.git/**)", "Read(//proc/**)"):
                    self.assertIn(rule, denied)

    def test_each_review_has_only_the_tools_it_needs(self):
        # The code review's Skill and Agent are for the code-review skill and its Standards and
        # Spec sub-agents, which get the same tools and read with Read, Glob and Grep.
        expected = {"code review": "Skill,Agent,Read,Glob,Grep,Edit,Write",
                    "security review": "Read,Glob,Grep,Edit,Write"}
        for name, job in jobs().items():
            with self.subTest(name):
                self.assertEqual(claude_args(job)["--tools"], expected[name])

    def test_a_plain_step_posts_what_claude_wrote(self):
        post = 'gh pr comment "$PR" --repo "$REPO" --body-file .review/comment.md\n'
        for name, job in jobs().items():
            with self.subTest(name):
                self.assertEqual(job.count(post), 1)
                prompt = re.search(r"^          prompt: \|\n((?:            .*\n|\n)+)", job, re.M)[1]
                self.assertNotRegex(prompt, r"\bgh ")  # no command for Claude to run
                self.assertIn("You have no shell", " ".join(prompt.split()))

    def test_claude_can_write_its_comment_but_not_the_diff_parts(self):
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertEqual(text.count("Edit(./.review/comment.md)"), 2)
        self.assertNotIn("Edit(./.review/**)", text)
        self.assertNotIn(".review/pr.diff", text)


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


class SubAgents(CheckTest):
    """The code review: the skill's sub-agents review the diff, so each of them must read all of it."""

    def test_every_sub_agent_read_every_part_passes(self):
        log = agent("a1", self.all_read("s")) + agent("a2", self.all_read("p"), tool="Task") + DONE
        code, output = self.check(log, reader="sub-agents")
        self.assertEqual(code, 0, output)
        self.assertIn(f"Sub-agent 2 of 2 read {len(self.parts)} of", output)

    def test_a_sub_agent_that_missed_a_part_fails(self):
        log = agent("a1", self.all_read("s")) + agent("a2", self.all_read("p")[2:]) + DONE
        self.assert_fails(log, "Sub-agent 2 of 2 did not read diff part(s) 1 of", reader="sub-agents")

    def test_a_sub_agent_that_read_nothing_fails(self):
        log = agent("a1", self.all_read("s")) + agent("a2", [{"type": "assistant", "message": {"content": []}}]) + DONE
        self.assert_fails(log, "Sub-agent 2 of 2 did not read diff part(s) 1, 2", reader="sub-agents")

    def test_claude_reading_a_part_does_not_count_for_a_sub_agent(self):
        log = self.all_read() + agent("a1", self.all_read("s")[2:]) + DONE
        self.assert_fails(log, "Sub-agent 1 of 1 did not read diff part(s) 1 of", reader="sub-agents")

    def test_a_sub_agent_started_by_a_sub_agent_is_not_a_reviewer(self):
        nested = agent("n1", read("q", self.parts[0]), parent="a1")
        log = agent("a1", nested + self.all_read("s", parent="a1")) + DONE
        code, output = self.check(log, reader="sub-agents")
        self.assertEqual(code, 0, output)
        self.assertIn("Sub-agent 1 of 1 read", output)

    def test_without_sub_agents_claude_must_read_every_part(self):
        code, output = self.check(self.all_read() + DONE, reader="sub-agents")
        self.assertEqual(code, 0, output)
        self.assert_fails(self.all_read()[2:] + DONE, "Claude did not read diff part(s) 1 of", reader="sub-agents")


if __name__ == "__main__":
    unittest.main()

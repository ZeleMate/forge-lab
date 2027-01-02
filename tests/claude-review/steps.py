"""Shared by the tests here: takes steps out of a workflow file and runs them with a stand-in `gh`.

The stand-in never touches the network. It answers from canned JSON, runs `--jq` filters with the
real jq, keeps a PR's auto-merge state, and logs each call.
"""
import json
import os
import re
import subprocess
import sys
import textwrap
from pathlib import Path

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"

GH = r'''
import json, os, subprocess, sys
from pathlib import Path

home, args = Path(os.environ["STUB_GH"]), sys.argv[1:]
with open(home / "calls", "a") as log:
    print(json.dumps(args), file=log)
state = home / "auto-merge"

def answer(pages):
    """Print the pages as `gh` does: only the first without --paginate, and --jq once per page."""
    for page in pages if "--paginate" in args else pages[:1]:
        text = json.dumps(page)
        if "--jq" in args:
            done = subprocess.run(["jq", "-r", args[args.index("--jq") + 1]], input=text, capture_output=True, text=True)
            sys.stderr.write(done.stderr)
            sys.stdout.write(done.stdout)
            if done.returncode:
                sys.exit(done.returncode)
        else:
            print(text)
    sys.exit(0)

if args[:2] == ["pr", "merge"]:
    if "--disable-auto" in args:
        if state.read_text() != "on":
            sys.exit("GraphQL: Can't disable auto-merge for this pull request.")
        if (home / "stuck").exists():
            sys.exit("GraphQL: Something went wrong.")
        state.write_text("off")
    elif "--auto" in args:
        state.write_text("on")
    sys.exit(0)
if args[:2] == ["pr", "view"] and "autoMergeRequest" in args:
    answer([{"autoMergeRequest": {"mergeMethod": "SQUASH"} if state.read_text() == "on" else None}])
if args[:2] == ["pr", "comment"]:
    sys.exit(0)
answers = json.loads((home / "answers.json").read_text())
key = "pr view" if args[:2] == ["pr", "view"] else next(a for a in args if a.startswith("repos/")).split("?")[0]
if key not in answers:
    sys.exit(f"gh: Not Found (HTTP 404): {key}")
answer(answers[key])
'''


def blocks(text):
    """The run: blocks in this piece of a workflow, in file order."""
    found = re.findall(r"^        run: \|\n((?:          .*\n|[ ]*\n)+)", text, re.M)
    return [textwrap.dedent(block).rstrip("\n") + "\n" for block in found]


def scripts(step, workflow, key="name"):
    """The run: block of each step with this name (or `key="id"`), in file order."""
    bodies = workflow.read_text(encoding="utf-8").split(f"- {key}: {step}\n")[1:]
    return [blocks(body)[0] for body in bodies]


def jobs(workflow):
    """Each job's text by its id."""
    text = workflow.read_text(encoding="utf-8").split("\njobs:\n", 1)[1]
    parts = re.split(r"^  ([\w-]+):\n", text, flags=re.M)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def permissions(job):
    """A job's permissions, without the comments."""
    block = re.search(r"^    permissions:\n((?:      .*\n)+)", job, re.M)[1]
    return dict(re.match(r"\s+([\w-]+): (\w+)", line).groups() for line in block.splitlines())


class StubGh:
    def __init__(self, folder, answers=None, auto_merge="off"):
        """`answers` maps an API path (or "pr view") to its list of pages."""
        self.home = Path(folder)
        self.home.mkdir(parents=True, exist_ok=True)
        (self.home / "gh.py").write_text(GH, encoding="utf-8")
        gh = self.home / "bin" / "gh"
        gh.parent.mkdir(exist_ok=True)
        gh.write_text('#!/bin/sh\nexec "$STUB_PYTHON" -I "$STUB_GH/gh.py" "$@"\n', encoding="utf-8")
        gh.chmod(0o755)
        (self.home / "answers.json").write_text(json.dumps(answers or {}), encoding="utf-8")
        (self.home / "auto-merge").write_text(auto_merge)
        (self.home / "calls").write_text("")

    def run(self, script, cwd, **env):
        """Run a step the way Actions does when it names no shell: `bash -e`."""
        return subprocess.run(["bash", "-e", "-c", script], cwd=cwd, capture_output=True, text=True, env={
            **os.environ, "PATH": f"{self.home / 'bin'}{os.pathsep}{os.environ['PATH']}", "STUB_GH": str(self.home),
            "STUB_PYTHON": sys.executable, "GH_TOKEN": "stub", "GITHUB_REPOSITORY": "o/r", **env})

    @property
    def calls(self):
        return [json.loads(line) for line in (self.home / "calls").read_text().splitlines()]

    @property
    def auto_merge(self):
        return (self.home / "auto-merge").read_text()

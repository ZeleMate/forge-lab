#!/usr/bin/env python3
"""Offline tests for .github/workflows/dependabot-automerge.yml, which merges without a person.

Each test plays one event on a Dependabot PR: the `disarm` step, then the auto-merge job's `if:`,
then its step, against a stand-in `gh` that keeps the PR's auto-merge state.
"""
import json
import re
import tempfile
import unittest

import steps

WORKFLOW = steps.WORKFLOWS / "dependabot-automerge.yml"
TEXT = WORKFLOW.read_text(encoding="utf-8")
JOBS = steps.jobs(WORKFLOW)
DISARM = steps.scripts("Turn auto-merge off", WORKFLOW)[0]
ARM = steps.scripts("Enable auto-merge for minor and patch updates", WORKFLOW)[0]
CONDITION = re.search(r"^    if: >-\n((?:      .*\n)+)", JOBS["automerge"], re.M)[1]

BOT = "dependabot[bot]"
MINOR, PATCH, MAJOR = (f"version-update:semver-{level}" for level in ("minor", "patch", "major"))
OWNER_WAITS = {"@truefoundry/", "anthropics/claude-code-action", "dependabot/fetch-metadata",
               "googleapis/release-please-action", "pypa/gh-action-pypi-publish", "rust-lang/crates-io-auth-action"}


def commit(sha, author=BOT, committer="web-flow", verified=True):
    """One commit as the API lists it; GitHub gives null for a login it can't match to an account."""
    return {"sha": sha, "author": author and {"login": author}, "committer": committer and {"login": committer},
            "commit": {"verification": {"verified": verified}}}


def update(name="left-pad", kind=PATCH):
    return {"dependencyName": name, "updateType": kind}


def allowed(update_type, names):
    """The auto-merge job's `if:`, evaluated. It uses only contains(), fromJSON(), `!` and `&&`."""
    def contains(where, what):
        return what in where if isinstance(where, list) else what.lower() in where.lower()
    python = (CONDITION.replace("needs.metadata.outputs.update-type", "update_type")
              .replace("needs.metadata.outputs.dependency-names", "names")
              .replace("&&", " and ").replace("!", " not "))
    return eval(" ".join(python.split()),  # noqa: S307 - the repo's own workflow file
                {"__builtins__": {}}, {"contains": contains, "fromJSON": json.loads, "update_type": update_type, "names": names})


class AutomergeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name

    def event(self, commits=None, files=("bun.lock", "package.json"), updates=None, update_type=PATCH, before="on",
              head=None, rules=("squash",)):
        """Play one event; whether auto-merge is on afterwards. `commits` is a list of API pages."""
        pages = commits or [[commit("c1")]]
        updates = [update()] if updates is None else updates
        gh = self.gh = steps.StubGh(self.dir, {
            "repos/o/r": [{"allow_squash_merge": True, "allow_merge_commit": False, "allow_rebase_merge": False}],
            "repos/o/r/pulls/7/commits": pages,
            "repos/o/r/pulls/7/files": [[{"filename": name} for name in files]],
            "repos/o/r/rules/branches/main": [[{"type": "pull_request", "parameters": {"allowed_merge_methods": list(rules)}}]],
        }, auto_merge=before)
        disarm = gh.run(DISARM, self.dir, PR_URL="URL")
        self.assertEqual((disarm.returncode, gh.auto_merge), (0, "off"), disarm.stdout + disarm.stderr)
        names = ", ".join(u["dependencyName"] for u in updates) if isinstance(updates, list) else "left-pad"
        if allowed(update_type, names):
            self.done = gh.run(ARM, self.dir, PR_URL="URL", PR_NUMBER="7", BASE="main", HEAD=head or pages[-1][-1]["sha"],
                               UPDATES=json.dumps(updates) if isinstance(updates, list) else updates)
        else:
            self.done = None
        return gh.auto_merge == "on"

    def assert_waits(self, reason, **event):
        self.assertFalse(self.event(**event))
        self.assertEqual(self.done.returncode, 0, self.done.stderr)
        self.assertIn(reason, self.done.stdout)


class Arms(AutomergeTest):
    def test_dependabots_own_patch_or_minor_pr_merges_by_itself(self):
        for before in ("off", "on"):  # opened, and a rebase by Dependabot
            self.assertTrue(self.event(before=before), self.done.stdout + self.done.stderr)
            merge = [call for call in self.gh.calls if "--auto" in call]
            self.assertEqual(merge, [["pr", "merge", "--auto", "--squash", "--match-head-commit", "c1", "URL"]])
        self.assertTrue(self.event(updates=[update("a", MINOR), update("b", PATCH)], update_type=MINOR))
        self.assertTrue(self.event(commits=[[commit("c1")], [commit("c2")]]))  # two API pages

    def test_no_allowed_merge_method_or_no_changed_file_is_an_error(self):
        for event in ({"rules": ["merge"]}, {"files": []}):
            self.assertFalse(self.event(**event))
            self.assertEqual(self.done.returncode, 1)


class SomeoneElsesCommit(AutomergeTest):
    """Nobody reviews a commit pushed to a Dependabot PR, so it waits for a person."""
    REASON = "isn't a verified Dependabot commit"

    def test_a_second_commit_turns_auto_merge_off_and_leaves_it_off(self):
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", "ZeleMate", "ZeleMate")]])
        # A merge of main, made with GitHub's "Update branch" button, or an app's commit.
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", "ZeleMate")]])
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", "socket-security[bot]")]])

    def test_it_is_found_anywhere_in_the_pr(self):
        self.assert_waits(self.REASON, commits=[[commit("c1", "ZeleMate"), commit("c2")]])
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", "ZeleMate"), commit("c3")]])
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", "ZeleMate")], [commit("c3")]])  # two API pages
        self.assert_waits(self.REASON, commits=[[commit("c1")], [commit("c2", "ZeleMate")]])

    def test_dependabots_name_alone_is_not_enough(self):
        # Anyone can write Dependabot's name into a commit: unsigned, or signed with their own key.
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", verified=False)]])
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", committer="ZeleMate")]])
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", author=None)]])
        self.assert_waits(self.REASON, commits=[[commit("c1"), commit("c2", committer=None)]])

    def test_a_list_without_this_events_head_does_not_count(self):
        self.assert_waits(self.REASON, head="c2")


class SensitiveFile(AutomergeTest):
    def test_a_later_push_to_a_sensitive_workflow_turns_auto_merge_off(self):
        for name in ("dependabot-automerge", "claude-review"):
            self.assert_waits("sensitive workflow", files=["bun.lock", f".github/workflows/{name}.yml"])

    def test_the_list_is_exactly_these_paths(self):
        pattern = re.search(r"grep -Eq '([^']+)' <<< \"\$changed\"", ARM)[1]
        self.assertEqual(pattern, r"^\.github/workflows/(dependabot-automerge|claude-review)\.yml$")
        self.assertTrue(self.event(files=[".github/workflows/ci.yml"]))


class UpdateTypes(AutomergeTest):
    """fetch-metadata reports a group's highest known type and drops the unknown ones."""

    def test_one_unknown_or_major_update_in_a_group_waits(self):
        for kind in ("", None, MAJOR, "version-update:semver-patch-ish"):
            self.assert_waits("isn't known to be minor or patch", updates=[update("a"), update("b", kind)])
        self.assert_waits("isn't known to be minor or patch", updates=[update("a"), {"dependencyName": "b"}])

    def test_missing_or_broken_metadata_waits(self):
        for updates in ("", "[]", "null", "{}", '"x"', "[1]", "not json"):
            self.assert_waits("isn't known to be minor or patch", updates=updates)

    def test_a_major_or_unknown_single_update_never_starts_the_job(self):
        for kind in (MAJOR, "", "null"):
            self.assertFalse(self.event(updates=[update(kind=kind)], update_type=kind))
            self.assertIsNone(self.done)


class OwnerWaits(AutomergeTest):
    def test_the_list_of_packages_is_complete(self):
        listed = re.findall(r"^      && !contains\(needs\.metadata\.outputs\.dependency-names, '([^']+)'\)$", CONDITION, re.M)
        self.assertEqual((len(listed), set(listed)), (len(OWNER_WAITS), OWNER_WAITS))
        self.assertNotIn("||", CONDITION)

    def test_each_waits_alone_and_inside_a_group(self):
        for name in OWNER_WAITS:
            full = f"{name}trueforge" if name.endswith("/") else name
            self.assertFalse(self.event(updates=[update(full)]), full)
            self.assertFalse(self.event(updates=[update("left-pad"), update(full)]), full)
            self.assertIsNone(self.done)


class Disarm(AutomergeTest):
    def test_a_failure_to_turn_it_off_is_an_error(self):
        gh = steps.StubGh(self.dir, auto_merge="on")
        (gh.home / "stuck").touch()
        done = gh.run(DISARM, self.dir, PR_URL="URL")
        self.assertEqual(done.returncode, 1)
        self.assertIn("::error::auto-merge is still on", done.stdout)

    def test_it_runs_on_every_event_and_before_auto_merge_is_turned_on(self):
        self.assertIn("\non:\n  pull_request:\n    types: [opened, reopened, synchronize]\n", TEXT)
        job = JOBS["disarm"]
        self.assertNotIn("    needs:", job)  # so a failed fetch-metadata can't stop it
        self.assertEqual(re.findall(r"^ *if: (.*)$", job, re.M), [f"github.event.pull_request.user.login == '{BOT}'"])
        self.assertIn("\n    needs: [disarm, metadata]\n", "\n" + JOBS["automerge"])
        # A status function would let the job run after a failed disarm.
        self.assertNotRegex(CONDITION, r"always\(|failure\(|cancelled\(")
        self.assertIn("\nconcurrency:\n  group: dependabot-automerge-${{ github.event.pull_request.number }}\n"
                      "  cancel-in-progress: true\n", TEXT)


class Invariants(unittest.TestCase):
    def test_permissions(self):
        self.assertIn("\npermissions: {}\n", TEXT)
        write = {"contents": "write", "pull-requests": "write"}
        self.assertEqual({name: steps.permissions(job) for name, job in JOBS.items()}, {
            "disarm": write, "metadata": {"contents": "read", "pull-requests": "read"}, "automerge": write})

    def test_the_only_action_is_pinned_and_has_no_write_access(self):
        uses = {name: re.findall(r"uses: (.*)", job) for name, job in JOBS.items()}
        self.assertEqual((uses["disarm"], uses["automerge"]), ([], []))
        self.assertEqual(len(uses["metadata"]), 1)
        self.assertRegex(uses["metadata"][0], r"^dependabot/fetch-metadata@[0-9a-f]{40}  # v\d+\.\d+\.\d+$")
        self.assertIn(f"    if: github.event.pull_request.user.login == '{BOT}'\n", JOBS["metadata"])

    def test_no_expression_is_pasted_into_a_script(self):
        scripts = steps.blocks(TEXT)
        self.assertEqual(len(scripts), 2)
        for script in scripts:
            self.assertNotIn("${{", script)


if __name__ == "__main__":
    unittest.main()

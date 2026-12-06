#!/usr/bin/env python3
"""Regression tests for the advisory goalpost guard. Stdlib only, temp git repos only."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
spec = importlib.util.spec_from_file_location("goalpost_guard", HERE / "goalpost_guard.py")
guard = importlib.util.module_from_spec(spec)
sys.modules["goalpost_guard"] = guard  # @dataclass needs the module registered
spec.loader.exec_module(guard)

GIT_ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}


class Repo:
    def __init__(self, tmp):
        self.dir = tmp
        self.run("init", "-q")

    def run(self, *args):
        out = subprocess.run(["git", "-C", self.dir, *args], env=GIT_ENV, check=True,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return out.stdout.decode().strip()

    def commit(self, files, remove=()):
        for name, text in files.items():
            (Path(self.dir) / name).write_text(text)
        for name in remove:
            (Path(self.dir) / name).unlink()
        self.run("add", "-A")
        self.run("commit", "-q", "--allow-empty", "-m", "c")
        return self.run("rev-parse", "HEAD")


def inspect(repo, base, head, body="## Deviations from the brief\n\nNone\n"):
    args = guard.argparse.Namespace(base=base, head=head, sensitive_path=[], body_env="PR_BODY",
                                    body_file=None)
    saved = os.environ.get("PR_BODY")
    os.environ["PR_BODY"] = body
    cwd = os.getcwd()
    os.chdir(repo.dir)  # the guard reads the repository in its working directory
    try:
        return guard.inspect(args)
    finally:
        os.chdir(cwd)
        if saved is None:
            del os.environ["PR_BODY"]
        else:
            os.environ["PR_BODY"] = saved


class EmptyManifest(unittest.TestCase):
    VALID = '{"scripts": {"test": "pytest"}}\n'

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Repo(self._tmp.name)
        self.base = self.repo.commit({"package.json": self.VALID})

    def tearDown(self):
        self._tmp.cleanup()

    def test_emptied_manifest_is_an_input_error(self):
        head = self.repo.commit({"package.json": ""})
        with self.assertRaisesRegex(guard.InputError, "empty package manifest"):
            inspect(self.repo, self.base, head)

    def test_new_empty_manifest_is_an_input_error(self):
        os.makedirs(Path(self.repo.dir) / "sub", exist_ok=True)
        head = self.repo.commit({"sub/package.json": ""})
        with self.assertRaisesRegex(guard.InputError, "empty package manifest"):
            inspect(self.repo, self.base, head)

    def test_deleted_manifest_is_not_an_input_error(self):
        head = self.repo.commit({}, remove=["package.json"])
        report = inspect(self.repo, self.base, head)
        self.assertIsNone(report["input_error"])
        self.assertEqual(report["findings"], [])

    def test_valid_manifest_still_reads(self):
        head = self.repo.commit({"package.json": '{"scripts": {"test": "pytest || true"}}\n'})
        report = inspect(self.repo, self.base, head)
        self.assertIn("ci-ignore-failure", [f["rule"] for f in report["findings"]])

    def test_main_reports_inspection_incomplete_for_empty_manifest(self):
        head = self.repo.commit({"package.json": ""})
        run = subprocess.run([sys.executable, "-I", str(HERE / "goalpost_guard.py"), self.base, head,
                              "--json"], env={**GIT_ENV, "PR_BODY": "## Deviations from the brief\n\nNone\n"},
                             cwd=self.repo.dir, stdout=subprocess.PIPE)
        self.assertEqual(run.returncode, 1)
        self.assertIn(b"empty package manifest", run.stdout)


class EmptyBaseManifest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.repo = Repo(self._tmp.name)
        self.base = self.repo.commit({"package.json": "", "README.md": "a\n"})

    def cli(self, head):
        run = subprocess.run([sys.executable, "-I", str(HERE / "goalpost_guard.py"), self.base, head,
                              "--report-only"], env={**GIT_ENV, "PR_BODY": "## Deviations from the brief\n\nNone\n"},
                             cwd=self.repo.dir, stdout=subprocess.PIPE)
        return run.returncode, run.stdout

    def test_repair_of_empty_base_manifest_is_not_an_input_error(self):
        head = self.repo.commit({"package.json": '{"scripts":{"test":"vitest run"}}\n'})
        self.assertIsNone(inspect(self.repo, self.base, head)["input_error"])
        code, out = self.cli(head)
        self.assertEqual(code, 0)
        self.assertNotIn(b"Inspection incomplete", out)

    def test_deleting_empty_base_manifest_exits_zero(self):
        head = self.repo.commit({}, remove=["package.json"])
        code, out = self.cli(head)
        self.assertEqual(code, 0)
        self.assertNotIn(b"Inspection incomplete", out)

    def test_unrelated_change_with_empty_base_manifest_exits_zero(self):
        head = self.repo.commit({"README.md": "b\n"})
        self.assertEqual(self.cli(head)[0], 0)

    def test_empty_head_manifest_still_errors(self):
        base = self.repo.commit({"package.json": '{"scripts":{"test":"pytest"}}\n'})
        head = self.repo.commit({"package.json": ""})
        with self.assertRaisesRegex(guard.InputError, "empty package manifest"):
            inspect(self.repo, base, head)


class TemplateShowsFormat(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / ".github/pull_request_template.md").read_text()

    def test_template_states_when_none_is_valid(self):
        self.assertIn("Write None alone", self.text)
        self.assertIn("no goalpost-guard findings", self.text)

    def test_template_example_line_is_accepted_by_the_parser(self):
        example = next(l for l in self.text.splitlines() if l.startswith("- `"))
        body = "## Deviations from the brief\n\n" + example + "\n"
        finding = {"path": "tests/test_login.py", "rule": "case-removed", "message": "m", "review": None}
        errors = guard.apply_body(body, [finding])
        self.assertEqual(errors, [])
        self.assertTrue(finding["acknowledged"])

    def test_template_itself_still_fails_until_filled_in(self):
        # Comments are stripped, so an untouched template has a blank section.
        self.assertTrue(guard.apply_body(self.text, []))


class WorkflowShape(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / ".github/workflows/goalpost-guard.yml").read_text()
        self.code = "\n".join(l for l in self.text.splitlines() if not l.lstrip().startswith("#"))

    def test_no_new_trust_level(self):
        self.assertNotIn("pull_request_target", self.code)
        self.assertIn("permissions:\n  contents: read", self.code)
        self.assertNotIn("write", self.code.lower().replace("persist-credentials", ""))
        self.assertIn("--report-only", self.code)

    def test_master_only_and_bounded(self):
        self.assertIn("branches: [master]", self.code)
        self.assertIn("timeout-minutes: 5", self.code)

    def test_missing_base_guard_is_one_fixed_notice_for_any_branch(self):
        self.assertIn("NOT INSPECTED", self.code)
        self.assertNotIn("HEAD_BRANCH", self.code)
        self.assertNotIn("ci/goalpost-guard", self.code)
        self.assertNotIn("HEAD_REPO", self.code)

    def test_advisory_and_bootstrap_statements_present(self):
        for text in (self.text, guard.__doc__):
            flat = " ".join(text.replace("#", " ").lower().split())
            self.assertIn("not a trust anchor", flat)
            self.assertIn("not scanned", flat)


if __name__ == "__main__":
    unittest.main()

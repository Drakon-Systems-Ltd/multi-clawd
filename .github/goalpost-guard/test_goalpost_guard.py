#!/usr/bin/env python3
"""Regression tests for the advisory goalpost guard. Stdlib only, temp git repos only."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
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
            target = Path(self.dir) / name
            target.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(text, bytes):
                target.write_bytes(text)
            else:
                target.write_text(text)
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


BODY = "## Deviations from the brief\n\nNone\n"


def cli(repo, base, head, *flags):
    run = subprocess.run([sys.executable, "-I", str(HERE / "goalpost_guard.py"), base, head, *flags],
                         env={**GIT_ENV, "PR_BODY": BODY}, cwd=repo.dir, stdout=subprocess.PIPE)
    return run.returncode, run.stdout


def rules(report, path):
    return sorted(f["rule"] for f in report["findings"] if f["path"] == path)


class RepoCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.repo = Repo(self._tmp.name)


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


class MalformedBaseManifest(RepoCase):
    """A base-side manifest the guard cannot read is old state: report it, keep scanning."""
    VALID = '{"scripts": {"test": "pytest"}}\n'
    BROKEN = '{"scripts": {"test": "pytest"\n'

    def setUp(self):
        super().setUp()
        self.base = self.repo.commit({"package.json": self.BROKEN, "README.md": "a\n"})

    def test_repair_of_malformed_base_manifest_is_reported_not_fatal(self):
        head = self.repo.commit({"package.json": self.VALID})
        report = inspect(self.repo, self.base, head)
        self.assertIsNone(report["input_error"])
        self.assertEqual(rules(report, "package.json"), ["base-unparsed"])
        code, out = cli(self.repo, self.base, head, "--report-only")
        self.assertEqual(code, 0)
        self.assertNotIn(b"Inspection incomplete", out)
        self.assertIn(b"base-unparsed", out)

    def test_deleting_malformed_base_manifest_is_reported_not_fatal(self):
        head = self.repo.commit({}, remove=["package.json"])
        report = inspect(self.repo, self.base, head)
        self.assertIsNone(report["input_error"])
        self.assertEqual(rules(report, "package.json"), ["base-unparsed"])
        code, out = cli(self.repo, self.base, head, "--report-only")
        self.assertEqual(code, 0)
        self.assertNotIn(b"Inspection incomplete", out)

    def test_finding_in_a_second_file_survives_a_malformed_base_manifest(self):
        head = self.repo.commit({"package.json": self.VALID, "ci.sh": "npm test || true\n"})
        report = inspect(self.repo, self.base, head)
        self.assertIsNone(report["input_error"])
        self.assertEqual(rules(report, "ci.sh"), ["ci-ignore-failure"])
        self.assertEqual(rules(report, "package.json"), ["base-unparsed"])
        code, out = cli(self.repo, self.base, head, "--report-only")
        self.assertEqual(code, 0)
        self.assertIn(b"ci.sh", out)
        self.assertIn(b"ci-ignore-failure", out)

    def test_wrong_shape_or_blank_base_manifest_is_reported_not_fatal(self):
        for bad in ("[]\n", '{"scripts": []}\n', "\n"):
            with self.subTest(bad=bad):
                base = self.repo.commit({"package.json": bad})
                head = self.repo.commit({"package.json": self.VALID})
                report = inspect(self.repo, base, head)
                self.assertIsNone(report["input_error"])
                self.assertEqual(rules(report, "package.json"), ["base-unparsed"])

    def test_control_malformed_head_manifest_still_ends_the_inspection(self):
        base = self.repo.commit({"package.json": self.VALID})
        head = self.repo.commit({"package.json": self.BROKEN})
        with self.assertRaises(guard.InputError):
            inspect(self.repo, base, head)
        code, out = cli(self.repo, base, head, "--report-only")
        self.assertEqual(code, 1)
        self.assertIn(b"Inspection incomplete", out)

    def test_control_manifest_malformed_on_both_sides_still_ends_the_inspection(self):
        head = self.repo.commit({"package.json": self.BROKEN + "\n"})
        with self.assertRaises(guard.InputError):
            inspect(self.repo, self.base, head)


class OtherBaseSideProblems(RepoCase):
    """Every other content error on the base side follows the same rule as the manifest."""
    BAD = {"tests/test_a.py": b"def broken(:\n", "ci.sh": b"echo \x00\n",
           "conf.yml": b"\xff\xfe\n", "app.js": b"\xff\n"}
    GOOD = {"tests/test_a.py": "def test_a():\n    assert 1 == 1\n", "ci.sh": "echo ok\n",
            "conf.yml": "a: 1\n", "app.js": "let a = 1;\n"}

    def test_unreadable_base_files_are_reported_not_fatal(self):
        base = self.repo.commit(self.BAD)
        head = self.repo.commit(self.GOOD)
        report = inspect(self.repo, base, head)
        self.assertIsNone(report["input_error"])
        for path in self.BAD:
            with self.subTest(path=path):
                self.assertEqual(rules(report, path), ["base-unparsed"])

    def test_control_unreadable_head_files_still_end_the_inspection(self):
        base = self.repo.commit(self.GOOD)
        for path, data in self.BAD.items():
            with self.subTest(path=path):
                head = self.repo.commit({**self.GOOD, path: data})
                with self.assertRaises(guard.InputError):
                    inspect(self.repo, base, head)

    def test_unreadable_base_config_is_reported_not_fatal(self):
        base = self.repo.commit({guard.CONFIG: b"\xff\n", "README.md": "a\n"})
        head = self.repo.commit({"README.md": "b\n"})
        report = inspect(self.repo, base, head)
        self.assertIsNone(report["input_error"])
        self.assertEqual(rules(report, guard.CONFIG), ["base-unparsed"])

    def test_control_readable_base_config_still_applies(self):
        base = self.repo.commit({guard.CONFIG: "docs/*\n", "docs/a.md": "a\n"})
        head = self.repo.commit({"docs/a.md": "b\n"})
        self.assertEqual(rules(inspect(self.repo, base, head), "docs/a.md"), ["sensitive-path"])


def ignored_failures(command):
    facts = guard.Facts()
    guard.shell_facts(command, facts)
    return facts.markers["ci-ignore-failure", "shell"]


class ShellOperators(unittest.TestCase):
    """Only an unquoted || followed by the command true counts as an ignored failure."""

    def test_quoted_or_escaped_operator_text_is_not_flagged(self):
        for command in ("printf '%s\\n' '||' 'true'", 'echo "||" true', 'echo "tests || true"',
                        "echo \\|\\| true", "echo ok # || true",
                        'echo "first\n|| true\nlast"', "cat <<EOF\nit's || true\nEOF\n"):
            with self.subTest(command=command):
                self.assertEqual(ignored_failures(command), 0)

    def test_control_real_operator_is_flagged(self):
        for command in ("npm test || true", "npm test ||true", "npm test || 'true'",
                        "make check || true; echo done", 'echo "a\nb" || true',
                        "cat <<EOF\ndon't\nEOF\nnpm test || true\n",
                        "x=$((1<<2))\nnpm test || true\n"):
            with self.subTest(command=command):
                self.assertEqual(ignored_failures(command), 1)

    def test_operator_inside_a_subshell_or_substitution_is_flagged(self):
        for command in ("(npm test || true)", "out=$(npm test || true)"):
            with self.subTest(command=command):
                self.assertEqual(ignored_failures(command), 1)


class WorkflowShellOperators(RepoCase):
    WF = ".github/workflows/ci.yml"
    HEADER = "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n"

    def rules_after(self, steps):
        base = self.repo.commit({self.WF: self.HEADER + "      - run: npm test\n"})
        head = self.repo.commit({self.WF: self.HEADER + steps})
        return rules(inspect(self.repo, base, head), self.WF)

    def test_quoted_operator_in_a_run_block_is_not_flagged(self):
        found = self.rules_after("      - run: |\n          printf '%s\\n' '||' 'true'\n")
        self.assertEqual(found, ["sensitive-path"])

    def test_quoted_operator_in_an_inline_run_is_not_flagged(self):
        found = self.rules_after("      - run: printf '%s\\n' '||' 'true'\n")
        self.assertEqual(found, ["sensitive-path"])

    def test_operator_text_inside_a_multi_line_quote_is_not_flagged(self):
        found = self.rules_after('      - run: |\n          echo "report:\n'
                                 '          || true is only text here"\n')
        self.assertEqual(found, ["sensitive-path"])

    def test_control_real_operator_in_a_run_block_is_flagged(self):
        found = self.rules_after("      - run: |\n          npm test || true\n      - run: echo done\n")
        self.assertEqual(found, ["ci-ignore-failure", "sensitive-path"])

    def test_control_real_operator_in_a_quoted_inline_run_is_flagged(self):
        found = self.rules_after('      - run: "npm test || true" # tolerated\n')
        self.assertEqual(found, ["ci-ignore-failure", "sensitive-path"])

    def test_control_real_operator_after_a_multi_line_quote_is_flagged(self):
        found = self.rules_after('      - run: |\n          echo "a\n          b" || true\n')
        self.assertEqual(found, ["ci-ignore-failure", "sensitive-path"])


def swallowed(source):
    facts = guard.Facts()
    guard.python_facts(textwrap.dedent(source), facts, False)
    return sum(count for (rule, _), count in facts.markers.items() if rule == "swallowed-error")


class BareHandlers(RepoCase):
    """swallowed-error means the handler can swallow: one that always re-raises cannot."""
    RERAISE = "try:\n    work()\nexcept:\n    cleanup()\n    raise\n"
    SWALLOW = "try:\n    work()\nexcept:\n    cleanup()\n"

    def test_bare_handler_that_always_reraises_is_not_flagged(self):
        for source in (
                self.RERAISE,
                "try:\n    work()\nexcept:\n    for h in hs:\n        if h.done:\n"
                "            continue\n        h.close()\n    raise\n",
                "try:\n    work()\nexcept:\n    if flag:\n        raise RuntimeError('x')\n"
                "    else:\n        raise\n",
                "try:\n    work()\nexcept Exception:\n    raise\n"):
            with self.subTest(source=source):
                self.assertEqual(swallowed(source), 0)

    def test_control_bare_handler_that_can_swallow_is_flagged(self):
        for source in (
                self.SWALLOW,
                "try:\n    work()\nexcept:\n    pass\n",
                "def f():\n    try:\n        work()\n    except:\n        if flag:\n"
                "            return None\n        raise\n",
                "for x in xs:\n    try:\n        work(x)\n    except:\n        if flag:\n"
                "            continue\n        raise\n",
                "try:\n    work()\nexcept:\n    if flag:\n        raise\n",
                "try:\n    work()\nexcept Exception:\n    pass\n"):
            with self.subTest(source=source):
                self.assertEqual(swallowed(source), 1)

    def test_scan_reports_only_the_handler_that_can_swallow(self):
        base = self.repo.commit({"lib.py": "work()\n"})
        reraise = self.repo.commit({"lib.py": self.RERAISE})
        self.assertEqual(rules(inspect(self.repo, base, reraise), "lib.py"), [])
        swallow = self.repo.commit({"lib.py": self.SWALLOW})
        self.assertEqual(rules(inspect(self.repo, base, swallow), "lib.py"), ["swallowed-error"])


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
        self.assertNotRegex(self.code.lower(), r":\s*write\b")
        self.assertNotIn("secrets.", self.code)
        self.assertIn("--report-only", self.code)

    def test_master_only_and_bounded(self):
        self.assertIn("branches: [master]", self.code)
        self.assertIn("timeout-minutes: 5", self.code)

    def test_missing_base_guard_is_one_fixed_notice_for_any_branch(self):
        self.assertIn("NOT INSPECTED", self.code)
        self.assertNotIn("HEAD_BRANCH", self.code)
        self.assertNotIn("ci/goalpost-guard", self.code)
        self.assertNotIn("HEAD_REPO", self.code)

    def test_guard_tests_run_from_the_pr_head_with_no_credentials(self):
        self.assertIn("\n  goalpost-guard-tests:\n", self.code)
        self.assertIn("ref: ${{ github.event.pull_request.head.sha }}", self.code)
        self.assertIn("tests=.github/goalpost-guard/test_goalpost_guard.py\n", self.code)
        self.assertIn('python3 -I "$tests" -v', self.code)
        # A branch older than the guard has no tests at its head: one notice, not a red check.
        self.assertIn('if [[ ! -f "$tests" ]]; then', self.code)
        self.assertIn("NOT RUN", self.code)
        self.assertEqual(self.code.count("persist-credentials: false"), 2)
        self.assertEqual(self.code.count("timeout-minutes: 5"), 2)
        self.assertNotIn("continue-on-error", self.code)

    def test_advisory_and_bootstrap_statements_present(self):
        for text in (self.text, guard.__doc__):
            flat = " ".join(text.replace("#", " ").lower().split())
            self.assertIn("not a trust anchor", flat)
            self.assertIn("not scanned", flat)


if __name__ == "__main__":
    unittest.main()

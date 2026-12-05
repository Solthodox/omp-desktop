import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("make_git_fixture.py").resolve()


class GitPanelFixtureTest(unittest.TestCase):
    def setUp(self):
        self.git = shutil.which("git")
        self.assertIsNotNone(self.git, "the Git fixture tests require an installed Git")
        temporary = tempfile.TemporaryDirectory(prefix="panel test ")
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(temporary.name).resolve()
        home = self.tmp / "test home"
        home.mkdir()
        self.env = {"PATH": str(Path(self.git).parent), "HOME": str(home), "USERPROFILE": str(home),
                    "TMPDIR": str(home), "TEMP": str(home), "TMP": str(home),
                    "XDG_CONFIG_HOME": str(home), "GIT_CONFIG_GLOBAL": os.devnull,
                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_ATTR_NOSYSTEM": "1", "LC_ALL": "C"}
        if os.name == "nt":
            self.env["SystemRoot"] = os.environ["SystemRoot"]
        self.root = self.tmp / "panel fixture"
        self.main = self.root / "Primary project"
        self.side = self.root / "Linked project"
        self.plain = self.root / "Plain project"

    def fixture(self, *args, ok=True, **env):
        p = subprocess.run([sys.executable, "-B", SCRIPT, self.root, *args], cwd=self.tmp,
                           env={**self.env, **env}, capture_output=True, text=True)
        if ok:
            self.assertEqual(p.returncode, 0, p.stderr)
        else:
            self.assertNotEqual(p.returncode, 0)
        return p

    def run_git(self, cwd, *args):
        return subprocess.run([self.git, "--no-optional-locks", *args], cwd=cwd, env=self.env,
                              stdin=subprocess.DEVNULL, capture_output=True, check=True).stdout

    def test_separate_indexes_and_working_copies(self):
        self.fixture()
        status = ("status", "--porcelain=v1", "--untracked-files=all", "-z")
        # In -z format a staged rename is target NUL source NUL (no arrow or quoting).
        self.assertEqual(self.run_git(self.main, *status).split(b"\0"), [
            b"R  new-name.txt", b"old-name.txt", b" D removed.txt", b"MM split hunks.txt", b"?? untracked.txt", b"",
        ])
        self.assertEqual(self.run_git(self.side, *status), b"A  linked-only.txt\0")
        self.assertEqual(self.run_git(self.main, "branch", "--show-current").strip(), b"main")
        self.assertEqual(self.run_git(self.side, "branch", "--show-current").strip(), b"side")
        common = ("rev-parse", "--path-format=absolute", "--git-common-dir")
        self.assertEqual(self.run_git(self.side, *common), self.run_git(self.main, *common))
        file = "split hunks.txt"
        base = self.run_git(self.main, "show", f"HEAD:{file}")
        staged = self.run_git(self.main, "show", f":{file}")
        self.assertNotEqual(base, staged)
        self.assertEqual(base.replace(b"index: original", b"index: selected"), staged)
        working = (self.main / file).read_bytes()
        self.assertNotEqual(working, staged)
        self.assertEqual(staged.replace(b"working: original", b"working: pending"), working)
        self.assertEqual((self.side / file).read_bytes(), base)
        self.assertFalse((self.main / "linked-only.txt").exists())
        self.assertEqual(self.run_git(self.side, "show", ":linked-only.txt"), b"only staged on side\n")
        plain = subprocess.run([self.git, "rev-parse", "--git-dir"], cwd=self.plain,
                               env=self.env, capture_output=True)
        self.assertNotEqual(plain.returncode, 0)
        self.assertIn(b"not a git repository", plain.stderr)

    def test_read_only_baseline_with_dirty_stat_and_diff_drivers(self):
        created = self.fixture().stdout
        # Force stat differences even on files whose bytes still match the index.
        for path in (self.main / "new-name.txt", self.side / "linked-only.txt"):
            os.utime(path, (1600000000, 1600000000))
        self.run_git(self.main, "config", "diff.external", "false")
        self.run_git(self.main, "config", "diff.panel.textconv", "false")
        (self.main / ".git/info/attributes").parent.mkdir(exist_ok=True)
        (self.main / ".git/info/attributes").write_bytes(b"*.txt diff=panel\n")
        indexes = [cwd / os.fsdecode(self.run_git(cwd, "rev-parse", "--git-path", "index").strip())
                   for cwd in (self.main, self.side)]
        def snapshot():
            return [(p.read_bytes(), p.stat().st_mtime_ns) for p in indexes]
        before = snapshot()
        actual = self.fixture("--baseline").stdout
        self.assertEqual(before, snapshot())
        self.assertEqual(actual, created)
        primary, side = actual.split("[Linked project]")
        side, plain = side.split("[Plain project]")
        cached, unstaged = primary.split("$ git diff --no-ext-diff")
        self.assertIn("+index: selected\n", cached)
        self.assertNotIn("+working: pending", cached)
        self.assertIn("+working: pending\n", unstaged)
        self.assertNotIn("+index: selected", unstaged)
        self.assertNotIn("linked-only", primary)
        self.assertIn("+only staged on side\n", side)
        self.assertNotIn("pending", side)
        self.assertIn("(not a Git repository)", plain)

    def test_hostile_inherited_git_state_is_ignored(self):
        external = self.tmp / "other checkout"
        self.run_git(self.tmp, "init", "--template=", str(external))
        private = external / "sentinel"
        private.write_bytes(b"preserve other working tree\n")
        self.run_git(external, "add", "sentinel")
        index = external / ".git/index"
        before = index.read_bytes()
        hooks = self.tmp / "hooks"
        hooks.mkdir()
        hook = hooks / "pre-commit"
        hook.write_bytes(b"#!/bin/sh\nexit 92\n")
        hook.chmod(0o755)
        config = self.tmp / "outside.gitconfig"
        config.write_bytes(b"[commit]\n\tgpgsign = true\n[user]\n\tsigningKey = not-a-key\n")
        self.fixture(GIT_DIR=str(external / ".git"), GIT_WORK_TREE=str(external),
                     GIT_INDEX_FILE=str(index), GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_COUNT="1",
                     GIT_CONFIG_KEY_0="core.hooksPath", GIT_CONFIG_VALUE_0=str(hooks),
                     GIT_AUTHOR_NAME="Not the fixture", GIT_AUTHOR_DATE="invalid")
        self.assertEqual(self.run_git(self.main, "log", "-1", "--format=%an <%ae>").strip(),
                         b"Fixture Contributor <fixture@example.invalid>")
        self.assertEqual(index.read_bytes(), before)
        self.assertEqual(private.read_bytes(), b"preserve other working tree\n")
        self.assertEqual(self.run_git(external, "status", "--porcelain=v1", "-z"), b"A  sentinel\0")

    def test_no_overwrite_or_nested_projects(self):
        self.root.mkdir()
        self.fixture(ok=False)
        self.assertEqual(list(self.root.iterdir()), [])
        self.run_git(self.root, "init", "--template=")
        self.root /= "new project"
        self.fixture(ok=False)
        self.assertFalse(self.root.exists())

    def test_refuses_live_and_dangling_destination_links(self):
        target = self.tmp / "link target"
        try:
            self.root.symlink_to(target, target_is_directory=True)
        except OSError as exc:
            self.skipTest(f"directory symlinks unavailable: {exc}")
        self.fixture(ok=False)
        self.assertTrue(self.root.is_symlink())
        self.assertFalse(target.exists())
        target.mkdir()
        self.fixture(ok=False)
        self.assertTrue(self.root.is_symlink())
        self.assertEqual(list(target.iterdir()), [])

    def test_copied_worktree_pointer_cannot_mix_fixtures(self):
        self.fixture()
        original = self.root
        self.root = self.tmp / "copied fixture"
        shutil.copytree(original, self.root)
        self.assertIn("does not belong to this fixture", self.fixture("--baseline", ok=False).stderr)

    def test_moved_worktree_restored_at_old_path_is_not_live(self):
        self.fixture()
        moved = self.tmp / "moved worktree"
        self.run_git(self.main, "worktree", "move", str(self.side), str(moved))
        shutil.copytree(moved, self.side)
        (self.side / "linked-only.txt").write_bytes(b"stale copy\n")
        admin = Path(os.fsdecode(self.run_git(moved, "rev-parse", "--absolute-git-dir").rstrip(b"\r\n")))
        files = (admin / "gitdir", admin / "index", self.main / ".git/index", moved / "linked-only.txt",
                 self.side / ".git", self.side / "linked-only.txt")
        before = [path.read_bytes() for path in files]
        result = self.fixture("--baseline", ok=False)
        self.assertEqual(result.stdout, "")
        self.assertIn("does not belong to this fixture", result.stderr)
        self.assertEqual([path.read_bytes() for path in files], before)

    def test_repository_initialized_at_fixture_root(self):
        for mode in ("normal", "bare"):
            with self.subTest(mode=mode):
                self.root = self.tmp / mode
                self.fixture()
                args = ("--bare",) if mode == "bare" else ()
                self.run_git(self.root, "init", "--template=", *args)
                repo = self.root if mode == "bare" else self.root / ".git"
                files = (repo / "HEAD", repo / "config", self.root / "Primary project/.git/index",
                         self.root / "Plain project/plain-only.txt")
                before = [path.read_bytes() for path in files]
                result = self.fixture("--baseline", ok=False)
                self.assertEqual(result.stdout, "")
                self.assertIn("outside Git repositories", result.stderr)
                self.assertEqual([path.read_bytes() for path in files], before)

    def test_missing_git_fails_without_creating_destination(self):
        self.assertIn("Git was not found", self.fixture(ok=False, PATH=str(self.tmp)).stderr)
        self.assertFalse(self.root.exists())


if __name__ == "__main__":
    unittest.main()

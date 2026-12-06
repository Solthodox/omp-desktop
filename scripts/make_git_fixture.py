"""Create or inspect a disposable desktop-git-panel comparison fixture."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


PRIMARY = "Primary project"
LINKED = "Linked project"
PLAIN = "Plain project"
PANEL_LAYOUT = (PRIMARY, LINKED, PLAIN)
WORKSPACE_LAYOUT = ("north/app", LINKED, "south/app")
STATUS = ("status", "--porcelain=v1", "--untracked-files=all")
DIFF = ("--no-ext-diff", "--no-textconv", "--no-color", "--")


class Git:
    def __init__(self, executable: str, home: str, root: Path):
        self.argv = (executable, "--no-pager", "--no-optional-locks",
                     "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false",
                     "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false",
                     "-c", "diff.autoRefreshIndex=false", "-c", "maintenance.auto=false")
        self.env = {
            "PATH": str(Path(executable).parent), "HOME": home, "USERPROFILE": home,
            "XDG_CONFIG_HOME": home, "APPDATA": home, "LOCALAPPDATA": home,
            "TMPDIR": home, "TEMP": home, "TMP": home, "LC_ALL": "C",
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_ATTR_NOSYSTEM": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_TERMINAL_PROMPT": "0",
            "GIT_CEILING_DIRECTORIES": str(root),
            "GIT_AUTHOR_NAME": "Fixture Contributor", "GIT_COMMITTER_NAME": "Fixture Contributor",
            "GIT_AUTHOR_EMAIL": "fixture@example.invalid", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
            "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z",
        }
        if os.name == "nt":
            self.env["SystemRoot"] = os.environ["SystemRoot"]

    def run(self, cwd: Path, *args: str, nonrepo: bool = False) -> str:
        p = subprocess.run((*self.argv, *args), cwd=cwd, env=self.env, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        if nonrepo and p.returncode == 128 and p.stderr.startswith("fatal: not a git repository"):
            return "(not a Git repository)\n"
        if p.returncode or nonrepo:
            raise ValueError(f"{cwd.name}: git {args[0]} returned {p.returncode}: "
                             f"{p.stderr.strip() or 'expected a non-repository'}")
        return p.stdout


def create(root: Path, git: Git, layout: tuple[str, str, str]) -> None:
    # mkdir is the exclusive claim. Do not resolve the final component or reuse an empty directory.
    root.mkdir(mode=0o700)
    primary, linked, plain = (root / name for name in layout)
    primary.mkdir(parents=True)
    plain.mkdir(parents=True)
    (plain / "plain-only.txt").write_bytes(b"no Git project here\n")
    git.run(primary, "init", "--initial-branch=main", "--template=")
    file = primary / "split hunks.txt"
    gap = b"".join(f"context {n}\n".encode("ascii") for n in range(1, 11))
    base = b"index: original\n" + gap + b"working: original\n"
    file.write_bytes(base)
    (primary / "old-name.txt").write_bytes(b"rename me unchanged\n")
    (primary / "removed.txt").write_bytes(b"deleted from the working tree only\n")
    git.run(primary, "add", "--", ".")
    git.run(primary, "commit", "-m", "Synthetic panel baseline")
    git.run(primary, "worktree", "add", "-b", "side", str(linked))

    staged = base.replace(b"index: original", b"index: selected")
    file.write_bytes(staged)
    git.run(primary, "add", "--", file.name)
    file.write_bytes(staged.replace(b"working: original", b"working: pending"))
    git.run(primary, "mv", "--", "old-name.txt", "new-name.txt")
    (primary / "removed.txt").unlink()
    (primary / "untracked.txt").write_bytes(b"untracked, not a diff entry\n")
    (linked / "linked-only.txt").write_bytes(b"only staged on side\n")
    git.run(linked, "add", "--", "linked-only.txt")


def baseline(root: Path, git: Git, layout: tuple[str, str, str]) -> None:
    primary, linked, plain = (root / name for name in layout)
    for path in (root, primary.parent, plain.parent, primary, linked, plain, primary / ".git"):
        if path.is_symlink() or not path.is_dir():
            raise ValueError(f"expected a fixture directory: {path.name}")
    pointer = linked / ".git"
    if pointer.is_symlink() or not pointer.is_file():
        raise ValueError("expected the fixture's linked worktree")
    prefix = b"gitdir: "
    target = pointer.read_bytes().rstrip(b"\r\n")
    if not target.startswith(prefix):
        raise ValueError("expected a gitdir pointer for the fixture's linked worktree")
    admin = (pointer.parent / os.fsdecode(target[len(prefix):])).resolve(strict=True)
    if admin.parent != primary / ".git" / "worktrees":
        raise ValueError("linked worktree does not belong to this fixture; inspect it in place")
    backlink = (admin / "gitdir").read_bytes().rstrip(b"\r\n")
    if (admin / os.fsdecode(backlink)).resolve(strict=True) != pointer:
        raise ValueError("linked worktree does not belong to this fixture; inspect it in place")
    if os.path.lexists(plain / ".git"):
        raise ValueError("Plain project is no longer a non-repository")
    for name in layout:
        print(f"[{name}]")
        for command in (STATUS, ("diff", "--cached", *DIFF), ("diff", *DIFF)):
            print("$ git", *command)
            print(git.run(root / name, *command, nonrepo=root / name == plain), end="")
            if root / name == plain:
                break


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="new directory outside any repository (existing parent)")
    parser.add_argument("--baseline", action="store_true", help="only inspect this previously generated fixture")
    parser.add_argument("--workspace-layout", action="store_true", help="use north/app and south/app project paths")
    args = parser.parse_args()
    layout = WORKSPACE_LAYOUT if args.workspace_layout else PANEL_LAYOUT
    executable = shutil.which("git")
    if not executable:
        parser.exit(1, "error: Git was not found on PATH\n")
    try:
        root = args.destination.parent.resolve(strict=True) / args.destination.name
        for parent in (root, *root.parents) if args.baseline else root.parents:
            if (os.path.lexists(parent / ".git") or
                    ((parent / "HEAD").is_file() and (parent / "objects").is_dir() and (parent / "refs").is_dir())):
                raise ValueError("choose a destination outside Git repositories so Plain project is not in a worktree")
        with tempfile.TemporaryDirectory(prefix="git-panel-home-") as home:
            git = Git(os.path.abspath(executable), home, root)
            if not args.baseline:
                create(root, git, layout)
            baseline(root, git, layout)
    except (OSError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

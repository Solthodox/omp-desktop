"""Create a new disposable OMP home with three identifiable v3 session journals.

Format baseline: oh-my-pi 19.4.4, cb67fc9fe65eda84e9c237e872c14e61d941cfcc.
See docs/session.md (leaf on reload), session-title-slot.ts, blob-store.ts,
session-paths.ts and src/export/html/index.ts in the pinned coding-agent package.
"""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

# Original RGBA PNGs: amber/transparent (32x16) and blue/green (16x32).
PICTURES = (
    ("iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAYAAAB3AH1ZAAAAJUlEQVR4nGP4v4rhPyWYgVIw6oBRB4w6YNQBow4YdcCoAwbaAQBCtagfBduU4gAAAABJRU5ErkJggg==", 32, 16),
    ("iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAAAJUlEQVR4nGNgCPj/Hy++U4EfjxowasCoAaMGjBowasCoAcPNAAC/haE92mu6HgAAAABJRU5ErkJggg==", 16, 32),
)
STAMP = "2026-01-01T00:00:00.000Z"
CALL_ID = "fixture-image-1"


def json_line(obj):
    return (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")


def message(entry_id, parent, role, text, *blocks, **fields):
    content = [{"type": "text", "text": text}, *blocks]
    msg = {"role": role, "timestamp": 1767225600000, "content": content, **fields}
    if role == "assistant":
        # Historical display metadata only. No configured model or provider account.
        msg.update(api="openai-completions", provider="openai", model="fixture-model",
                   stopReason="toolUse" if blocks else "stop",
                   usage={"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
                          "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}})
    return {"type": "message", "id": entry_id, "parentId": parent, "timestamp": STAMP, "message": msg}


def make_fixture(root):
    root = root.absolute()
    # Never resolve the final component before exclusive mkdir, even a dangling link.
    if ".." in root.parts or root.parent.resolve(strict=True) != root.parent:
        raise ValueError("use a physical existing parent path without symlinks or '..'")
    root.mkdir(mode=0o700)
    home = root / "home"
    agent = home / ".omp" / "agent"
    blobs = agent / "blobs"
    blobs.mkdir(parents=True)
    attachments = []
    images = []
    for encoded, width, height in PICTURES:
        data = base64.b64decode(encoded, validate=True)
        digest = hashlib.sha256(data).hexdigest()
        path = blobs / digest
        path.write_bytes(data)
        images.append({"type": "image", "data": f"blob:sha256:{digest}", "mimeType": "image/png"})
        attachments.append({"sha256": digest, "file": path.relative_to(root).as_posix(),
                            "mimeType": "image/png", "width": width, "height": height})

    left = [
        message("a0000001", None, "user", "North input: amber and transparent.", images[0]),
        message("a0000002", "a0000001", "assistant", "North alternate: leave the image unchanged."),
        message("a0000003", "a0000001", "assistant", "North active: draw blue and green.",
                {"type": "toolCall", "name": "generate_image", "id": CALL_ID,
                 "arguments": {"prompt": "Draw blue and green stripes."}}),
        message("a0000004", "a0000003", "toolResult", "Synthetic blue/green result.", images[1],
                toolCallId=CALL_ID, toolName="generate_image", isError=False),
        message("a0000005", "a0000004", "assistant", "North answer: portrait stripes."),
    ]
    right = [message("b0000001", None, "user", "A filename in text only: stripes.png"),
             message("b0000002", "b0000001", "assistant", "South answer: no picture was attached.")]
    other = [message("c0000001", None, "user", "Which project is this?"),
             message("c0000002", "c0000001", "assistant", "North second thread.")]
    sessions = []
    for n, (area, title, entries) in enumerate((("north", "Stripe study", left), ("south", "Stripe study", right),
                                                ("north", "Project notes", other)), start=1):
        cwd = home / area / "app"
        cwd.mkdir(parents=True, exist_ok=True)
        sid = f"019b76da-a800-7000-8000-{n:012x}"
        bucket = agent / "sessions" / f"-{area}-app"  # cwd relative to fixture HOME; TMPDIR is separate
        bucket.mkdir(parents=True, exist_ok=True)
        journal = bucket / f"2026-01-01T00-00-00-000Z_{sid}.jsonl"
        slot = {"type": "title", "v": 1, "title": title, "source": "user", "updatedAt": STAMP, "pad": ""}
        slot["pad"] = " " * (256 - len(json_line(slot)))
        header = {"type": "session", "version": 3, "id": sid, "timestamp": STAMP, "cwd": str(cwd)}
        journal.write_bytes(b"".join(map(json_line, (slot, header, *entries))))
        sessions.append({"id": sid, "cwd": str(cwd), "journal": journal.relative_to(root).as_posix(), "title": title,
                         "leaf": entries[-1]["id"], "messages": {e["id"]: e["message"]["content"][0]["text"] for e in entries}})
    # Expectations for contributors, not additional OMP state or a desktop storage schema.
    sessions[0]["branches"] = [["a0000001", "a0000002"], ["a0000001", "a0000003", "a0000004", "a0000005"]]
    for attachment, entry in zip(attachments, ("a0000001", "a0000004")):
        attachment.update(session=sessions[0]["id"], entry=entry)
    manifest = {"sessions": sessions, "attachments": attachments}
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def omp_command(selected=None):
    if selected is not None and not Path(selected).is_absolute():
        raise ValueError("--omp requires an absolute executable path")
    binary = selected if selected is not None else shutil.which("omp")
    if not binary or (os.name == "nt" and Path(binary).suffix.lower() != ".exe"):
        raise ValueError("--check-omp requires an installed omp executable on PATH")
    entry = Path(binary).resolve(strict=True)
    if os.name != "nt":
        # OMP's package entry point uses env bun; the export child must not inherit shell PATH.
        with entry.open("rb") as stream:
            if stream.readline(64).rstrip(b"\r\n") == b"#!/usr/bin/env bun":
                bun = shutil.which("bun")
                if not bun:
                    raise ValueError("the installed omp launcher requires bun on PATH")
                return (Path(bun).resolve(strict=True), entry)
    return (entry,)


def check_cli(root, manifest, omp):
    # --export uses SessionManager.open, NOT a passive preview. Open disposable copies.
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        scratch = Path(tmp)
        home = scratch / "home"
        agent = home / ".omp" / "agent"
        shutil.copytree(root / "home" / ".omp" / "agent", agent)
        temp = scratch / "tmp"
        temp.mkdir(mode=0o700)
        env = {"PATH": os.defpath, "HOME": str(home), "USERPROFILE": str(home), "TMPDIR": str(temp),
               "TEMP": str(temp), "TMP": str(temp), "PI_CODING_AGENT_DIR": str(agent),
               "PI_TEST_RUNTIME": "1", "CI": "true", "APPDATA": str(home / "roaming"),
               "LOCALAPPDATA": str(home / "local"), "XDG_RUNTIME_DIR": str(temp)}
        for category in ("CONFIG", "DATA", "STATE", "CACHE"):
            env[f"XDG_{category}_HOME"] = str(home / category.lower())
        if os.name == "nt":
            env["SystemRoot"] = os.environ["SystemRoot"]

        def run(*args):
            result = subprocess.run([*omp, *args], cwd=scratch, env=env, stdin=subprocess.DEVNULL,
                                    capture_output=True, encoding="utf-8", timeout=30)
            if result.returncode:
                raise ValueError(f"omp {args[0]} exited {result.returncode}: {result.stderr.strip()}")
            return result.stdout.strip()

        version = run("--version")
        for s in manifest["sessions"]:
            journal = scratch / s["journal"]
            outfile = scratch / "export.html"
            run("--export", str(journal), str(outfile))
            # Only read the pinned export's embedded base64 JSON; never open the viewer or fetch its scripts.
            match = re.search(r'<script\b[^>]*\bid="session-data"[^>]*>([^<]*)</script>', outfile.read_text(encoding="utf-8"))
            if not match:
                raise ValueError("OMP export did not contain #session-data")
            data = json.loads(base64.b64decode(match[1].strip(), validate=True))
            outfile.unlink()
            header = data["header"]
            if any(header[k] != s[k] for k in ("id", "cwd", "title")) or data["leafId"] != s["leaf"]:
                raise ValueError(f"OMP export identity/title/cwd/leaf mismatch for {s['id']}")
            expected = [json.loads(line) for line in (root / s["journal"]).read_bytes().splitlines()[2:]]
            for e in expected:
                for block in e["message"]["content"]:
                    if block["type"] == "image":
                        digest = block["data"].removeprefix("blob:sha256:")
                        raw = (root / "home" / ".omp" / "agent" / "blobs" / digest).read_bytes()
                        if hashlib.sha256(raw).hexdigest() != digest:
                            raise ValueError(f"corrupt fixture blob {digest}")
                        block["data"] = base64.b64encode(raw).decode("ascii")
            if data["entries"] != expected:
                raise ValueError(f"OMP export changed branch, messages or hydrated image bytes for {s['id']}")
    print(f"{version}: exported 3 sessions; IDs, titles, recorded cwds, leaves, both branches and 2 hydrated PNGs match")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="new directory in an existing physical directory")
    parser.add_argument("--check-omp", action="store_true", help="also verify using the installed omp's local HTML export")
    parser.add_argument("--omp", type=Path, help="verify exports using this exact absolute OMP executable")
    args = parser.parse_args()
    try:
        root = args.directory.absolute()
        if args.check_omp or args.omp:
            omp = omp_command(args.omp)
        manifest = make_fixture(root)
        print("Created manifest.json in the requested fixture directory.")
        if args.check_omp or args.omp:
            check_cli(root, manifest, omp)
    except (ValueError, OSError, KeyError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"session fixture: {error}\n")


if __name__ == "__main__":
    main()

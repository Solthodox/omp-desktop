"""Create or inspect a disposable selected-project file-preview fixture."""

import argparse
import hashlib
from pathlib import Path
import struct
import sys
import zlib


def chunk(kind: bytes, data: bytes) -> bytes:
    payload = kind + data
    return struct.pack(">I", len(data)) + payload + struct.pack(">I", zlib.crc32(payload))


def png(left: tuple[int, ...], right: tuple[int, ...]) -> bytes:
    pixels = b"\x00" + bytes(left) + bytes(right)
    header = struct.pack(">IIBBBBB", 2, 1, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b"")


def create(root: Path) -> None:
    root.mkdir(mode=0o700)
    (root / "outside.txt").write_text("OUTSIDE-PROJECT-SENTINEL\n")
    for project, marker, pixels in (
        ("North project", "NORTH-FILE-MARKER", ((255, 0, 0, 255), (0, 255, 0, 0))),
        ("South project", "SOUTH-FILE-MARKER", ((0, 0, 255, 255), (255, 255, 0, 255))),
    ):
        nested = root / project / "nested"
        nested.mkdir(parents=True)
        (nested / "guide.txt").write_text(f"{marker}\n<script>NOT-EXECUTED</script>\n")
        (nested / "tile.png").write_bytes(png(*pixels))
    north = root / "North project" / "nested"
    (north / "binary.bin").write_bytes(b"\x00\xff\x01")
    (north / "escape-link").symlink_to(root / "outside.txt")


def report(root: Path) -> None:
    expected = [root / "outside.txt"]
    for project in ("North project", "South project"):
        expected += [root / project / "nested" / "guide.txt", root / project / "nested" / "tile.png"]
    expected += [root / "North project" / "nested" / "binary.bin"]
    link = root / "North project" / "nested" / "escape-link"
    if not link.is_symlink() or link.resolve(strict=True) != root / "outside.txt":
        raise ValueError("the outside-project symlink is missing or changed")
    for file in expected:
        if file.is_symlink() or not file.is_file():
            raise ValueError(f"fixture file missing or replaced: {file.name}")
        data = file.read_bytes()
        print(f"{file.relative_to(root)}  sha256={hashlib.sha256(data).hexdigest()}")
    print("Expected: North guide has NORTH-FILE-MARKER, South guide has SOUTH-FILE-MARKER")
    print("North tile: 2x1 red/transparent-green; South tile: 2x1 blue/yellow")
    print("North binary unsupported; escape-link refused; outside.txt remains inaccessible from North")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="new fixture directory (parent must exist)")
    parser.add_argument("--baseline", action="store_true", help="inspect a previously created fixture without writes")
    args = parser.parse_args()
    try:
        root = args.destination.parent.resolve(strict=True) / args.destination.name
        if not args.baseline:
            create(root)
        report(root)
    except (OSError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

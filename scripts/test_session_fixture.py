import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

from make_session_fixture import check_cli, make_fixture, omp_command


SCRIPT = Path(__file__).with_name("make_session_fixture.py")


class SessionFixture(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.parent = Path(scratch.name).resolve()
        self.root = self.parent / "session corpus"

    def generate(self):
        make_fixture(self.root)
        return json.loads((self.root / "manifest.json").read_text(encoding="utf-8"))

    def records(self, session):
        lines = (self.root / session["journal"]).read_bytes().splitlines(keepends=True)
        self.assertEqual(len(lines[0]), 256)
        slot, header, *entries = map(json.loads, lines)
        self.assertEqual((slot["type"], slot["source"], slot["title"]), ("title", "user", session["title"]))
        self.assertEqual((header["type"], header["version"], header["id"], header["cwd"]),
                         ("session", 3, session["id"], session["cwd"]))
        return entries

    def test_groups_by_recorded_cwd_and_keeps_both_branches(self):
        sessions = self.generate()["sessions"]
        self.assertEqual(len({s['id'] for s in sessions}), 3)
        threads = {}
        for s in sessions:
            cwd = Path(s["cwd"])
            self.assertEqual(cwd.name, "app")
            self.assertTrue(cwd.is_dir())
            entries = self.records(s)
            threads[cwd.relative_to(self.root / "home").as_posix(), s["title"]] = entries
            self.assertEqual(entries[-1]["id"], s["leaf"])
            self.assertEqual({e['id']: e['message']['content'][0]['text'] for e in entries}, s['messages'])
        self.assertEqual(threads.keys(), {("north/app", "Stripe study"), ("north/app", "Project notes"),
                                          ("south/app", "Stripe study")})
        entries = threads["north/app", "Stripe study"]
        by_id = {e["id"]: e for e in entries}
        self.assertEqual(len(by_id), len(entries))
        leaves = set(by_id) - {e["parentId"] for e in entries}
        self.assertEqual(leaves, {"a0000002", "a0000005"})
        for leaf, expected in (("a0000002", ["a0000001", "a0000002"]),
                               (entries[-1]["id"], ["a0000001", "a0000003", "a0000004", "a0000005"])):
            path = []
            while leaf is not None:
                self.assertNotIn(leaf, path)
                path.append(leaf)
                leaf = by_id[leaf]["parentId"]
            self.assertEqual(path[::-1], expected)
        south = threads["south/app", "Stripe study"]
        self.assertIn("stripes.png", south[0]["message"]["content"][0]["text"])
        self.assertTrue(all(b["type"] == "text" for e in south for b in e["message"]["content"]))
        self.assertNotEqual(south[-1]['message']['content'], entries[-1]['message']['content'])

    def test_hydratable_input_and_output_have_different_pixels(self):
        m = self.generate()
        session = next(s for s in m["sessions"] if s["cwd"].endswith(str(Path("north/app"))) and s["title"] == "Stripe study")
        messages = {e["id"]: e["message"] for e in self.records(session)}
        call = next(b for b in messages["a0000003"]["content"] if b["type"] == "toolCall")
        result = messages["a0000004"]
        self.assertEqual((call['name'], call['id']), (result['toolName'], result['toolCallId']))
        want = {"a0000001": ("user", 32, 16, b'\xff\xaa\x00\xff', b'\x00\x00\x00\x00'),
                "a0000004": ("toolResult", 16, 32, b'\x00\x50\xff\xff', b'\x00\xdc\x78\xff')}
        self.assertCountEqual((a['entry'] for a in m['attachments']), want.keys())
        for a in m["attachments"]:
            role, w, h, left, right = want[a['entry']]
            self.assertEqual((a['session'], messages[a['entry']]['role']), (session['id'], role))
            block, = [b for b in messages[a['entry']]['content'] if b['type'] == 'image']
            blob = self.root / a['file']
            data = blob.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            self.assertEqual(blob, self.root / 'home/.omp/agent/blobs' / digest)
            self.assertEqual((a['sha256'], block['data'], block['mimeType']), (digest, f'blob:sha256:{digest}', 'image/png'))
            # Independently read the PNG chunks, not the filename, manifest dimensions or embedded base64.
            self.assertEqual(data[:8], b'\x89PNG\r\n\x1a\n')
            pos = 8
            chunks = {}
            while pos < len(data):
                n, label = struct.unpack_from('>I4s', data, pos)
                body = data[pos + 8:pos + 8 + n]
                self.assertEqual(zlib.crc32(label + body), struct.unpack_from('>I', data, pos + 8 + n)[0])
                chunks[label] = body
                pos += n + 12
            self.assertEqual(struct.unpack('>IIBBBBB', chunks[b'IHDR']), (w, h, 8, 6, 0, 0, 0))
            self.assertEqual((a['width'], a['height']), (w, h))
            self.assertEqual(zlib.decompress(chunks[b'IDAT']), (b'\x00' + left * (w // 2) + right * (w // 2)) * h)
            self.assertEqual(chunks[b'IEND'], b'')

    def test_rejects_existing_output_without_writing(self):
        self.root.mkdir()
        marker = self.root / 'manifest.json'
        marker.write_bytes(b'my existing file')
        with self.assertRaises(FileExistsError):
            make_fixture(self.root)
        self.assertEqual(list(self.root.iterdir()), [marker])
        self.assertEqual(marker.read_bytes(), b'my existing file')

    def test_rejects_symlinks_including_dangling_output(self):
        external = self.parent / 'elsewhere'
        try:
            self.root.symlink_to(external, target_is_directory=True)
        except OSError as exc:
            self.skipTest(f'directory symlinks unavailable: {exc}')
        with self.assertRaises(FileExistsError):
            make_fixture(self.root)
        self.assertFalse(external.exists())
        external.mkdir()
        with self.assertRaises(FileExistsError):
            make_fixture(self.root)
        with self.assertRaises(ValueError):
            make_fixture(self.root / 'new')
        self.assertEqual(list(external.iterdir()), [])

    @unittest.skipIf(os.name == "nt", "POSIX package launcher")
    def test_package_launcher_can_run_with_an_isolated_child_path(self):
        tools = self.parent / "custom bin"
        tools.mkdir()
        entry = tools / "omp"
        entry.write_text("#!/usr/bin/env bun\nimport sys\nprint(sys.argv[1])\n", encoding="utf-8")
        entry.chmod(0o700)
        # Use a real interpreter under the expected name; this tests launching, not OMP semantics.
        (tools / "bun").symlink_to(sys.executable)
        with patch.dict(os.environ, {"PATH": str(tools)}):
            command = omp_command()
        result = subprocess.check_output([*command, "argument with spaces"], cwd=self.parent,
                                         env={"PATH": "", "HOME": str(self.parent)}, text=True)
        self.assertEqual(result.strip(), "argument with spaces")
        (tools / "bun").unlink()
        error = subprocess.run([sys.executable, "-B", SCRIPT, "--check-omp", self.root],
                               env={**os.environ, "PATH": str(tools)}, capture_output=True, text=True)
        self.assertNotEqual(error.returncode, 0)
        self.assertIn("requires bun on PATH", error.stderr)
        self.assertFalse(self.root.exists())

    def test_explicit_oracle_never_substitutes_path_candidate(self):
        selected = Path(sys.executable).resolve()
        with patch("shutil.which", side_effect=AssertionError("unexpected PATH search")):
            self.assertEqual(omp_command(selected), (selected,))
            with self.assertRaisesRegex(ValueError, "absolute"):
                omp_command("omp")
            with self.assertRaises(FileNotFoundError):
                omp_command(self.parent / "missing")

    def test_unsupported_launcher_skips_only_the_optional_integration(self):
        tools = self.parent / "shim-only"
        tools.mkdir()
        (tools / "omp.cmd").write_text("@exit /b 99\n", encoding="ascii")
        p = subprocess.run([sys.executable, "-B", __file__, "-v",
                            "SessionFixture.test_installed_omp_exports_tree_and_hydrates_images"],
                           env={**os.environ, "PATH": str(tools), "PATHEXT": ".EXE;.CMD"},
                           capture_output=True, text=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("skipped=1", p.stderr)

    def test_installed_omp_exports_tree_and_hydrates_images(self):
        try:
            command = omp_command()
        except ValueError as error:
            self.skipTest(str(error))
        root = self.parent / "mā session corpus"
        manifest = make_fixture(root)
        # The CLI emits UTF-8 even on a host using a different text code page.
        with patch("locale.getpreferredencoding", return_value="cp1252"), \
             patch("locale.getencoding", return_value="cp1252", create=True):
            check_cli(root, manifest, command)


if __name__ == '__main__':
    unittest.main()

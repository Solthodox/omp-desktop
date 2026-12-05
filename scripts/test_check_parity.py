"""Black-box tests for the contributor gate; no desktop, Git, or network needed."""

from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


CHECKER = Path(__file__).with_name('check_parity.py').resolve()
ROW = ('| shared-config | Project settings | [source](https://example.org/source) | '
       'Not working | Change a setting and read the new value. | Open settings and inspect the value. | — |')
MAPPING = '- [Settings](https://omp.sh/docs/settings) — `shared-config`'
README = f'''# Fixture
[Guide](guide.md#heading) and [overview](#fixture).
<!-- parity:start -->
### Settings
| ID | Capability and scope | Source | Desktop status | Scripted acceptance | Human acceptance | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
{ROW}
<!-- parity:end -->
<!-- docs:start -->
### Configuration
{MAPPING}
<!-- docs:end -->
'''
PROOF = '[Script](https://example.org/run) [Human](guide.md#report)'
WORKING = README.replace('Not working', 'Working').replace('— |', PROOF + ' |')
XML = '''<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://omp.sh/</loc></url><url><loc>https://omp.sh/docs/settings/</loc></url>
<url><loc>https://omp.sh/docs-other</loc></url></urlset>'''


class ParityGate(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / 'guide.md').write_text('# Guide\n', encoding='utf-8')

    def run_gate(self, document, *args, stdin=None):
        fixture = self.root / 'README.md'
        fixture.write_text(document, encoding='utf-8')
        return subprocess.run([sys.executable, '-B', str(CHECKER), str(fixture), *args],
                              input=stdin, capture_output=True, text=True, cwd=self.root)

    def reject(self, document, message):
        result = self.run_gate(document)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(message, result.stderr)
        self.assertIn('README.md:', result.stderr)

    def test_planned_row_and_literal_markdown_examples(self):
        examples = '''Example: ``type `[not a link](absent)` here``.
~~~~markdown
<!-- parity:start -->
[not a link](absent)
~~~~
'''
        result = self.run_gate(examples + README, '--sitemap', '-', stdin=XML)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('1 distinct features; 0 Working; 1 Not working; 1 docs pages', result.stdout)

    def test_working_requires_both_proofs(self):
        result = self.run_gate(WORKING)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('1 Working; 0 Not working', result.stdout)
        for label, proof in zip(('Script', 'Human'), PROOF.split()):
            with self.subTest(label=label):
                self.reject(WORKING.replace(proof, '`' + proof + '`'), f'missing {label} evidence')

    def test_issue_draft_uses_the_selected_row_and_current_pin(self):
        pin = 'https://github.com/can1357/oh-my-pi/blob/' + 'a' * 40 + '/packages/coding-agent/package.json'
        baseline = f'[Oh My Pi 20.1.0]({pin})'
        other = ROW.replace('shared-config', 'other-feature').replace('Project settings', 'Unrelated behavior')
        old = baseline.replace('20.1.0', '19.0.0').replace('a' * 40, 'b' * 40)
        declared = 'The feature baseline is '
        history = f'\nFormer baseline: {old}\n<!-- Historical note:\n{declared}{old}\n-->\n'
        example = f'~~~markdown\n{declared}{old}\n~~~~\n'
        result = self.run_gate(declared + baseline + '\n' + README.replace(ROW, other + '\n' + ROW)
                               + history + example, '--issue', 'shared-config')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(baseline, result.stdout)
        self.assertNotIn(old, result.stdout)
        self.assertIn('## Behavior and scope\nProject settings', result.stdout)
        self.assertIn('[source](https://example.org/source)', result.stdout)
        self.assertIn('## Scripted acceptance\nChange a setting and read the new value.', result.stdout)
        self.assertIn('## Human acceptance\nOpen settings and inspect the value.', result.stdout)
        self.assertNotIn('Unrelated behavior', result.stdout)
        self.assertNotIn('distinct features', result.stdout)

    def test_issue_mode_never_emits_an_invalid_or_partial_draft(self):
        pin = 'https://github.com/can1357/oh-my-pi/blob/' + 'b' * 40 + '/packages/coding-agent/package.json'
        declaration = f'The feature baseline is [Oh My Pi 20.2.0]({pin})\n'
        document = declaration + README
        for doc, key, expected in (
            (document, 'absent', 'unknown parity ID'),
            (README, 'shared-config', 'pinned Oh My Pi'),
            (document + declaration, 'shared-config', 'duplicate feature baseline declaration'),
            (document.replace('package.json)', 'package.json.old)'), 'shared-config', 'pinned Oh My Pi'),
            (document.replace(MAPPING, MAPPING + '\n' + MAPPING), 'shared-config', 'duplicate docs page'),
        ):
            with self.subTest(expected=expected):
                result = self.run_gate(doc, '--issue', key)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, '')
                self.assertIn(expected, result.stderr)

    def test_bad_rows_and_sections(self):
        for old, new, diagnostic in [
            (ROW, ROW + '\n' + ROW, 'duplicate ID'),
            (ROW, 'misplaced non-table line', 'expected a pipe-delimited'),
            (ROW, ROW + ' extra |', 'expected 7 columns'),
            (ROW, ROW + '\n\n### New section\n' + ROW.replace('shared-config', 'new-feature'),
             'header and separator before data'),
            (ROW, ROW.replace('shared-config', '`shared-config`'), 'invalid parity ID'),
            (ROW, ROW.replace('Project settings', ''), 'empty capability'),
            (ROW, ROW.replace('Not working', 'Ready'), 'invalid desktop status'),
            (ROW, ROW.replace('Change a setting and read the new value.', ''), 'empty scripted acceptance'),
            (ROW, ROW.replace('Open settings and inspect the value.', ''), 'empty human acceptance'),
            (ROW, ROW.replace('[source](https://example.org/source)', 'https://example.org/source'), 'source needs'),
            (ROW, '', 'empty parity ledger'),
            (MAPPING, MAPPING + '\n' + MAPPING, 'duplicate docs page'),
            (MAPPING, MAPPING.replace('`shared-config`', '`not-in-ledger`'), 'unknown ID'),
            (MAPPING, MAPPING.replace(' — `shared-config`', ''), 'expected a canonical docs link'),
            ('<!-- docs:end -->', '', 'missing <!-- docs:end -->'),
            ('<!-- parity:start -->', '<!-- parity:start -->\n<!-- parity:start -->', 'duplicate <!-- parity:start -->'),
        ]:
            with self.subTest(new=new):
                self.reject(README.replace(old, new), diagnostic)

    def test_missing_or_nonportable_local_destinations(self):
        refs = self.root / 'references'
        refs.mkdir()
        (refs / 'file').touch()
        (self.root / '.git').mkdir()
        (self.root / '.git/config').touch()
        for target, error in [('references/file', 'depends on references'), ('.git/config', 'Git metadata'),
                              ('../outside', 'outside project'),
                              ('%2e%2e/outside', 'outside project'), ('not-here#part', 'missing local link')]:
            with self.subTest(target=target):
                self.reject(README + f'[Guide]({target})\n', error)

    def test_symlink_cannot_escape_project(self):
        with TemporaryDirectory() as external:
            try:
                (self.root / 'outside').symlink_to(external, target_is_directory=True)
            except OSError as error:
                self.skipTest(f'symlink creation unavailable: {error}')
            self.reject(README + '[link](outside)\n', 'outside project')

    def test_same_count_different_sitemap(self):
        sitemap = self.root / 'sitemap.xml'
        sitemap.write_text(XML.replace('docs/settings/', 'docs/plan'), encoding='utf-8')
        result = self.run_gate(README, '--sitemap', str(sitemap))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('missing docs page from sitemap: https://omp.sh/docs/plan', result.stderr)
        self.assertIn('extra docs page not in sitemap: https://omp.sh/docs/settings', result.stderr)


if __name__ == '__main__':
    unittest.main()

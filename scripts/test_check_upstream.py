import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from check_upstream import SRC, audit, source_catalogs


def array(symbol, body):
    return f'const {symbol} = [\n{body}\n];\n'


def block(title, body):
    return f'<details><summary>{title} — members</summary>\n\n{body}\n\n</details>\n'


FILES = {
    SRC + 'cli-commands.ts': array('commands', '\t{\n\t\tname: "launch",\n\t},'),
    SRC + 'slash-commands/builtin-registry.ts': array('BUILTIN_SLASH_COMMAND_REGISTRY', '\t...BUILTIN_MODE_SLASH_COMMANDS,'),
    SRC + 'slash-commands/builtin-modes.ts': (
        'const params = [\n\t{\n\t\tname: "temperature",\n\t},\n\t{\n\t\tname: "top_k",\n\t},\n];\n'
        + array('BUILTIN_MODE_SLASH_COMMANDS', '\t{\n\t\tname: "sampling",\n\t},\n'
                '\tspeedToggle("fast", "Speed"),\n\tspeedToggle("ultrafast", "More speed"),')),
    SRC + 'tools/builtin-names.ts': array('BUILTIN_TOOL_NAMES', '\t"web_search",'),
    SRC + 'task/agents.ts': (
        'import scout from "../prompts/agents/scanner.md" with { type: "text" };\n'
        + array('EMBEDDED_AGENT_DEFS', '\t{ fileName: "scout.md", template: scout },\n'
                '\t{\n\t\tfileName: "helper.md",\n\t\tfrontmatter: {\n\t\t\tname: "helper",\n'
                '\t\t},\n\t\ttemplate: scout,\n\t},')),
    SRC + 'prompts/agents/scanner.md': '---\nname: scout\n---\nFind source files.\n',
    SRC + 'discovery/builtin-rules/index.ts': array('BUILTIN_RULE_SOURCES', '\t{ name: "go-clean", content: clean },'),
    'packages/tui/src/theme/data/defaults.json': '{"blue": {"name": "blue"}}',
    SRC + 'lsp/defaults.json': '{"gopls": {"command": "gopls"}}',
    SRC + 'dap/defaults.json': '{"dlv": {"command": "dlv"}}',
}

def row(owner, capability):
    return (f'| {owner} | {capability} | [Source](https://example.org/source) | Not working | '
            'Compare fixture output with the CLI. | Inspect the fixture result. | — |\n')


README = (
    'The feature baseline is [Oh My Pi 19.4.4](https://github.com/can1357/oh-my-pi/blob/PIN/packages/coding-agent/package.json).\n'
    '<!-- parity:start -->\n'
    '| ID | Capability and scope | Source | Desktop status | Scripted acceptance | Human acceptance | Evidence |\n'
    '| --- | --- | --- | --- | --- | --- | --- |\n'
    + row('agent-scout', 'Embedded `scout`, scout role')
    + row('agent-helper', 'Embedded `helper`, helper role')
    + row('tool-web-search', 'Structured chat · `web_search`')
    + '<!-- parity:end -->\n'
    '\n## Named catalogs\n\n'
    + block('Shell entry points and public actions', '- `omp launch` — start → `host-detect`.')
    + block('Reserved slash commands, aliases and arguments', '- `/sampling`; `/sampling top_k` — sample.\n- `/fast` — fast.\n- `/ultrafast` — fastest.')
    + block('Callable tools in the installed session', '- `tool-web-search` · factory name: `web_search` · `lookup`')
    + block('rules-bundled', '`go-clean`') + block('theme-palettes', '`blue`, `dark`, `light`')
    + block('Code intelligence and hosted source workflows', '- `lsp-recipes` · server recipes: `gopls`\n- `dap-recipes` · adapter recipes: `dlv`')
    + '\n## Docs coverage\n')


class CatalogAuditTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        root = Path(tmp.name)
        cls.checkout = root / 'upstream'
        cls.checkout.mkdir()
        cls.readme = root / 'README.md'
        env = {k: os.environ[k] for k in ('PATH', 'SystemRoot') if k in os.environ}
        env.update(HOME=str(root), XDG_CONFIG_HOME=str(root), GIT_CONFIG_NOSYSTEM='1',
                   GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL='')

        def git(*args):
            return subprocess.check_output(['git', *args], cwd=cls.checkout, env=env, text=True)

        git('init', '--quiet', '--template=')
        for name, data in FILES.items():
            path = cls.checkout / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(data, encoding='utf-8')
        git('add', 'packages')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'catalog fixture')
        cls.pin = git('rev-parse', 'HEAD').strip()
        # The oracle is the commit, even with unrelated local edits in a reference tree.
        (cls.checkout / SRC / 'cli-commands.ts').write_text('// not committed', encoding='utf-8')

    def check(self, text):
        self.readme.write_text(text, encoding='utf-8')
        return audit(self.checkout, self.readme)

    def test_canonical_commands_include_factories_not_parameters(self):
        self.assertEqual(source_catalogs(FILES.__getitem__)['slash'], {'/sampling', '/fast', '/ultrafast'})
        self.assertIn('slash: 3', self.check(README.replace('PIN', self.pin)))

    def test_missing_from_owner_despite_other_mentions(self):
        for family, name in [('CLI', 'omp launch'), ('slash', '/fast'), ('slash', '/ultrafast'), ('tools', 'web_search'),
                             ('agents', 'scout'), ('rules', 'go-clean'), ('palettes', 'blue'), ('LSP', 'gopls'), ('DAP', 'dlv')]:
            with self.subTest(family=family, name=name):
                doc = README.replace('PIN', self.pin).replace(f'`{name}`', name)
                with self.assertRaisesRegex(ValueError, f'{family}: missing in owning catalog: .*{name}'):
                    self.check(doc + f'Elsewhere: `{name}`.\n')

    def test_wrong_owners(self):
        for old, new in [('agent-scout', 'agent-task'), ('tool-web-search', 'tool-read')]:
            with self.subTest(owner=old), self.assertRaisesRegex(ValueError, 'wrong owner'):
                self.check(README.replace('PIN', self.pin).replace(old, new))

    def test_catalog_requires_real_tool_row(self):
        doc = README.replace('PIN', self.pin)
        owner = row('tool-web-search', 'Structured chat · `web_search`')
        for replacement in ('', '| tool-web-search | unrelated mention |\n', '<!--\n' + owner + '-->\n'):
            with self.subTest(replacement=replacement), self.assertRaisesRegex(ValueError, 'missing ledger row for tool-web-search'):
                self.check(doc.replace(owner, replacement) + owner)

    def test_fences_and_hidden_comments_are_not_catalog_entries(self):
        doc = README.replace('PIN', self.pin)
        bullet = '- `/fast` — fast.'
        for opening, closing in [('~~~text', '~~~~'), ('```', '`````'), ('<!-- hidden', '-->')]:
            with self.subTest(opening=opening), self.assertRaisesRegex(ValueError, 'slash: missing in owning catalog: /fast'):
                self.check(doc.replace(bullet, f'{opening}\n{bullet}\n{closing}'))

    def test_only_explicit_complete_baseline_declaration_selects_pin(self):
        doc = README.replace('PIN', self.pin)
        baseline = doc.splitlines()[0]
        history = baseline.replace('The feature baseline is', 'Previously used').replace(self.pin, '0' * 40)
        self.assertIn('CLI: 1', self.check(doc + history))
        for replacement in (baseline.replace('.json)', '.json.old)'), history, baseline + '\n' + baseline):
            with self.subTest(replacement=replacement), self.assertRaises(ValueError):
                self.check(doc.replace(baseline, replacement))

    def test_agent_names_follow_declared_frontmatter_not_filenames(self):
        md = SRC + 'prompts/agents/scanner.md'
        ts = SRC + 'task/agents.ts'
        changed = FILES | {md: FILES[md].replace('name: scout', 'name: finder'),
                           ts: FILES[ts].replace('name: "helper"', 'name: "worker"')}
        self.assertEqual(source_catalogs(changed.__getitem__)['agents'], {'finder', 'worker'})
        for path, old, new in [(md, 'name: scout', 'name: [unknown]'), (md, 'name: scout', 'description: scout'),
                               (ts, 'template: scout }', 'template: dynamic }'),
                               (ts, 'name: "helper"', 'name: dynamic'), (ts, 'name: "helper",', 'name: "helper",\n\t\t\t...rest,')]:
            with self.subTest(old=old, new=new), self.assertRaises(ValueError):
                source_catalogs((FILES | {path: FILES[path].replace(old, new)}).__getitem__)

    def test_adjacent_command_objects_cannot_hide_a_member(self):
        for path, symbol, family, prefix in [
            ('cli-commands.ts', 'commands', 'CLI', 'omp '),
            ('slash-commands/builtin-modes.ts', 'BUILTIN_MODE_SLASH_COMMANDS', 'slash', '/'),
        ]:
            path = SRC + path
            first = '\t{\n\t\tname: "first",\n\t}, // explanatory comment\n'
            last = '\t{\n\t\tname: "second",\n\t},'
            for middle in ('', '\t...moreCommands,\n'):
                files = FILES | {path: array(symbol, first + middle + last)}
                with self.subTest(family=family, middle=middle):
                    if middle:
                        with self.assertRaisesRegex(ValueError, 'unsupported entry'):
                            source_catalogs(files.__getitem__)
                    else:
                        self.assertEqual(source_catalogs(files.__getitem__)[family], {prefix + 'first', prefix + 'second'})

    def test_parameter_as_canonical_is_surplus(self):
        for name in ('/temperature', '/top_k'):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, f'slash: surplus.*{name}'):
                self.check(README.replace('PIN', self.pin).replace('- `/sampling`', f'- `{name}`\n- `/sampling`'))

    def test_wrong_pin_and_unrecognized_source_layout(self):
        with self.assertRaisesRegex(ValueError, 'wrong checkout: README pins'):
            self.check(README.replace('PIN', '0' * 40))
        for body, message in [('// unrecognized layout', 'cannot find'), (array('commands', ''), 'empty'),
                              (FILES[SRC + 'cli-commands.ts'].replace('\n];', '\n\t...dynamicCommands,\n];'), 'unsupported entry')]:
            with self.subTest(body=body), self.assertRaisesRegex(ValueError, message):
                source_catalogs((FILES | {SRC + 'cli-commands.ts': body}).__getitem__)

    def test_empty_palette_registry_cannot_pass_with_only_dark_and_light(self):
        with self.assertRaisesRegex(ValueError, 'defaults.json: expected a nonempty object'):
            source_catalogs((FILES | {'packages/tui/src/theme/data/defaults.json': '{}'}).__getitem__)


if __name__ == '__main__':
    unittest.main()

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
    SRC + 'task/agents.ts': array('EMBEDDED_AGENT_DEFS', '\t{ fileName: "scout.md", template: scout },'),
    SRC + 'discovery/builtin-rules/index.ts': array('BUILTIN_RULE_SOURCES', '\t{ name: "go-clean", content: clean },'),
    'packages/tui/src/theme/data/defaults.json': '{"blue": {"name": "blue"}}',
    SRC + 'lsp/defaults.json': '{"gopls": {"command": "gopls"}}',
    SRC + 'dap/defaults.json': '{"dlv": {"command": "dlv"}}',
}
README = (
    '[OMP](https://github.com/can1357/oh-my-pi/blob/PIN/packages/coding-agent/package.json)\n'
    '<!-- parity:start -->\n| agent-scout | Embedded `scout`, role | source | rest |\n<!-- parity:end -->\n'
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

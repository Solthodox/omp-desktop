"""Offline source-to-roadmap audit. Never import or execute the reference checkout."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from check_parity import markdown_lines, read_baseline


SRC = 'packages/coding-agent/src/'
NAME = r'[A-Za-z0-9_-]+'


def entries(read, path, symbol, item, member=None):
    """Consume the entire pinned array. An unfamiliar entry is not an empty set."""
    source = read(SRC + path)
    match = re.search(rf'^(?:export )?const {symbol}(?:: [^\n=]+)? = \[\n((?:[ \t][^\n]*\n|\n)*)^\](?: as const)?;',
                      source, re.M | re.S)
    if not match:
        raise ValueError(f'{path}: cannot find array {symbol}')
    body = match[1]
    pattern = re.compile(rf'(?:(?:{item})(?:[ \t]+//[^\n]*)?|\t//[^\n]*|[ \t]*)\n', re.M)
    pos = 0
    result = set()
    while pos < len(body):
        entry = pattern.match(body, pos)
        if not entry:
            raise ValueError(f'{path}: unsupported entry in {symbol}: {body[pos:].splitlines()[0][:80]}')
        pos = entry.end()
        name = next((value for value in entry.groups() if value is not None), None)
        if name and member:
            name = member(entry)
        if name in result:
            raise ValueError(f'{path}: duplicate {name} in {symbol}')
        if name:
            result.add(name)
    if not result:
        raise ValueError(f'{path}: empty {symbol}')
    return result


def agent_names(read):
    path = 'task/agents.ts'
    source = read(SRC + path)
    imports = dict(re.findall(
        rf'^import (\w+) from "\.\./prompts/agents/({NAME}\.md)" with \{{ type: "text" \}};$',
        source, re.M))
    # In the pinned definitions an explicit frontmatter object replaces the
    # template header. Only accept simple fields; a spread could override name.
    field = r'\t\t\t(?://[^\n]*|(?!name:)\w+: (?:"[^"\n]*"|\w+(?:\.\w+)*),)\n'
    inline = (rf'\t\{{\n\t\tfileName: "{NAME}\.md",\n\t\tfrontmatter: \{{\n'
              rf'\t\t\tname: "(?P<inline>{NAME})",\n(?:{field})*\t\t\}},\n\t\ttemplate: \w+,\n\t\}},')
    imported = rf'\t\{{ fileName: "{NAME}\.md", template: (?P<template>\w+) \}},'

    def member(entry):
        if entry['inline']:
            return entry['inline']
        template = entry['template']
        if template not in imports:
            raise ValueError(f'{path}: unsupported agent template: {template}')
        md = SRC + 'prompts/agents/' + imports[template]
        header = re.match(r'\A---\n(.*?)^---$', read(md), re.M | re.S)
        names = re.findall(r'^name:([^\n]*)$', header[1], re.M) if header else []
        if len(names) != 1 or not re.fullmatch(rf' {NAME}', names[0]):
            raise ValueError(f'{md}: expected one literal frontmatter name')
        return names[0].strip()

    return entries(lambda _: source, path, 'EMBEDDED_AGENT_DEFS', imported + '|' + inline, member)


def source_catalogs(read):
    def records(path):
        value = json.loads(read(path))
        if not isinstance(value, dict) or not value or not all(
            re.fullmatch(NAME, k) and isinstance(v, dict) for k, v in value.items()
        ):
            raise ValueError(f'{path}: expected a nonempty object of named recipes or palettes')
        return set(value)

    obj = rf'\t\{{\n\t\tname: "({NAME})",\n(?:\t\t[^\n]*\n|\n)*\t\}},'
    cli = entries(read, 'cli-commands.ts', 'commands', obj)
    groups = entries(read, 'slash-commands/builtin-registry.ts', 'BUILTIN_SLASH_COMMAND_REGISTRY',
                     r'\t\.\.\.BUILTIN_([A-Z]+)_SLASH_COMMANDS,')
    slash = set()
    for group in sorted(groups):
        module = 'modes' if group == 'MODE' else group.lower()
        names = entries(read, f'slash-commands/builtin-{module}.ts', f'BUILTIN_{group}_SLASH_COMMANDS',
                        obj + rf'|\tspeedToggle\("({NAME})", "[^"\n]+"\),')
        if slash & names:
            raise ValueError(f'duplicate slash commands in {module}: {sorted(slash & names)}')
        slash.update(names)
    return {
        'CLI': {'omp ' + n for n in cli}, 'slash': {'/' + n for n in slash},
        'tools': entries(read, 'tools/builtin-names.ts', 'BUILTIN_TOOL_NAMES', rf'\t"({NAME})",'),
        'agents': agent_names(read),
        'rules': entries(read, 'discovery/builtin-rules/index.ts', 'BUILTIN_RULE_SOURCES',
                         rf'\t\{{ name: "({NAME})", content: \w+ \}},'),
        'palettes': records('packages/tui/src/theme/data/defaults.json') | {'dark', 'light'},
        'LSP': records(SRC + 'lsp/defaults.json'), 'DAP': records(SRC + 'dap/defaults.json'),
    }


def section(text, start, end):
    before, sep, after = text.partition(start)
    if not sep or end not in after:
        raise ValueError(f'README: missing section {start!r}')
    return after.partition(end)[0]


def roadmap_catalogs(text):
    ledger = section(text, '<!-- parity:start -->', '<!-- parity:end -->')
    ledger_ids = set(re.findall(rf'^\| ({NAME}) \|(?:[^|\n]+\|){{6}}[ \t]*$', ledger, re.M))
    named = section(text, '\n## Named catalogs\n', '\n## Docs coverage\n')
    blocks = re.findall(r'^<details><summary>([^<\n]+)</summary>\n(.*?)^</details>', named, re.M | re.S)

    def block(title):
        matches = [body for header, body in blocks if header.partition(' — ')[0] == title]
        if len(matches) != 1:
            raise ValueError(f'README: expected one {title!r} catalog')
        return matches[0]

    def spans(body):
        return set(re.findall(rf'`({NAME})`', body))

    def member_list(title):
        lines = re.findall(rf'^`{NAME}`(?:, `{NAME}`)*$', block(title), re.M)
        return spans('\n'.join(lines))

    def recipe(kind):
        lines = re.findall(rf'^- `{kind}-recipes` · [^:\n]+: (`{NAME}`(?: · `{NAME}`)*)$',
                           block('Code intelligence and hosted source workflows'), re.M)
        return spans('\n'.join(lines))

    def owned(prefix, pattern, body):
        names = set()
        for owner, name in re.findall(pattern, body, re.M):
            if owner != name.replace('_', '-'):
                raise ValueError(f'README: {name} is under wrong owner {owner}')
            if f'{prefix}-{owner}' not in ledger_ids:
                raise ValueError(f'README: missing ledger row for {prefix}-{owner}')
            names.add(name)
        return names

    return {
        'CLI': set(re.findall(rf'^- `(omp {NAME})`', block('Shell entry points and public actions'), re.M)),
        'slash': set(re.findall(rf'^- `(/{NAME})`', block('Reserved slash commands, aliases and arguments'), re.M)),
        'tools': owned('tool', rf'^- `tool-({NAME})` · factory name: `({NAME})`(?: · `{NAME}`)*$',
                       block('Callable tools in the installed session')),
        'agents': owned('agent', rf'^\| agent-({NAME}) \| [^|\n]*?Embedded `({NAME})`', ledger),
        'rules': member_list('rules-bundled'), 'palettes': member_list('theme-palettes'),
        'LSP': recipe('lsp'), 'DAP': recipe('dap'),
    }


def audit(checkout, readme):
    with readme.open(encoding='utf-8') as stream:
        lines = list(markdown_lines(line.rstrip('\n') for line in stream))
    _, pin = read_baseline(lines)
    if not (checkout / '.git').exists():
        raise ValueError('expected a Git checkout root containing .git')

    def git(*args):
        env = {k: os.environ[k] for k in ('PATH', 'SystemRoot') if k in os.environ}
        env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL='',
                   GIT_NO_LAZY_FETCH='1', GIT_NO_REPLACE_OBJECTS='1')
        p = subprocess.run(['git', '-C', checkout, *args], capture_output=True, env=env,
                           stdin=subprocess.DEVNULL, encoding='utf-8')
        if p.returncode:
            raise ValueError(f'git {args[0]}: {p.stderr.strip()}')
        return p.stdout

    head = git('rev-parse', '--verify', 'HEAD').strip()
    if head != pin:
        raise ValueError(f'wrong checkout: README pins {pin}, HEAD is {head}')
    expected = source_catalogs(lambda path: git('cat-file', 'blob', f'{pin}:{path}'))
    actual = roadmap_catalogs('\n'.join(line for _, line in lines) + '\n')
    errors = []
    for family, names in expected.items():
        for label, difference in [('missing', names - actual[family]), ('surplus', actual[family] - names)]:
            if difference:
                errors.append(f'{family}: {label} in owning catalog: {", ".join(sorted(difference))}')
    if errors:
        raise ValueError('\n'.join(errors))
    return ', '.join(f'{family}: {len(names)}' for family, names in expected.items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkout', type=Path)
    parser.add_argument('readme', type=Path, nargs='?', default=Path(__file__).resolve().parents[1] / 'README.md')
    args = parser.parse_args()
    try:
        print(audit(args.checkout, args.readme))
    except (ValueError, OSError) as exc:
        parser.exit(1, f'catalog audit: {exc}\n')


if __name__ == '__main__':
    main()

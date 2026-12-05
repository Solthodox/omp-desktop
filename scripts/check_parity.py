"""Check the README's parity contracts, without running OMP or contacting the network."""

import argparse
from collections import Counter
from pathlib import Path
import re
import sys
from urllib.parse import unquote, urlsplit
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
HEADER = ('ID', 'Capability and scope', 'Source', 'Desktop status',
          'Scripted acceptance', 'Human acceptance', 'Evidence')
ID = r'[a-z0-9]+(?:-[a-z0-9]+)*'
PAGE = r'https://omp\.sh/docs(?:/[a-z0-9]+(?:-[a-z0-9]+)*)?'
MAPPING = re.compile(rf'- \[([^\[\]]+)\]\(({PAGE})\) — (`{ID}`(?:, `{ID}`)*)')
BASELINE_PREFIX = 'The feature baseline is '
BASELINE = re.compile(r'\[Oh My Pi [^\[\]\n]+\]\(https://github\.com/can1357/oh-my-pi/blob/'
                      r'(?P<pin>[0-9a-f]{40})/packages/coding-agent/package\.json\)')
MARKERS = {f'<!-- {section}:{edge} -->': (section, edge)
           for section in ('parity', 'docs') for edge in ('start', 'end')}
# Ignore literal examples. Match a closing code-span delimiter of the same length.
CODE = re.compile(r'(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})(.*)$')
HEADING = re.compile(r'^#{1,6}\s+\S')
# Inline links (including image destinations); allow parentheses in ordinary paths
# and <angle-delimited paths> with spaces. Reference-link definitions aren't inline.
LINK = re.compile(r'''(?<!\\)\[([^\[\]]+)\]\(\s*(?:<([^<>]+)>|((?:\\.|[^\s()\\]|\((?:\\.|[^()\\])*\))+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)''')


def markdown_lines(lines):
    """Visible lines with source numbers; retain the ledger's standalone marker comments."""
    fence = None
    in_comment = False
    for number, line in enumerate(lines, 1):
        if fence:
            if re.fullmatch(r' {0,3}' + fence[0] + '{' + str(len(fence)) + r',}\s*', line):
                fence = None
            continue
        if not in_comment:
            opening = FENCE.match(line)
            if opening:
                fence = opening[1]
                continue
            if '<!--' not in line or line.strip() in MARKERS:
                yield number, line
                continue
        parts = []
        while line:
            if in_comment:
                _, end, line = line.partition('-->')
                if not end:
                    break
                in_comment = False
            else:
                # A literal `<!--` inside a code span does not start a comment.
                start = CODE.sub(lambda m: ' ' * len(m[0]), line).find('<!--')
                if start < 0:
                    parts.append(line)
                    break
                parts.append(line[:start])
                line = line[start + 4:]
                in_comment = True
        yield number, ''.join(parts)


def read_baseline(lines):
    """Return the single declared package link and revision, not historical references."""
    found = None
    for number, line in lines:
        if not line.startswith(BASELINE_PREFIX):
            continue
        if found:
            raise ValueError(f'line {number}: duplicate feature baseline declaration')
        match = BASELINE.match(line, len(BASELINE_PREFIX))
        if not match:
            raise ValueError(f'line {number}: expected a pinned Oh My Pi package link in the feature baseline')
        found = match[0], match['pin']
    if not found:
        raise ValueError('missing feature baseline declaration with a pinned Oh My Pi package link')
    return found


def links(line):
    masked = CODE.sub(lambda m: ' ' * len(m[0]), line)
    return [(line[m.start(1):m.end(1)], m[2] or m[3]) for m in LINK.finditer(masked)]


def link_error(target, document, root):
    try:
        url = urlsplit(target)
        if url.scheme in ('https', 'http') and url.netloc:
            return None
        if url.scheme == 'mailto' and url.path:
            return None
        if url.scheme or url.netloc:
            return f'unsupported link destination {target!r}'
        if not url.path and url.fragment:
            return None
        path = Path(unquote(url.path).replace('\\(', '(').replace('\\)', ')'))
        if not url.path or path.is_absolute():
            return f'expected a project-relative destination, got {target!r}'
        candidate = document.parent / path
        # Reject checkout-only paths even if references itself is a symlink.
        if candidate.is_relative_to(root / 'references'):
            return f'local link depends on references/: {target!r}'
        resolved = candidate.resolve()
        if not resolved.is_relative_to(root) or resolved.is_relative_to(root / 'references'):
            return f'local link outside project files: {target!r}'
        if resolved.is_relative_to(root / '.git'):
            return f'local link depends on Git metadata: {target!r}'
        if not resolved.exists():
            return f'missing local link target: {target!r}'
    except (ValueError, OSError, RuntimeError) as error:
        return f'invalid link {target!r}: {error}'
    return None


def sitemap_pages(stream):
    pages = set()
    for element in ET.parse(stream).iter():
        if element.tag.rsplit('}', 1)[-1] != 'loc' or not element.text:
            continue
        location = element.text.strip().rstrip('/')
        path = urlsplit(location).path
        if path == '/docs' or path.startswith('/docs/'):
            pages.add(location)
    return pages


def issue_body(row, baseline):
    key, capability, source, status, script, human, _ = row
    return f"""**Parity ID:** `{key}` · **Current desktop status:** {status}
**OMP baseline:** {baseline}

## Behavior and scope
{capability}

**Source:** {source}

## Scripted acceptance
{script}

## Human acceptance
{human}

## Before claiming
- [ ] Identify the contributor, dependencies, applicable platforms and permissions.
- [ ] Describe the disposable fixture and the same-version CLI result to compare.
- [ ] Specify the in-app control and applicable decline/error case.

This is an acceptance recipe, not evidence that either test has run."""


def check(document, sitemap=None, *, issue=None):
    root = ROOT if document.is_relative_to(ROOT) else document.parent
    errors = []
    markers = set()
    features = {}
    counts = Counter()
    pages = {}
    mappings = []
    section = None
    table = None
    selected = None
    declarations = []

    def error(number, message):
        errors.append(f'{document}:{number}: {message}')

    for number, line in markdown_lines(document.read_text(encoding='utf-8').splitlines()):
        text = line.strip()
        if text in MARKERS:
            name, edge = MARKERS[text]
            if text in markers:
                error(number, f'duplicate {text}')
            markers.add(text)
            if edge == 'start':
                if section:
                    error(number, f'{name} starts inside {section}')
                section = name
                table = None
            else:
                if section != name:
                    error(number, f'unmatched {text}')
                section = None
            continue
        if not section and line.startswith(('    ', '\t')):
            continue
        if issue is not None and not section and line.startswith(BASELINE_PREFIX):
            declarations.append((number, line))
        for _, target in links(line):
            problem = link_error(target, document, root)
            if problem:
                error(number, problem)
        if not text or HEADING.match(text):
            # A blank or heading ends a rendered Markdown table.
            table = None
            continue
        if not section:
            continue
        if section == 'docs':
            match = MAPPING.fullmatch(text)
            if not match or not match[1].strip():
                error(number, 'expected a canonical docs link followed by backticked ledger IDs')
                continue
            page = match[2]
            if page in pages:
                error(number, f'duplicate docs page {page} (first on line {pages[page]})')
            pages[page] = number
            mappings.extend((number, member) for member in re.findall(rf'`({ID})`', match[3]))
            continue
        if not text.startswith('|') or not text.endswith('|'):
            error(number, 'expected a pipe-delimited parity table row')
            continue
        cells = tuple(field.strip() for field in text[1:-1].split('|'))
        if len(cells) != len(HEADER):
            error(number, f'expected 7 columns, found {len(cells)}')
            continue
        if cells == HEADER:
            table = 'header'
            continue
        if all(re.fullmatch(r':?-{3,}:?', cell) for cell in cells):
            if table != 'header':
                error(number, 'table separator without expected header')
            table = 'body'
            continue
        key, capability, source, status, script, human, evidence = cells
        if key == issue:
            selected = cells
        if table != 'body':
            error(number, 'expected the seven-column header and separator before data')
        if not re.fullmatch(ID, key):
            error(number, f'invalid parity ID {key!r}: expected plain lowercase kebab-case')
        if key in features:
            error(number, f'duplicate ID {key!r} (first on line {features[key]})')
        features.setdefault(key, number)
        for label, value in [('capability', capability), ('scripted acceptance', script), ('human acceptance', human)]:
            if not value:
                error(number, f'{key}: empty {label}')
        if not links(source):
            error(number, f'{key}: source needs an inline Markdown link')
        if status not in ('Working', 'Not working'):
            error(number, f'{key}: invalid desktop status {status!r}')
        counts[status] += 1
        if status == 'Working':
            labels = {label for label, _ in links(evidence)}
            for required in ('Script', 'Human'):
                if required not in labels:
                    error(number, f'{key}: missing {required} evidence link')

    for missing in sorted(MARKERS.keys() - markers):
        error('EOF', f'missing {missing}')
    if not features:
        error('EOF', 'empty parity ledger')
    if not pages:
        error('EOF', 'empty docs index')
    for number, member in mappings:
        if member not in features:
            error(number, f'docs mapping refers to unknown ID {member!r}')
    if sitemap is not None:
        for missing in sorted(sitemap - pages.keys()):
            error('EOF', f'missing docs page from sitemap: {missing}')
        for extra in sorted(pages.keys() - sitemap):
            error(pages[extra], f'extra docs page not in sitemap: {extra}')
    if issue is not None:
        if selected is None:
            error('EOF', f'unknown parity ID {issue!r}')
        try:
            baseline, _ = read_baseline(declarations)
        except ValueError as exc:
            error('EOF', str(exc))
    if errors:
        print('\n'.join(errors), file=sys.stderr)
        return 1
    if issue is not None:
        print(issue_body(selected, baseline))
        return 0
    print(f'{len(features)} distinct features; {counts["Working"]} Working; '
          f'{counts["Not working"]} Not working; {len(pages)} docs pages')
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('readme', type=Path, nargs='?', default=ROOT / 'README.md')
    parser.add_argument('--sitemap', metavar='FILE', help='compare docs URLs with sitemap XML (- for stdin)')
    parser.add_argument('--issue', metavar='ID', help='print a Markdown issue draft for one validated roadmap ID')
    args = parser.parse_args()
    try:
        pages = None
        if args.sitemap == '-':
            pages = sitemap_pages(sys.stdin.buffer)
        elif args.sitemap is not None:
            with open(args.sitemap, 'rb') as stream:
                pages = sitemap_pages(stream)
        return check(args.readme.resolve(), pages, issue=args.issue)
    except (OSError, UnicodeError, ET.ParseError, ValueError) as error:
        parser.exit(1, f'{parser.prog}: {error}\n')


if __name__ == '__main__':
    sys.exit(main())

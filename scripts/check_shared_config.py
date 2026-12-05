"""Exercise only the installed CLI's config layers, inside a disposable home."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


class CheckError(Exception):
    pass


def executable(requested):
    if requested is not None and not Path(requested).is_absolute():
        raise CheckError('--omp requires an absolute executable path')
    found = shutil.which(requested or 'omp')
    if not found or not Path(found).is_file():
        raise CheckError('OMP executable not found or not executable')
    return Path(found).resolve()


def child_env(root):
    env = {}
    for key, subdir in {'HOME': 'fixture home', 'USERPROFILE': 'fixture home',
                        'APPDATA': 'roaming', 'LOCALAPPDATA': 'local',
                        'XDG_CONFIG_HOME': 'config', 'XDG_DATA_HOME': 'data',
                        'XDG_STATE_HOME': 'state', 'XDG_CACHE_HOME': 'cache',
                        'XDG_RUNTIME_DIR': 'runtime', 'TMPDIR': 'tmp',
                        'TEMP': 'tmp', 'TMP': 'tmp', 'PATH': 'empty bin'}.items():
        directory = root / subdir
        directory.mkdir(mode=0o700, exist_ok=True)
        env[key] = str(directory)
    env.update(PI_TEST_RUNTIME='1', NO_COLOR='1')
    if os.name == 'nt':
        env['SystemRoot'] = os.environ['SystemRoot']
    return env


def invoke(binary, cwd, env, args, label):
    try:
        proc = subprocess.run([binary, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        raise CheckError(f'{label}: CLI could not run or timed out') from None
    if proc.returncode:
        raise CheckError(f'{label}: CLI exited {proc.returncode}')
    return proc.stdout.strip()


def parse_json(raw, label):
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError):
        raise CheckError(f'{label}: invalid CLI JSON') from None


def compare(raw, key, expected, label):
    result = parse_json(raw, label)
    if not isinstance(result, dict) or result.get('key') != key or result.get('value') != expected:
        raise CheckError(f'{label}: expected {key} = {expected}')


def check_global_write(raw, shape):
    layer = parse_json(raw, 'persisted global layer')
    for key, expected in [('composer.shape', shape), ('theme.light', 'light-arctic')]:
        entry = layer.get(key) if isinstance(layer, dict) else None
        if not isinstance(entry, dict) or entry.get('value') != expected:
            raise CheckError(f'persisted global layer: expected {key} = {expected}')


def exercise(binary, root):
    env = child_env(root)
    home = Path(env['HOME']) / '.omp'
    clean = root / 'unconfigured project'
    project = root / 'configured project'
    clean.mkdir()
    (project / '.omp').mkdir(parents=True)
    roots = {'default': home / 'agent', **{p: home / 'profiles' / p / 'agent'
                                          for p in ('alpha', 'beta')}}
    shapes = {'default': 'rail', 'alpha': 'box', 'beta': 'field'}
    protected = {}

    def seed(path, shape, marker=False, protect=True):
        data = f'composer:\n  shape: {shape}\n' + ('theme:\n  light: light-arctic\n' if marker else '')
        path.write_bytes(data.encode())
        if protect:
            protected[path] = data.encode()

    for profile, directory in roots.items():
        directory.mkdir(parents=True)
        seed(directory / 'config.yml', shapes[profile], profile == 'alpha', profile != 'alpha')
    seed(project / '.omp' / 'config.yml', 'pi')
    overlays = [root / f'overlay {n}.yml' for n in range(3)]
    for path, shape in zip(overlays, ('rule', 'claude', 'field')):
        seed(path, shape)

    raw = invoke(binary, clean, env, ['--version'], 'version')
    match = re.fullmatch(rb'(?:omp[/ ])?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)', raw)
    if not match:
        raise CheckError('unrecognized CLI version output')
    version = match[1].decode('ascii')
    print(f'OMP {version}: checking disposable config', flush=True)

    def config(label, args, profile='alpha', cwd=clean, overlay=False):
        settings = env.copy()
        if profile != 'default':
            settings['OMP_PROFILE'] = profile
        if overlay:
            settings['PI_CONFIG_FILES'] = str(overlays[0])
        return invoke(binary, cwd, settings, ['config', *args], label)

    def get(label, expected, key='composer.shape', flags=(), **options):
        compare(config(label, ['get', key, '--json', *flags], **options), key, expected, label)

    for profile, directory in roots.items():
        if Path(os.fsdecode(config('config path', ['path'], profile))) != directory:
            raise CheckError(f'{profile}: unexpected config root')
        get(f'{profile} global', shapes[profile], profile=profile)
    get('project', 'pi', cwd=project)
    get('environment overlay', 'rule', cwd=project, overlay=True)
    for first, last, expected in [(1, 2, 'field'), (2, 1, 'claude')]:
        get('ordered flag overlays', expected, cwd=project, overlay=True,
            flags=['--config', str(overlays[first]), '--config', str(overlays[last])])
    get('marker before write', 'light-arctic', key='theme.light')
    written = 'borderless'  # Neither the CLI default nor a value seeded in any layer.
    compare(config('global write', ['set', 'composer.shape', written, '--json'],
                   cwd=project, overlay=True), 'composer.shape', written, 'global write')
    check_global_write(config('persisted global layer', ['list', '--scope', 'global', '--json']), written)
    get('effective global write', written)
    get('project after write', 'pi', cwd=project)
    get('overlay after write', 'rule', cwd=project, overlay=True)
    get('marker after write', 'light-arctic', key='theme.light')
    for path, data in protected.items():
        if not path.is_file() or path.read_bytes() != data:
            raise CheckError('write altered a protected profile, project or overlay file')
    print('PASS: profile roots, project and overlay precedence, global write and unchanged controls (CLI only)')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--omp', help='absolute path to a trusted standalone OMP executable (default: find omp on PATH)')
    args = parser.parse_args(argv)
    try:
        binary = executable(args.omp)
        with tempfile.TemporaryDirectory(prefix='omp config fixture ') as root:
            exercise(binary, Path(root).resolve())
    except CheckError as exc:
        print(f'FAIL: {exc}', file=sys.stderr)
        return 1
    except OSError:
        print('FAIL: disposable fixture filesystem error', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import check_shared_config as check


class SharedConfigTests(unittest.TestCase):
    def test_real_child_isolated_from_caller(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name).resolve()
            poisoned = dict.fromkeys(('HOME', 'PATH', 'XDG_CONFIG_HOME', 'APPDATA', 'PI_CONFIG_FILES',
                                      'PI_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'OMP_PROFILE',
                                      'OMP_AUTH_BROKER_URL', 'SSH_AUTH_SOCK', 'OPENAI_API_KEY'), 'outside')
            with patch.dict(os.environ, poisoned):
                binary = check.executable(sys.executable)
                env = check.child_env(root)
                observed = json.loads(check.invoke(binary, root, env, ['-I', '-S', '-c',
                    'import os,json;print(json.dumps([os.getcwd(), dict(os.environ)]))'], 'env probe'))
            self.assertEqual(Path(observed[0]), root)
            child = observed[1]
            for key in ('HOME', 'PATH', 'XDG_CONFIG_HOME', 'APPDATA', 'TMPDIR', 'USERPROFILE',
                        'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'LOCALAPPDATA'):
                self.assertTrue(Path(child[key]).is_relative_to(root), key)
            for key in poisoned.keys() - env.keys():
                self.assertNotIn(key, child)
            self.assertNotIn('outside', child.values())
            self.assertEqual(child['PI_TEST_RUNTIME'], '1')

    def test_missing_and_relative_binaries_fail_closed(self):
        with tempfile.TemporaryDirectory() as name, patch.dict(os.environ, {'PATH': name}):
            for args in ([], ['--omp', str(Path(name).resolve() / 'missing')], ['--omp', './omp']):
                with self.subTest(args=args), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(check.main(args), 1)

    def test_bad_executable_and_unexpected_output_do_not_leak(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            env = check.child_env(root)
            args = ['-I', '-S', '-c', 'import sys;print("private");sys.exit(7)']
            with self.assertRaisesRegex(check.CheckError, '^probe: CLI exited 7$'):
                check.invoke(sys.executable, root, env, args, 'probe')
            invalid = root / 'invalid.exe'
            invalid.write_bytes(b'private')
            invalid.chmod(0o700)
            with self.assertRaisesRegex(check.CheckError, '^probe: CLI could not run or timed out$'):
                check.invoke(invalid, root, env, [], 'probe')
        for raw in (b'private', b'{"key":"composer.shape","value":"private"}',
                    b'{"key":"unrelated","value":"band"}'):
            with self.assertRaises(check.CheckError) as caught:
                check.compare(raw, 'composer.shape', 'band', 'read')
            self.assertNotIn('private', str(caught.exception))


if __name__ == '__main__':
    unittest.main()

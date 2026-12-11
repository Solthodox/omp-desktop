import importlib.util
import pathlib
import unittest

BROKER_PATH = pathlib.Path(__file__).resolve().parents[1] / 'desktop' / 'features' / 'chat' / 'interactive' / 'pty-broker.py'


def load_broker():
    spec = importlib.util.spec_from_file_location('pty_broker', BROKER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class PtyBrokerPortableTests(unittest.TestCase):
    def test_session_members_portable_filters_by_sid_and_parses_state(self):
        broker = load_broker()
        ps_output = (
            '  101 Ss\n'
            '  102 S+\n'
            '  103 Z\n'
            '  200 S\n'
            '  bad line\n'
        )
        sids = {101: 101, 102: 101, 103: 101, 200: 200}

        def fake_getsid(pid):
            if pid not in sids:
                raise ProcessLookupError(pid)
            return sids[pid]

        members = broker.session_members_portable(101, ps_output=ps_output, getsid=fake_getsid)
        self.assertEqual(members, [(101, 'S'), (102, 'S'), (103, 'Z')])
        self.assertEqual(broker.session_members_portable(0, ps_output=ps_output, getsid=fake_getsid), [])


if __name__ == '__main__':
    unittest.main()

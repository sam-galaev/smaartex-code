"""Check the operations entry point against fake Docker and a synthetic browser profile."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class BrowserHealthTest(unittest.TestCase):
    def check(self, enabled, available):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root/'scripts'
            scripts.mkdir()
            flag = root/'browser-enabled'
            if enabled:
                flag.touch()
            program = Path(__file__).resolve().parents[1]/'scripts/healthcheck.sh'
            (root/'health').write_text(program.read_text().replace('cd /opt/smaartex-code', 'cd "$TEST_ROOT"')
                                      .replace('/etc/smaartex/browser-gateway-enabled', str(flag)))
            for name, body in [
                ('curl', 'exit 0'), ('ss','echo State'), ('rg','exit 1'),
                ('scripts/compose.sh', 'case " $* " in *" browser-controller "*) exit "$BROWSER_RC";; esac\nexit 0')]:
                stub=root/name
                stub.write_text('#!/bin/sh\n'+body+'\n')
                stub.chmod(0o700)
            env=dict(os.environ,TEST_ROOT=str(root),BROWSER_RC='0' if available else '1',
                     PATH=str(root)+':'+os.environ['PATH'])
            return subprocess.run(['bash',str(root/'health')],env=env,capture_output=True,timeout=5).returncode

    def test_disabled(self):
        self.assertEqual(self.check(False, False),0)

    def test_ready(self):
        self.assertEqual(self.check(True, True),0)

    def test_unavailable(self):
        self.assertNotEqual(self.check(True, False),0)


if __name__ == '__main__':
    unittest.main()

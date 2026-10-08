"""Labelled fixtures for reboot gating; this test never contacts a real service."""
import importlib.util
import contextlib
import io
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('reboot_acceptance', pathlib.Path(__file__).parents[1] / 'scripts/verify-reboot-acceptance.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RebootAcceptanceFixtures(unittest.TestCase):
    def sandbox(self, folder, marker, active=None):
        root = pathlib.Path(folder)
        boot = root / 'fixture-boot-id'
        boot.write_text('fixture-current')
        paths = {key: root / name for key, name in {'ARMED': 'armed.json', 'RUNNING': 'running.json', 'LATEST': 'latest.json', 'EVIDENCE': 'fixture-only-evidence.json'}.items()}
        paths['ARMED'].write_text(json.dumps(marker))
        if active:
            paths['RUNNING'].write_text(json.dumps(active))
        return patch.multiple(module, LOGS=root, BOOT=boot, **paths)

    def test_unarmed_fixture_cannot_run(self):
        self.assertEqual(module.boot_gate(None, 'fixture-current')[0], 'NOT_RUN')

    def test_same_boot_fixture_cannot_run(self):
        self.assertEqual(module.boot_gate({'armId': 'fixture-arm', 'baselineBootId': 'fixture-current'}, 'fixture-current')[0], 'NOT_RUN')

    def test_same_boot_run_fixture_preserves_arm_and_never_calls_child(self):
        marker = {'armId': 'fixture-arm', 'baselineBootId': 'fixture-current'}
        with tempfile.TemporaryDirectory(prefix='reboot-fixture-') as folder, self.sandbox(folder, marker), patch.object(module, 'command', side_effect=AssertionError('A child must never run on the same boot')), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(module.run(), 0)
            self.assertEqual(module.read_json(module.ARMED), marker)
            report = module.read_json(module.EVIDENCE)
            self.assertEqual(report['status'], 'NOT_RUN')
            self.assertFalse(report['rebootObserved'])
            self.assertFalse(report['inferenceAttempted'])

    def test_interrupted_changed_boot_fixture_is_failed_and_disarmed(self):
        marker = {'armId': 'fixture-arm', 'baselineBootId': 'fixture-old'}
        active = {'armId': 'fixture-arm', 'bootId': 'fixture-current', 'phase': 'existing-session-inference', 'childVerifierStarted': True}
        with tempfile.TemporaryDirectory(prefix='reboot-fixture-') as folder, self.sandbox(folder, marker, active), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(module.finalize(), 1)
            self.assertFalse(module.ARMED.exists())
            report = module.read_json(module.EVIDENCE)
            self.assertEqual(report['status'], 'FAIL')
            self.assertIsNone(report['inferenceAttempted'])
            self.assertEqual(report['runtimeRestoration'], 'UNCONFIRMED')

    def test_changed_boot_fixture_can_only_become_ready(self):
        self.assertEqual(module.boot_gate({'armId': 'fixture-arm', 'baselineBootId': 'fixture-old'}, 'fixture-new')[0], 'READY')

    def test_corrupt_marker_fixture_blocks(self):
        self.assertEqual(module.boot_gate({'armId': 'fixture-arm'}, 'fixture-current')[0], 'BLOCKED')

    def report(self):
        return {'mode': 'live-not-fixture', 'realInferenceAttempted': True, 'date': '2026-10-08T10:00:01Z',
                'finishedAt': '2026-10-08T10:01:01Z', 'results': [{'id': item, 'status': 'PASS'} for item in
                ['AUTH-02-ROTATION', 'AUTH-02-THREAD-A', 'AUTH-02-THREAD-B', 'AUTH-02']]}

    def test_fresh_complete_metadata_fixture(self):
        self.assertTrue(module.refresh_verified(self.report(), '2026-10-08T10:00:00Z'))

    def test_stale_success_fixture_cannot_certify_current_run(self):
        self.assertFalse(module.refresh_verified(self.report(), '2026-10-08T10:02:00Z'))

    def test_partial_or_failed_fixture_cannot_certify_reboot(self):
        for failure in ['FAIL', 'BLOCKED']:
            report = self.report()
            report['results'].append({'id': 'REFRESH-CLEANUP', 'status': failure})
            self.assertFalse(module.refresh_verified(report, '2026-10-08T10:00:00Z'))
        report = self.report()
        report['results'] = report['results'][:-1]
        self.assertFalse(module.refresh_verified(report, '2026-10-08T10:00:00Z'))

    def test_fixture_report_or_no_inference_never_counts_as_live(self):
        report = self.report()
        report['mode'] = 'fixture'
        self.assertFalse(module.refresh_verified(report, '2026-10-08T10:00:00Z'))
        report = self.report()
        report['realInferenceAttempted'] = False
        self.assertFalse(module.refresh_verified(report, '2026-10-08T10:00:00Z'))


if __name__ == '__main__':
    unittest.main()

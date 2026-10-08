#!/usr/bin/env python3
"""One-shot, real-host-reboot acceptance. Never reads OAuth credentials."""
import argparse
import datetime
import fcntl
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

ROOT = pathlib.Path('/opt/smaartex-code')
LOGS = pathlib.Path('/srv/smaartex-code/logs')
ARMED = LOGS / 'reboot-acceptance-armed.json'
RUNNING = LOGS / 'reboot-acceptance-running.json'
LATEST = LOGS / 'reboot-acceptance-latest.json'
EVIDENCE = ROOT / 'tests/reboot-live-evidence.json'
BOOT = pathlib.Path('/proc/sys/kernel/random/boot_id')
REFRESH = ROOT / 'tests/refresh-live-evidence.json'
INTERRUPTED = False


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def read_json(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def atomic_json(path, value):
    fd, name = tempfile.mkstemp(prefix='.reboot-acceptance-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as output:
            json.dump(value, output, ensure_ascii=False, indent=2)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def boot_gate(marker, current_boot):
    """Pure gate: boot metadata is injectable only in separately labelled fixtures."""
    if not marker:
        return 'NOT_RUN', 'No one-shot reboot acceptance is armed.'
    if not marker.get('armId') or not marker.get('baselineBootId'):
        return 'BLOCKED', 'The armed baseline is incomplete.'
    if marker['baselineBootId'] == current_boot:
        return 'NOT_RUN', 'The kernel boot ID has not changed; no reboot or inference is certified.'
    return 'READY', 'A changed kernel boot ID permits the armed one-shot acceptance.'


def refresh_verified(report, started_at):
    if not isinstance(report, dict) or report.get('mode') != 'live-not-fixture' or report.get('realInferenceAttempted') is not True:
        return False
    try:
        if datetime.datetime.fromisoformat(report['date'].replace('Z', '+00:00')) < datetime.datetime.fromisoformat(started_at.replace('Z', '+00:00')):
            return False
        if datetime.datetime.fromisoformat(report['finishedAt'].replace('Z', '+00:00')) < datetime.datetime.fromisoformat(report['date'].replace('Z', '+00:00')):
            return False
    except (KeyError, TypeError, ValueError):
        return False
    results = report.get('results', [])
    required = {'AUTH-02-ROTATION', 'AUTH-02-THREAD-A', 'AUTH-02-THREAD-B', 'AUTH-02'}
    passed = {item.get('id') for item in results if item.get('status') == 'PASS'}
    return required.issubset(passed) and not any(item.get('status') in {'FAIL', 'BLOCKED'} for item in results)


def emit(result):
    print(json.dumps(result, ensure_ascii=False), flush=True)


def report_status(report):
    return {'id': 'PERSIST-02', 'status': report['status'], 'rebootObserved': report['rebootObserved'],
            'inferenceAttempted': report.get('inferenceAttempted', False), 'evidence': str(EVIDENCE)}


def update_deployment_report(report, destination=None):
    required = {'PERSIST-02-BOOT-ID', 'PERSIST-02-READ-ONLY', 'PERSIST-02-EXISTING-SESSIONS', 'PERSIST-02'}
    passed = {item.get('id') for item in report.get('results', []) if item.get('status') == 'PASS'}
    if report.get('mode') != 'live-not-fixture' or report.get('status') != 'PASS' or report.get('rebootObserved') is not True or not required.issubset(passed):
        return False
    destination = destination or ROOT / 'DEPLOYMENT_REPORT.md'
    source = destination.read_text()
    source, count = re.subn(r'^\| PERSIST-02 \|.*$', '| PERSIST-02 | PASS | Реальное изменение kernel boot ID, автоматический запуск сервисов, сохранность данных и успешный resume/Node execution двух прежних сессий после reboot. Evidence: `tests/reboot-live-evidence.json`. |', source, flags=re.MULTILINE)
    if count != 1:
        return False
    statuses = re.findall(r'^\| (?:AUTH|CTX|ISO|GIT|PERSIST|PREVIEW|OPS)-\d+ \| (?:\*\*)?(PASS|BLOCKED|FAIL)(?:\*\*)? \|', source, flags=re.MULTILINE)
    if len(statuses) != 28:
        return False
    summary = f"{statuses.count('PASS')} PASS, {statuses.count('BLOCKED')} BLOCKED, {statuses.count('FAIL')} FAIL"
    source = re.sub(r'\b\d+ PASS, \d+ BLOCKED, \d+ FAIL\b', summary, source)
    source = source.replace('Фактический reboot VPS также не выполнялся. Эти проверки отмечены BLOCKED, а не PASS.', 'Фактическая перезагрузка VPS проверена автоматически. Оставшиеся GitHub-проверки отмечены BLOCKED.')
    source = source.replace('Текущий baseline прошёл с `rebootObserved:false`; это не PASS actual host reboot. После настоящего reboot дополнительно откройте старый проект и выполните `thread/resume`/реальный turn с подключённым ChatGPT.', 'Автоматическая проверка зафиксировала `rebootObserved:true`, восстановление сервисов/данных и реальные turns в обеих сохранённых сессиях. Результат: `tests/reboot-live-evidence.json`.')
    source = source.replace('провести reboot в согласованное окно; ', '')
    fd, temporary = tempfile.mkstemp(prefix='.deployment-report-', dir=destination.parent)
    try:
        os.fchmod(fd, 0o644)
        with os.fdopen(fd, 'w') as output:
            output.write(source); output.flush(); os.fsync(output.fileno())
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)
    return True


def finish(report, marker, actual_attempt):
    report['finishedAt'] = now()
    if report.get('status') == 'PASS':
        try: report['deploymentReportUpdated'] = update_deployment_report(report)
        except Exception: report['deploymentReportUpdated'] = False
    atomic_json(EVIDENCE, report)
    atomic_json(LATEST, report)
    if actual_attempt:
        atomic_json(LOGS / f"reboot-acceptance-{marker['armId']}.json", report)
        # A partial attempt is never silently retried with more model requests.
        # Keep the arm until all evidence is durable, then consume this one shot.
        if read_json(ARMED) == marker:
            ARMED.unlink()
        RUNNING.unlink(missing_ok=True)
    emit(report_status(report))


def signal_handler(_signal, _frame):
    global INTERRUPTED
    INTERRUPTED = True


def command(args, output_path, timeout):
    """Existing child verifiers print safe metadata, never token/model payloads."""
    fd = os.open(output_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'ab', buffering=0) as output:
        child = subprocess.Popen(args, cwd=ROOT, stdout=output, stderr=output, start_new_session=True)
        deadline = time.monotonic() + timeout
        while child.poll() is None:
            if INTERRUPTED or time.monotonic() >= deadline:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=120)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
                return 124
            time.sleep(0.5)
        return child.returncode


def prepare():
    marker = read_json(ARMED)
    if marker:
        emit({'status': 'ALREADY_ARMED', 'baselineBootId': marker.get('baselineBootId'), 'armFile': str(ARMED),
              'detail': 'The existing arm was preserved. No reboot, restart, or inference was requested.'})
        return 0
    current = BOOT.read_text().strip()
    # Establish the existing read-only verifier's baseline without starting A/B.
    exit_code = command([str(ROOT / 'scripts/verify-after-boot.sh'), '--baseline'], LOGS / 'reboot-acceptance-prepare.log', 120)
    readonly = read_json(LOGS / 'post-boot-latest.json')
    if exit_code != 0 or not readonly or readonly.get('platformReadOnlyChecks') != 'PASS' or readonly.get('bootId') != current:
        emit({'status': 'BLOCKED', 'detail': 'Current read-only platform verification failed; no reboot acceptance was armed.'})
        return 2
    previous = read_json(REFRESH)
    # A previously verified real refresh is a prerequisite, not fresh post-boot evidence.
    if not refresh_verified(previous, '1970-01-01T00:00:00+00:00'):
        emit({'status': 'BLOCKED', 'detail': 'A completed real two-workspace refresh acceptance is required before arming.'})
        return 2
    marker = {'version': 1, 'armId': str(uuid.uuid4()), 'preparedAt': now(), 'baselineBootId': current,
              'workspaceIds': [item['workspaceId'] for item in readonly['workspaceDirectories']],
              'databaseCounts': readonly['databaseCounts'], 'priorRefreshVerifiedAt': previous['finishedAt']}
    atomic_json(ARMED, marker)
    emit({'status': 'ARMED', 'baselineBootId': current, 'armFile': str(ARMED),
          'detail': 'Prepared one actual reboot check; no reboot, service restart, or model request was performed.'})
    return 0


def finalize():
    marker, active = read_json(ARMED), read_json(RUNNING)
    if not marker or not active or active.get('armId') != marker.get('armId') or active.get('bootId') == marker.get('baselineBootId'):
        return 0
    report = {'date': active.get('startedAt', now()), 'mode': 'live-not-fixture', 'baselineBootId': marker['baselineBootId'],
              'bootId': active['bootId'], 'rebootObserved': True, 'status': 'FAIL',
              'inferenceAttempted': None if active.get('childVerifierStarted') else False, 'runtimeRestoration': 'UNCONFIRMED',
              'results': [{'id': 'PERSIST-02', 'status': 'FAIL', 'detail': 'The real post-boot acceptance was interrupted before completion. Check root-only logs and test workspace state.'}],
              'serviceResult': os.environ.get('SERVICE_RESULT', 'interrupted'), 'phase': active.get('phase')}
    finish(report, marker, True)
    return 1


def run():
    marker, boot = read_json(ARMED), BOOT.read_text().strip()
    gate, detail = boot_gate(marker, boot)
    report = {'date': now(), 'mode': 'live-not-fixture', 'baselineBootId': marker.get('baselineBootId') if marker else None,
              'bootId': boot, 'rebootObserved': gate == 'READY', 'status': gate, 'inferenceAttempted': False,
              'results': [{'id': 'PERSIST-02-BOOT-ID', 'status': 'PASS' if gate == 'READY' else gate, 'detail': detail}]}
    if gate != 'READY':
        finish(report, marker, False)
        return 2 if gate == 'BLOCKED' else 0
    active = read_json(RUNNING)
    if active and active.get('armId') == marker['armId']:
        return finalize()
    state = {'armId': marker['armId'], 'startedAt': report['date'], 'bootId': boot, 'phase': 'readiness', 'inferenceAttempted': False}
    atomic_json(RUNNING, state)
    logfile = LOGS / f"reboot-acceptance-{marker['armId']}.log"
    try:
        deadline, ready = time.monotonic() + 120, False
        while time.monotonic() < deadline and not INTERRUPTED:
            try:
                with urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3) as response:
                    ready = response.status == 200
            except Exception:
                ready = False
            if ready:
                break
            time.sleep(2)
        if not ready:
            report['status'] = 'FAIL'
            report['results'].append({'id': 'PERSIST-02-READY', 'status': 'FAIL', 'detail': 'Platform health did not become ready within 120 seconds or verification was interrupted.'})
            return 1
        state['phase'] = 'read-only'
        atomic_json(RUNNING, state)
        code = command([str(ROOT / 'scripts/verify-after-boot.sh')], logfile, 120)
        readonly = read_json(LOGS / 'post-boot-latest.json') or {}
        present = {item['workspaceId'] for item in readonly.get('workspaceDirectories', [])}
        database = readonly.get('databaseCounts') or {}
        persisted = all(database.get(key, -1) >= count for key, count in marker['databaseCounts'].items())
        passed = code == 0 and readonly.get('bootId') == boot and readonly.get('platformReadOnlyChecks') == 'PASS' and set(marker['workspaceIds']).issubset(present) and persisted
        report['results'].append({'id': 'PERSIST-02-READ-ONLY', 'status': 'PASS' if passed else 'FAIL',
                                  'detail': 'Post-boot service health, database counts, workspace directories and persisted history existence compared with prepared baseline.',
                                  'verifierExitCode': code, 'evidence': str(LOGS / 'post-boot-latest.json')})
        if not passed or INTERRUPTED:
            report['status'] = 'FAIL'
            return 1
        state.update(phase='existing-session-inference', childVerifierStarted=True)
        atomic_json(RUNNING, state)
        report['inferenceAttempted'] = None
        refresh_started = now()
        # No --wait, no forced token refresh, no new session or account setup.
        # The existing verifier preserves already-running test workspaces and
        # stops only test runtimes it started; owner runtimes are never stopped.
        code = command(['node', str(ROOT / 'tests/refresh-live.mjs')], logfile, 780)
        refresh = read_json(REFRESH)
        try:
            fresh = datetime.datetime.fromisoformat(refresh['date'].replace('Z', '+00:00')) >= datetime.datetime.fromisoformat(refresh_started)
        except (KeyError, TypeError, ValueError):
            fresh = False
        if fresh:
            report['inferenceAttempted'] = refresh.get('realInferenceAttempted', False)
        passed = code == 0 and refresh_verified(refresh, refresh_started) and not INTERRUPTED
        report['status'] = 'PASS' if passed else ('BLOCKED' if code == 2 else 'FAIL')
        report['runtimeRestoration'] = 'VERIFIED_BY_ACCEPTANCE_CLEANUP' if passed else 'UNCONFIRMED'
        report['results'].append({'id': 'PERSIST-02-EXISTING-SESSIONS', 'status': report['status'],
                                  'detail': 'Both pre-existing isolated GPT-5.5 sessions resumed after the observed host reboot and executed their unchanged Node smoke programs.' if passed else 'Real existing-session acceptance did not complete; stale or partial evidence is not counted.',
                                  'verifierExitCode': code, 'evidence': str(REFRESH)})
        if passed:
            report['sessionChecks'] = [{key: item[key] for key in ['id', 'status', 'model', 'turnId', 'commandVerified', 'replyVerified'] if key in item}
                                       for item in refresh['results'] if item['id'] in {'AUTH-02-THREAD-A', 'AUTH-02-THREAD-B'}]
            report['refreshRequestedByThisTest'] = refresh.get('refreshProof', {}).get('refreshRequestedByThisTest')
        report['results'].append({'id': 'PERSIST-02', 'status': report['status'],
                                  'detail': 'Real kernel boot-ID change, restored platform data, and real inference in both existing sessions verified.' if passed else 'Actual post-boot acceptance was attempted but has not passed.'})
        return 0 if passed else (2 if code == 2 else 1)
    except Exception:
        report['status'] = 'FAIL'
        report['results'].append({'id': 'PERSIST-02', 'status': 'FAIL', 'detail': 'Post-boot verifier encountered an error; no secrets or raw model output are included.'})
        return 1
    finally:
        finish(report, marker, True)


def main():
    if os.geteuid() != 0:
        raise SystemExit('Run this verifier as root.')
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    for action in ['prepare', 'check', 'run', 'finalize']:
        mode.add_argument('--' + action, action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    LOGS.mkdir(mode=0o700, parents=True, exist_ok=True)
    LOGS.chmod(0o700)
    if args.check:
        marker = read_json(ARMED)
        gate, detail = boot_gate(marker, BOOT.read_text().strip())
        emit({'status': gate, 'detail': detail, 'modelRequests': 0, 'armed': bool(marker),
              'lastResult': (read_json(LATEST) or {}).get('status'), 'evidence': str(EVIDENCE)})
        return 0
    with open(LOGS / 'reboot-acceptance.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            emit({'status': 'BLOCKED', 'detail': 'Another reboot verifier owns the lock; no second attempt was started.'})
            return 2
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, signal_handler)
        return prepare() if args.prepare else finalize() if args.finalize else run()


if __name__ == '__main__':
    sys.exit(main())

#!/bin/bash
# Read-only platform/persistent-state checks. Does not start any workspace.
set -euo pipefail
umask 077
exec python3 - "$@" <<'PY'
import datetime, hashlib, json, os, pathlib, subprocess, sys, tempfile, time, urllib.request
root=pathlib.Path('/opt/smaartex-code')
data=pathlib.Path('/srv/smaartex-code')
logs=data/'logs';logs.mkdir(parents=True,exist_ok=True,mode=0o700)
if os.geteuid()!=0:raise SystemExit('Run this verifier as root; it does not print credentials.')
logs.chmod(0o700)
def run(args,timeout=20):
 try:
  p=subprocess.run(args,capture_output=True,text=True,timeout=timeout)
  return p.returncode,p.stdout.strip()
 except (OSError,subprocess.TimeoutExpired):return 1,''
def atomic(target,obj):
 fd,name=tempfile.mkstemp(prefix='.verify-',dir=logs)
 try:
  os.fchmod(fd,0o600)
  with os.fdopen(fd,'w') as f:json.dump(obj,f,ensure_ascii=False,indent=2);f.write('\n');f.flush();os.fsync(f.fileno())
  os.replace(name,target)
 finally:
  if os.path.exists(name):os.unlink(name)
boot_id=pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()
now=datetime.datetime.now(datetime.timezone.utc).isoformat()
services=['smaartex-postgres','smaartex-control','smaartex-manager','smaartex-broker','smaartex-preview','smaartex-web','smaartex-caddy','smaartex-egress']
container_state={}
for name in services:
 code,out=run(['docker','inspect','--format','{{.State.Running}}',name]);container_state[name]=code==0 and out=='true'
health=False
# Platform startup may still be finishing. No requests touch workspace routes.
for attempt in range(15):
 try:
  with urllib.request.urlopen('http://127.0.0.1:8080/healthz',timeout=2) as res:health=res.status==200
 except Exception:health=False
 if health:break
 time.sleep(2)
code,_=run([str(root/'scripts/healthcheck.sh')],timeout=30)
workspaces=[];state_ok=True
workspace_root=data/'workspaces'
if workspace_root.exists():
 for entry in sorted(workspace_root.iterdir()):
  if entry.is_symlink() or not entry.is_dir():continue
  try:
   import uuid
   uuid.UUID(entry.name)
  except ValueError:continue
  present={name:(entry/name).is_dir() and not (entry/name).is_symlink() for name in ['project','shell-home','agent-home','codex-home']}
  state_ok=state_ok and all(present.values())
  codex=entry/'codex-home'
  # Names/counts only: do not read any thread contents, Git credential or OAuth record.
  sessions=sum(1 for p in (codex/'sessions').rglob('*.jsonl') if p.is_file() and not p.is_symlink()) if (codex/'sessions').is_dir() and not (codex/'sessions').is_symlink() else 0
  workspaces.append({'workspaceId':entry.name,'directories':present,'sessionFileCount':sessions})
users=data/'users';git_dirs=sum(1 for p in users.glob('*/git') if p.is_dir() and not p.is_symlink()) if users.exists() else 0
sql="SELECT json_build_object('users', (SELECT count(*) FROM users), 'workspaces', (SELECT count(*) FROM workspaces), 'codexThreads', (SELECT count(*) FROM codex_threads));"
db_code,db_out=run([str(root/'scripts/compose.sh'),'exec','-T','postgres','psql','-U','smaartex-code','-d','smaartex-code','-Atc',sql])
try:db_counts=json.loads(db_out) if db_code==0 else None
except ValueError:db_counts=None
registry=data/'manager/registry.json'
registry_ok=registry.is_file() and not registry.is_symlink()
baseline_path=logs/'boot-baseline.json';baseline=None
try:baseline=json.loads(baseline_path.read_text())
except (FileNotFoundError,ValueError):pass
if '--baseline' in sys.argv or baseline is None:
 baseline={'date':now,'bootId':boot_id,'workspaceIds':[w['workspaceId'] for w in workspaces],'databaseCounts':db_counts}
 atomic(baseline_path,baseline)
missing=sorted(set(baseline.get('workspaceIds',[]))-{w['workspaceId'] for w in workspaces})
reboot_observed=baseline.get('bootId')!=boot_id
passed=all(container_state.values()) and health and code==0 and state_ok and registry_ok and db_counts is not None and not missing
result={'date':now,'bootId':boot_id,'baselineBootId':baseline.get('bootId'),'rebootObserved':reboot_observed,'platformReadOnlyChecks':'PASS' if passed else 'FAIL','serviceContainersRunning':container_state,'httpHealth':health,'healthcheckExitCode':code,'databaseCounts':db_counts,'workspaceDirectories':workspaces,'userGitDirectoryCount':git_dirs,'registryPresent':registry_ok,'missingBaselineWorkspaceIds':missing,'workspaceStartAttempted':False,'inferenceAttempted':False,'scope':'Read-only health and persistent-state existence; does not certify successful ChatGPT inference or thread/resume after a host reboot.'}
atomic(logs/f'post-boot-{boot_id}.json',result);atomic(logs/'post-boot-latest.json',result)
print(json.dumps({'result':result['platformReadOnlyChecks'],'rebootObserved':reboot_observed,'workspaceCount':len(workspaces),'evidence':str(logs/'post-boot-latest.json')},ensure_ascii=False))
sys.exit(0 if passed else 1)
PY

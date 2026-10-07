#!/usr/bin/env python3
"""Idempotently create host-only credentials, never print their contents."""
import os,secrets,pathlib,pwd,grp
root=pathlib.Path('/srv/smaartex-code')
for name,uid in [('smaartex-app',1001),('smaartex-broker',1002),('smaartex-preview',1003)]:
 try: pwd.getpwuid(uid)
 except KeyError:
  import subprocess
  subprocess.run(['useradd','--system','--uid',str(uid),'--no-create-home','--shell','/usr/sbin/nologin',name],check=True)
for rel in ['secrets/app','secrets/openai','manager','users','workspaces','backups','logs']:
 p=root/rel;p.mkdir(parents=True,exist_ok=True);p.chmod(0o700)
p=root/'secrets/openai';os.chown(p,1002,1002)
for p in p.rglob('*'):
 os.chown(p,1002,1002,follow_symlinks=False)
 if not p.is_symlink():p.chmod(0o700 if p.is_dir() else 0o600)
for name,uid in [('postgres_password',1001),('manager_key',0),('broker_key',1002),('vault_key',1002),('backup_key',0)]:
 p=root/'secrets/app'/name
 if not p.exists():
  with p.open('x') as f:f.write(secrets.token_urlsafe(48))
 p.chmod(0o600);os.chown(p,uid,uid)
for source,target,uid in [('manager_key','manager_key_control',1001),('manager_key','manager_key_preview',1003),('broker_key','broker_key_control',1001)]:
 p=root/'secrets/app'/target;p.write_bytes((root/'secrets/app'/source).read_bytes());p.chmod(0o600);os.chown(p,uid,uid)
print('Service accounts and protected credentials provisioned.')

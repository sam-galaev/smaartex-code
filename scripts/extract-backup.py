#!/usr/bin/env python3
"""Extract authenticated backup without following archive symlinks or devices.
Absolute/relative container symlinks are preserved LAST so Python venvs survive.
The staging tree is private and must never be executed before review/restore.
"""
import tarfile,sys,pathlib,os,shutil
stage=pathlib.Path(sys.argv[1]);dest=stage/'payload';dest.mkdir(mode=0o700)
allowed=('srv/smaartex-code/workspaces','srv/smaartex-code/users','srv/smaartex-code/manager','srv/smaartex-code/secrets/app','srv/smaartex-code/secrets/openai','srv/smaartex-code/caddy','opt/smaartex-code','database.dump')
def namecheck(name):
 p=pathlib.PurePosixPath(name)
 if p.is_absolute() or '..' in p.parts or not any(str(p)==a or str(p).startswith(a+'/') for a in allowed):raise ValueError('Unapproved archive path')
 return p
with tarfile.open(stage/'backup.tar') as t:
 members=t.getmembers();links={str(namecheck(m.name)) for m in members if m.issym() or m.islnk()}
 for m in members:
  p=namecheck(m.name)
  if any(str(x) in links for x in p.parents):raise ValueError('Archive member below a symlink')
  if not(m.isfile() or m.isdir() or m.issym() or m.islnk()):raise ValueError('Special archive member refused')
 for m in members:
  target=dest/namecheck(m.name)
  if m.isdir():target.mkdir(parents=True,exist_ok=True,mode=m.mode&0o777)
  elif m.isfile():
   target.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
   with target.open('xb') as f, t.extractfile(m) as src:shutil.copyfileobj(src,f)
   target.chmod(m.mode&0o777)
 for m in members:
  target=dest/namecheck(m.name)
  if m.islnk():
   source=dest/namecheck(m.linkname)
   if not source.is_file() or source.is_symlink():raise ValueError('Invalid hardlink')
   target.parent.mkdir(parents=True,exist_ok=True,mode=0o700);os.link(source,target)
 for m in members:
  if m.issym():
   target=dest/namecheck(m.name);target.parent.mkdir(parents=True,exist_ok=True,mode=0o700);os.symlink(m.linkname,target)
print('Authenticated backup extracted; unsafe traversal and device nodes refused.')

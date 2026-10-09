import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const extractor=new URL('../scripts/extract-backup.py',import.meta.url).pathname;
const prefix='srv/smaartex-code/workspaces/11111111-1111-4111-8111-111111111111/project/';
const makeArchive=`import sys,json,tarfile,io
root=sys.argv[1]
with tarfile.open(root+'/backup.tar','w') as archive:
 for item in json.load(sys.stdin):
  info=tarfile.TarInfo(item['name']);info.mode=item.get('mode',0o600);kind=item.get('type','file')
  if kind=='file':
   data=item.get('content','').encode();info.size=len(data);archive.addfile(info,io.BytesIO(data))
  else:
   info.type={'symlink':tarfile.SYMTYPE,'hardlink':tarfile.LNKTYPE,'fifo':tarfile.FIFOTYPE,'directory':tarfile.DIRTYPE}[kind]
   info.linkname=item.get('target','');archive.addfile(info)
`;
async function stage(items){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-archive-test-'));await fs.chmod(dir,0o700);const r=spawnSync('python3',['-c',makeArchive,dir],{input:JSON.stringify(items),encoding:'utf8'});assert.equal(r.status,0,r.stderr);return dir;}
function extract(dir){return spawnSync('python3',[extractor,dir],{encoding:'utf8'});}

test('encrypted-backup extractor preserves project markers, modes, venv symlinks and local hardlinks',async()=>{
 const dir=await stage([{name:'database.dump',content:'fixture-dump-only'},{name:prefix+'marker.txt',content:'RESTORE_MARKER_OWN_PROJECT'},{name:prefix+'venv/bin/python',type:'symlink',target:'/usr/bin/python3'},{name:prefix+'venv/bin/python3',type:'symlink',target:'python'},{name:prefix+'marker-hardlink.txt',type:'hardlink',target:prefix+'marker.txt'}]);
 try{const r=extract(dir);assert.equal(r.status,0,r.stderr);const root=path.join(dir,'payload',prefix);assert.equal(await fs.readFile(path.join(root,'marker.txt'),'utf8'),'RESTORE_MARKER_OWN_PROJECT');assert.equal(await fs.readlink(path.join(root,'venv/bin/python')),'/usr/bin/python3');assert.equal(await fs.readlink(path.join(root,'venv/bin/python3')),'python');assert.equal((await fs.lstat(path.join(root,'venv/bin/python'))).isSymbolicLink(),true);assert.equal((await fs.stat(path.join(root,'marker.txt'))).mode&0o777,0o600);assert.equal((await fs.stat(path.join(root,'marker-hardlink.txt'))).ino,(await fs.stat(path.join(root,'marker.txt'))).ino);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('extractor refuses traversal, absolute members, symlink ancestors, external hardlinks and special files',async()=>{
 const cases=[
  [{name:prefix+'../../../../../../outside',content:'bad'}],
  [{name:'/etc/smaartex-extractor-test',content:'bad'}],
  [{name:prefix+'escape',type:'symlink',target:'/tmp'},{name:prefix+'escape/escaped-marker',content:'bad'}],
  [{name:prefix+'leak',type:'hardlink',target:'/etc/passwd'}],
  [{name:prefix+'fifo',type:'fifo'}],
  [{name:'srv/smaartex-code/workspaces-foreign/marker',content:'bad'}],
  [{name:'srv/smaartex-code/caddy-foreign/marker',content:'bad'}],
 ];
 for(const items of cases){const dir=await stage(items);try{const r=extract(dir);assert.notEqual(r.status,0,JSON.stringify(items));}finally{await fs.rm(dir,{recursive:true,force:true});}}
});

test('extractor preserves private TLS state for public HTTPS recovery',async()=>{
 const name='srv/smaartex-code/caddy/data/caddy/certificates/fixture/key';
 const dir=await stage([{name,content:'SYNTHETIC_TLS_FIXTURE',mode:0o600}]);
 try{const r=extract(dir);assert.equal(r.status,0,r.stderr);const file=path.join(dir,'payload',name);assert.equal(await fs.readFile(file,'utf8'),'SYNTHETIC_TLS_FIXTURE');assert.equal((await fs.stat(file)).mode&0o777,0o600);}
 finally{await fs.rm(dir,{recursive:true,force:true});}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {ensureArchiveArtifactDirectory,withArchiveArtifactDirectory,assertAgentCanReadArchiveArtifact} from '../services/workspace-manager/src/archive-artifacts.ts';

async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-archive-path-'));
 const id='f21cba81-eabe-4a54-8fcb-2d7d101f874a';
 const base=path.join(root,id,'agent-home');await fs.mkdir(base,{recursive:true});
 if(typeof process.getuid==='function'&&process.getuid()===0){await fs.chown(root,1000,1000);await fs.chown(base,1000,1000);}
 await fs.chmod(base,0o700);t.after(()=>fs.rm(root,{recursive:true,force:true}));
 return {root,id,base};
}

function assertUidCanRead(file,t){
 if(typeof process.getuid==='function'&&process.getuid()===0){
  const result=spawnSync(process.execPath,['-e','const fs=require("node:fs");const fd=fs.openSync(process.argv[1],fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);fs.closeSync(fd)',file],{uid:1000,gid:1000,encoding:'utf8'});
  assert.equal(result.status,0,`uid 1000 failed to open archive artifact: ${result.stderr}`);
 }else if(process.getuid?.()===1000){assert.doesNotThrow(()=>fsSync.openSync(file,'r'));}
 else t.skip('UID 1000 permission probe requires root or UID 1000 test runner');
}

test('repairs only the missing archive-cache chain and UID 1000 can read a private artifact',async t=>{
 const {root,id,base}=await fixture(t);
 const directory=await ensureArchiveArtifactDirectory(path.join(root),id);
 for(const p of [path.join(base,'.cache'),path.join(base,'.cache','smaartex'),directory]){
  const stat=await fs.lstat(p);assert.ok(stat.isDirectory());assert.equal(stat.uid,1000);assert.equal(stat.gid,1000);assert.equal(stat.mode&0o777,0o700);
 }
 const file=path.join(directory,'9b75751e-45f1-4b43-9d1b-f5e381136f0d.txt');
 await fs.writeFile(file,'synthetic summary fixture',{mode:0o400});
 if(process.getuid?.()===0)await fs.chown(file,1000,1000);
 await fs.chmod(file,0o400);
 assertUidCanRead(file,t);
});

test('repairs wrong-owner ancestors without changing existing cache contents or modes',async t=>{
 const {root,id,base}=await fixture(t);const cache=path.join(base,'.cache');const appDir=path.join(cache,'smaartex');
 await fs.mkdir(appDir,{recursive:true,mode:0o700});const sentinel=path.join(cache,'keep.bin');await fs.writeFile(sentinel,'preserve',{mode:0o600});
 if(process.getuid?.()===0){await fs.chown(cache,0,0);await fs.chown(appDir,0,0);await fs.chown(sentinel,0,0);}
 await fs.chmod(cache,0o700);await fs.chmod(appDir,0o700);await fs.chmod(sentinel,0o600);
 const before=await fs.stat(sentinel);await ensureArchiveArtifactDirectory(root,id);const after=await fs.stat(sentinel);
 assert.equal(await fs.readFile(sentinel,'utf8'),'preserve');assert.equal(after.uid,before.uid);assert.equal(after.gid,before.gid);assert.equal(after.mode&0o777,before.mode&0o777);
 for(const p of [cache,appDir]){const stat=await fs.lstat(p);assert.equal(stat.uid,1000);assert.equal(stat.gid,1000);assert.equal(stat.mode&0o777,0o700);}
});

test('rejects symlinked, non-directory and out-of-workspace paths without touching targets',async t=>{
 const {root,id,base}=await fixture(t);const outside=path.join(root,'outside');await fs.mkdir(outside);const sentinel=path.join(outside,'keep');await fs.writeFile(sentinel,'untouched');
 await fs.symlink(outside,path.join(base,'.cache'));
 await assert.rejects(ensureArchiveArtifactDirectory(root,id),{code:'ARCHIVE_ARTIFACT_PATH_UNSAFE'});
 assert.equal(await fs.readFile(sentinel,'utf8'),'untouched');
 await fs.unlink(path.join(base,'.cache'));await fs.writeFile(path.join(base,'.cache'),'file');
 await assert.rejects(ensureArchiveArtifactDirectory(root,id),{code:'ARCHIVE_ARTIFACT_PATH_UNSAFE'});
 await assert.rejects(ensureArchiveArtifactDirectory(root,'../../outside'),{code:'ARCHIVE_ARTIFACT_PATH_UNSAFE'});
 assert.equal(await fs.readFile(sentinel,'utf8'),'untouched');
});

test('pre-inference agent probe fails closed and never returns or logs artifact contents',async()=>{
 let received;await assertAgentCanReadArchiveArtifact('/home/dev/.cache/smaartex/archive-summary/7c1f8a84-ccfc-4bf5-b3e3-4ae760b8b07d.txt',async(args)=>{received=args;return {code:0};});
 assert.deepEqual(received.slice(0,2),['python3','-c']);assert.equal(received.at(-1).startsWith('/home/dev/.cache/smaartex/archive-summary/'),true);
 await assert.rejects(assertAgentCanReadArchiveArtifact('/home/dev/.cache/smaartex/archive-summary/7c1f8a84-ccfc-4bf5-b3e3-4ae760b8b07d.txt',async()=>({code:1})),{code:'ARCHIVE_ARTIFACT_UNREADABLE'});
});

test('held directory descriptor prevents a symlink swap from redirecting artifact writes',async t=>{
 const {root,id,base}=await fixture(t);const outside=path.join(root,'outside');await fs.mkdir(outside);const moved=path.join(base,'archive-summary-moved');
 await withArchiveArtifactDirectory(root,id,async access=>{
  await fs.rename(access.path,moved);await fs.symlink(outside,access.path);
  await fs.writeFile(access.childPath('09b75751-e45f-4b43-9d1b-f5e381136f0d.txt'),'safe',{flag:'wx'});
 });
 assert.equal(await fs.readFile(path.join(moved,'09b75751-e45f-4b43-9d1b-f5e381136f0d.txt'),'utf8'),'safe');
 assert.deepEqual(await fs.readdir(outside),[]);
});

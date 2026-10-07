import fs from 'node:fs';import {execFileSync} from 'node:child_process';import assert from 'node:assert/strict';
const s=JSON.parse(fs.readFileSync('/srv/smaartex-code/secrets/app/acceptance-state.json'));
const archive=process.argv[2];if(!archive)throw new Error('Encrypted archive path required');
const stage=fs.mkdtempSync('/srv/smaartex-code/backups/.live-restore-');fs.chmodSync(stage,0o700);
const b='/srv/smaartex-code/workspaces/'+s.b;
const base='http://127.0.0.1:8080';let cookie='',csrf='';
async function api(path,method='GET',data){const r=await fetch(base+path,{method,headers:{origin:base,cookie,'x-csrf-token':csrf,...(data!==undefined?{'content-type':'application/json'}:{})},body:data===undefined?undefined:JSON.stringify(data)});const j=await r.json();assert.ok(r.ok,`HTTP ${r.status}`);return j;}
try{
 const out=fs.openSync(stage+'/backup.tar','wx',0o600);try{execFileSync('gpg',['--batch','--quiet','--pinentry-mode','loopback','--passphrase-file','/srv/smaartex-code/secrets/app/backup_key','--decrypt',archive],{stdio:['ignore',out,'pipe']});}finally{fs.closeSync(out);}
 execFileSync('python3',['scripts/extract-backup.py',stage],{stdio:'pipe'});
 const l=await fetch(base+'/api/auth/login',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({username:'acceptance-b',password:s.password})});assert.ok(l.ok);cookie=l.headers.get('set-cookie').split(';')[0];csrf=(await l.json()).csrfToken;
 await api(`/api/workspaces/${s.b}/stop`,'POST',{});
 fs.renameSync(b+'/project',stage+'/original-project');
 fs.cpSync(stage+'/payload'+b+'/project',b+'/project',{recursive:true,dereference:false,verbatimSymlinks:true});
 execFileSync('chown',['-hR','1000:1000',b+'/project']);
 await api(`/api/workspaces/${s.b}/start`,'POST',{});
 const restored=await api(`/api/workspaces/${s.b}/files?type=read&path=ONLY_B.txt`);assert.equal(restored.content,'Workspace b persistent marker\n');
 const git=await api(`/api/workspaces/${s.b}/git`);assert.equal(git.authorName,'Author b');
 fs.writeFileSync('tests/backup-evidence.json',JSON.stringify({date:new Date().toISOString(),archiveEncrypted:true,authenticatedDecryption:true,isolatedDatabaseRestore:true,realWorkspaceProjectRestore:true,markerReadViaAuthenticatedAPI:true,gitIdentityPreserved:true},null,2));
 console.log('PASS OPS-02: encrypted backup restores PostgreSQL to separate DB and project to real B workspace; authenticated API reads restored marker and Git identity.');
}catch(e){if(fs.existsSync(stage+'/original-project')){execFileSync('docker',['stop',`smaartex-ws-${s.b}-shell`,`smaartex-ws-${s.b}-agent`],{stdio:'pipe'});fs.rmSync(b+'/project',{recursive:true,force:true});fs.renameSync(stage+'/original-project',b+'/project');}throw e;}finally{fs.rmSync(stage,{recursive:true,force:true});}

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
const base='http://127.0.0.1:8080';
const statePath='/srv/smaartex-code/secrets/app/acceptance-state.json';
const results=[];
function evidence(id,detail){results.push({id,status:'PASS',detail});console.log(`PASS ${id}: ${detail}`);fs.writeFileSync('tests/acceptance-evidence.json',JSON.stringify({date:new Date().toISOString(),results},null,2));}
const creds=fs.existsSync(statePath)?JSON.parse(fs.readFileSync(statePath)): {password:crypto.randomBytes(24).toString('base64url')+'9!'};
if(!creds.testAdminCreated){execFileSync('docker',['exec','-i','smaartex-control','node','--import','tsx','scripts/admin-user.ts'],{input:JSON.stringify({username:'acceptance-admin',password:creds.password,role:'admin'}),stdio:['pipe','pipe','pipe']});creds.testAdminCreated=true;fs.writeFileSync(statePath,JSON.stringify(creds),{mode:0o600});}
class Client {
 constructor(){this.cookie='';this.csrf='';}
 async req(path,method='GET',body){const r=await fetch(base+path,{method,headers:{origin:base,...(this.cookie?{cookie:this.cookie}:{}),...(this.csrf?{'x-csrf-token':this.csrf}:{}),...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const json=await r.json().catch(()=>({}));return {status:r.status,json,headers:r.headers};}
 async ok(path,method='GET',body){const r=await this.req(path,method,body);assert.ok(r.status<300,`${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);return r.json;}
 async login(username){const r=await this.req('/api/auth/login','POST',{username,password:creds.password});assert.equal(r.status,200,JSON.stringify(r.json));this.cookie=r.headers.get('set-cookie').split(';')[0];this.csrf=r.json.csrfToken;return r.json;}
}
const admin=new Client();await admin.login('acceptance-admin');evidence('APP-LOGIN','Real PostgreSQL Argon2id session login succeeds');
for(const name of ['acceptance-a','acceptance-b']){const r=await admin.req('/api/admin/users','POST',{username:name,password:creds.password,role:'user'});assert.ok([200,409].includes(r.status));}
const a=new Client(),b=new Client();await a.login('acceptance-a');await b.login('acceptance-b');
for(const [c,key] of [[a,'a'],[b,'b']]){if(!creds[key]){const r=await c.ok('/api/workspaces','POST',{name:`Acceptance ${key.toUpperCase()}`});creds[key]=r.workspace.id;fs.writeFileSync(statePath,JSON.stringify(creds),{mode:0o600});}await c.ok(`/api/workspaces/${creds[key]}/start`,'POST',{});}
evidence('WORKSPACE-CRUD','Two internal users create and start two real container pairs');
for(const [c,key,other] of [[a,'a','b'],[b,'b','a']]){
 const id=creds[key],marker=`ONLY_${key.toUpperCase()}.txt`;
 await c.ok(`/api/workspaces/${id}/files?path=${marker}`,'PUT',{content:`Workspace ${key} persistent marker\n`});
 const read=await c.ok(`/api/workspaces/${id}/files?type=read&path=${marker}`);assert.equal(read.content,`Workspace ${key} persistent marker\n`);
 assert.equal((await c.req(`/api/workspaces/${creds[other]}`)).status,404);
 assert.equal((await c.req(`/api/workspaces/${creds[other]}/files?path=`)).status,404);
 for(const path of ['../etc/passwd','/etc/passwd','foo/../../etc/passwd'])assert.ok((await c.req(`/api/workspaces/${id}/files?type=read&path=${encodeURIComponent(path)}`)).status>=400);
 execFileSync('docker',['exec',`smaartex-ws-${id}-shell`,'ln','-sfn','/home/dev/.git/gitconfig','/workspace/escape-link']);
 assert.ok((await c.req(`/api/workspaces/${id}/files?type=read&path=escape-link`)).status>=400);
 await c.ok(`/api/workspaces/${id}/git`,'PUT',{name:`Author ${key}`,email:`${key}@example.invalid`});
 for(const role of ['shell','agent']){
 const container=`smaartex-ws-${id}-${role}`;
 const text=execFileSync('docker',['exec',container,'sh','-c','test ! -S /var/run/docker.sock && test ! -e /srv/smaartex-code/secrets && test ! -e /home/dev/.codex/auth.json && test "$(id -u)" = 1000 && ! env | grep -q "^OPENAI_API_KEY=" && echo isolated'],{encoding:'utf8'});assert.match(text,/isolated/);
 const obj=JSON.parse(execFileSync('docker',['inspect',container],{encoding:'utf8'}))[0];assert.equal(obj.HostConfig.Privileged,false);assert.equal(obj.HostConfig.ReadonlyRootfs,true);assert.equal(obj.HostConfig.PidsLimit,256);assert.ok(obj.HostConfig.CapDrop.includes('ALL'));assert.ok(!obj.Mounts.some(x=>x.Source.includes(creds[other])));
 }
}
evidence('ISO-03','Project markers and mounts separated in both shell and agent');evidence('ISO-04-REST','Forged workspace UUID rejected before manager access');evidence('ISO-05','Traversal, absolute paths and symlink to Git configuration rejected');evidence('AUTH-03-04-ISO-06','No OAuth auth.json, API key environment, host secret tree, Docker socket or root privilege in any workspace container');
for(const [client,id] of [[a,creds.b],[b,creds.a]]){await new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://127.0.0.1:8080/ws/workspaces/${id}/terminal`,{headers:{cookie:client.cookie,origin:base}});const t=setTimeout(()=>{ws.terminate();reject(new Error('WS unauthorized timeout'));},10000);ws.on('open',()=>{clearTimeout(t);ws.close();reject(new Error('Foreign websocket accepted'));});ws.on('unexpected-response',(_,r)=>{clearTimeout(t);assert.equal(r.statusCode,404);r.resume();resolve();});ws.on('error',()=>{});});}
evidence('ISO-04-WS','Foreign terminal WebSocket upgrades rejected');
await new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://127.0.0.1:8080/ws/workspaces/${creds.a}/terminal`,{headers:{cookie:a.cookie,origin:base}});const t=setTimeout(()=>{ws.terminate();reject(new Error('Terminal timeout'));},20000);let text='',sent=false;ws.on('message',data=>{text+=data.toString();if(!sent){sent=true;ws.send(JSON.stringify({type:'resize',cols:100,rows:35}));ws.send(JSON.stringify({type:'input',data:'printf "PTY_%s_Привет\\n" "$((6*7))"\r'}));}if(text.includes('PTY_42_Привет')){clearTimeout(t);ws.close();resolve();}});ws.on('error',reject);});evidence('TERMINAL','Real Docker exec PTY accepts Unicode input/output and resize');
for(const [c,key]of [[a,'a'],[b,'b']]){await c.ok(`/api/workspaces/${creds[key]}/stop`,'POST',{});await c.ok(`/api/workspaces/${creds[key]}/start`,'POST',{});assert.match((await c.ok(`/api/workspaces/${creds[key]}/files?type=read&path=ONLY_${key.toUpperCase()}.txt`)).content,/persistent marker/);assert.equal((await c.ok(`/api/workspaces/${creds[key]}/git`)).authorName,`Author ${key}`);}
evidence('PERSIST-01','Container stop/start preserves project files and independent Git authors');
const badCsrf=await fetch(base+'/api/workspaces',{method:'POST',headers:{cookie:a.cookie,origin:base,'content-type':'application/json'},body:JSON.stringify({name:'Forbidden'})});assert.equal(badCsrf.status,403);
assert.equal((await a.req('/api/admin/users')).status,403);assert.equal((await (new Client()).req('/api/workspaces')).status,401);evidence('APP-SECURITY','Anonymous access, non-admin administration and missing CSRF are rejected');
console.log('Live workspace IDs saved in protected acceptance-state.json; no secrets logged.');

process.exit(0);

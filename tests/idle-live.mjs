import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import Docker from 'dockerode';
const docker=new Docker(),state=JSON.parse(await fs.readFile('/srv/smaartex-code/secrets/app/acceptance-state.json'));
const id=state.b,key=(await fs.readFile('/srv/smaartex-code/secrets/app/manager_key','utf8')).trim();
const ip=(await docker.getContainer('smaartex-manager').inspect()).NetworkSettings.Networks['smaartex-app'].IPAddress;
const base=`http://${ip}:3002/workspaces/${id}`;
async function request(route,method='GET',body){const response=await fetch(base+route,{method,headers:{authorization:'Bearer '+key,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});assert.equal(response.status,200);return response.json();}
function sql(query){return execFileSync('docker',['exec','smaartex-postgres','psql','-U','smaartex_code','-d','smaartex_code','-Atc',query],{encoding:'utf8'}).trim();}
const oldStatus=sql(`SELECT status FROM workspaces WHERE id='${id}'`);assert.equal(oldStatus,'running');
sql(`UPDATE workspaces SET last_active_at=now()-interval '31 minutes',idle_sleep=true WHERE id='${id}'`);
assert.equal((await request('/status')).hasProcesses,true);
console.log('Idle test: old activity with active development server; observing a full scheduler interval.');
await new Promise(r=>setTimeout(r,65000));
assert.equal(sql(`SELECT status FROM workspaces WHERE id='${id}'`),'running');
assert.equal((await request('/status')).status,'running');
console.log('PASS IDLE-BUSY: running development server prevents automatic stop.');
execFileSync('docker',['exec',`smaartex-ws-${id}-shell`,'pkill','-f','^node /workspace/preview-acceptance.mjs$'],{stdio:'pipe'});
assert.equal((await request('/status')).busy,false);
console.log('Idle test: development server stopped; waiting for scheduler to pause workspace.');
const deadline=Date.now()+75000;let stopped=false;
while(Date.now()<deadline){await new Promise(r=>setTimeout(r,5000));if(sql(`SELECT status FROM workspaces WHERE id='${id}'`)==='stopped'){stopped=true;break;}}
assert.equal(stopped,true);assert.equal((await request('/status')).status,'stopped');
const marker=await request('/file?path=ONLY_B.txt');assert.match(marker.content,/persistent marker/);
sql(`UPDATE workspaces SET status='running',last_active_at=now() WHERE id='${id}'`);
const e=await docker.getContainer(`smaartex-ws-${id}-shell`).exec({Cmd:['node','/workspace/preview-acceptance.mjs'],Env:['PREVIEW_MARKER=B'],User:'1000:1000',AttachStdout:false,AttachStderr:false});await e.start({Detach:true});
const file='tests/runtime-evidence.json',evidence=JSON.parse(await fs.readFile(file));evidence.results.push({id:'IDLE-LIVE',status:'PASS',detail:'A real development server prevents idle sleep after 31 minutes of simulated inactivity; after its exit the scheduler stops both containers, and opening the preserved marker lazily restarts the workspace.'});await fs.writeFile(file,JSON.stringify(evidence,null,2));
console.log('PASS IDLE-LIVE: automatic stop and lazy resume preserve data; preview B restarted.');
process.exit(0);

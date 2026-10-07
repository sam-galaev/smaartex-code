import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import Docker from 'dockerode';
import WebSocket from 'ws';
const docker=new Docker();
const fixture=JSON.parse(await fs.readFile('/srv/smaartex-code/secrets/app/acceptance-state.json','utf8'));
const fixtureKey=process.env.RUNTIME_FIXTURE==='b'?'b':'a';
const id=fixture[fixtureKey],marker=`ONLY_${fixtureKey.toUpperCase()}.txt`,key=(await fs.readFile('/srv/smaartex-code/secrets/app/manager_key','utf8')).trim();
const ip=(await docker.getContainer('smaartex-manager').inspect()).NetworkSettings.Networks['smaartex-app'].IPAddress;
async function request(route,method='GET',body){const response=await fetch(`http://${ip}:3002/workspaces/${id}/${route}`,{method,headers:{authorization:'Bearer '+key,...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const data=await response.json();return {status:response.status,data};}
async function socket(channel,expectMessage){const ws=new WebSocket(`ws://${ip}:3002/ws/workspaces/${id}/${channel}`,{headers:{authorization:'Bearer '+key}});const closed=new Promise((resolve,reject)=>{ws.once('close',resolve);ws.once('error',reject);});if(expectMessage)await Promise.race([new Promise((resolve,reject)=>{ws.once('message',resolve);ws.once('error',reject);}),closed.then(()=>{throw new Error('Runtime socket closed before ready');}),new Promise((_,reject)=>setTimeout(()=>reject(new Error('Runtime socket timeout')),15000).unref())]);return {ws,closed};}
assert.equal((await request('status')).data.status,'stopped','This test only operates on a stopped acceptance fixture');
let started=false;
try{
  for(let i=0;i<3;i++){assert.equal((await request('preview-target','POST',{port:3000,target:'shell'})).status,409);assert.equal((await request('status')).data.status,'stopped');}
  const start=await request('start','POST',{});assert.equal(start.status,200,'A single runtime slot is required; no other workspace will be stopped');started=true;
  for(const target of ['shell','agent']){const lookup=await request('preview-target','POST',{port:3000,target});assert.equal(lookup.status,200);assert.match(lookup.data.host,/^10\.203\.\d+\.5$/);assert.equal(lookup.data.port,3000);}
  const terminal=await socket('terminal',true),codex=await socket('codex',true);
  const idleBusy=await request('stop','POST',{reason:'idle'});assert.equal(idleBusy.data.status,'running');assert.equal(idleBusy.data.skipped,'busy');assert.equal((await request('status')).data.status,'running');
  assert.equal((await request('stop','POST',{})).status,200);started=false;
  assert.equal(await terminal.closed,1008);assert.equal(await codex.closed,1008);
  for(let i=0;i<3;i++){assert.equal((await request('preview-target','POST',{port:3000,target:'shell'})).status,409);assert.equal((await request('status')).data.status,'stopped');}
  assert.equal((await request(`file?path=${marker}`)).status,409);
  assert.equal((await request('codex/rpc','POST',{method:'model/list',params:{}})).status,409);
  for(const channel of ['terminal','codex'])assert.equal(await(await socket(channel,false)).closed,1008);
  // An already queued idle job must not erase a newer explicit stop intent.
  await request('stop','POST',{reason:'idle'});assert.equal((await request(`file?path=${marker}`)).status,409);
  await request('start','POST',{});started=true;await request('stop','POST',{reason:'idle'});started=false;
  const lazyRead=await request(`file?path=${marker}`);assert.equal(lazyRead.status,200);started=true;assert.match(lazyRead.data.content,/persistent marker/);
  await request('stop','POST',{});started=false;
  for(const role of ['shell','agent'])assert.equal((await docker.getContainer(`smaartex-ws-${id}-${role}`).inspect()).State.Running,false);
  await fs.writeFile('tests/preview-stop-evidence.json',JSON.stringify({date:new Date().toISOString(),id:'PREVIEW-STOP-NO-RESTART',status:'PASS',fixture:fixtureKey,detail:'Stopped preview lookups return 409; explicit stop closes terminal/Codex sockets with 1008 and prevents file/RPC/reconnect auto-start. Idle stop rechecks activity and skips a busy terminal. A stale idle job cannot clear manual intent. Explicit start clears it; real idle stops still permit lazy file resume. Both tested containers finish stopped.'},null,2));
  console.log('PASS PREVIEW-STOP-NO-RESTART: passive preview, manual stop guard, WebSocket closure and idle lazy resume; tested workspace is stopped.');
}finally{if(started)await request('stop','POST',{});}

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import Docker from 'dockerode';
import {randomUUID} from 'node:crypto';
const docker=new Docker(),base='http://127.0.0.1:8080';
const fixture=JSON.parse(await fs.readFile('/srv/smaartex-code/secrets/app/acceptance-state.json','utf8'));
const id=fixture.a,managerKey=(await fs.readFile('/srv/smaartex-code/secrets/app/manager_key','utf8')).trim(),brokerKey=(await fs.readFile('/srv/smaartex-code/secrets/app/broker_key','utf8')).trim();
const managerIp=(await docker.getContainer('smaartex-manager').inspect()).NetworkSettings.Networks['smaartex-app'].IPAddress,brokerIp=(await docker.getContainer('smaartex-broker').inspect()).NetworkSettings.Networks['smaartex-app'].IPAddress;
const broker=await fetch(`http://${brokerIp}:8082/status`,{headers:{authorization:'Bearer '+brokerKey}}).then(r=>r.json());
if(broker.status!=='disconnected'){console.log('BLOCKED: this specific test requires a disconnected broker; use chatgpt-live.mjs after connecting.');process.exit(2);}
let cookie='',csrf='';
async function api(route,method='GET',body){const response=await fetch(base+route,{method,headers:{origin:base,cookie,'x-csrf-token':csrf,...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const data=await response.json();return {status:response.status,data,headers:response.headers};}
async function ok(route,method='GET',body){const r=await api(route,method,body);assert.equal(r.status,200,`${method} ${route}: ${r.status}`);return r.data;}
async function manager(method,params){const response=await fetch(`http://${managerIp}:3002/workspaces/${id}/codex/rpc`,{method:'POST',headers:{authorization:'Bearer '+managerKey,'content-type':'application/json'},body:JSON.stringify({method,params})});const data=await response.json();return {status:response.status,data};}
async function restartAgent(){const policy=await ok(`/api/workspaces/${id}/policy`);assert.equal(policy.forbidden,false);await ok(`/api/workspaces/${id}/policy`,'POST',{digest:policy.digest});}
const login=await api('/api/auth/login','POST',{username:'acceptance-a',password:fixture.password});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];csrf=login.data.csrfToken;
try{
  await ok(`/api/workspaces/${id}/start`,'POST',{});
  const {thread:first}=await ok(`/api/workspaces/${id}/codex/threads`,'POST',{title:'Empty thread regression',model:'gpt-5.4'});
  const fresh=await ok(`/api/workspaces/${id}/codex/threads/${first.id}`);assert.equal(fresh.thread.codex_thread_id,first.codex_thread_id);assert.deepEqual(fresh.thread.turns,[]);
  assert.equal((await manager('thread/resume',{threadId:first.codex_thread_id})).status,200);
  assert.equal((await api(`/api/workspaces/${id}/codex/threads/${first.id}/turn`,'POST',{text:'Do not run: broker is disconnected.',requestId:randomUUID()})).status,409);
  await ok(`/api/workspaces/${id}/codex/threads/${first.id}`,'DELETE');
  const {thread:empty}=await ok(`/api/workspaces/${id}/codex/threads`,'POST',{title:'Unpersisted empty thread regression',model:'gpt-5.4'});
  await restartAgent();assert.equal((await api(`/api/workspaces/${id}/codex/threads/${empty.id}`)).status,409);
  await ok(`/api/workspaces/${id}/codex/threads/${empty.id}`,'DELETE');
  const {thread}=await ok(`/api/workspaces/${id}/codex/threads`,'POST',{title:'Local history test — no inference',model:'gpt-5.4'});
  assert.equal((await manager('thread/resume',{threadId:thread.codex_thread_id})).status,200);
  const marker='LOCAL_HISTORY_'+randomUUID();
  const started=await manager('turn/start',{threadId:thread.codex_thread_id,text:`${marker}. Local persistence test only. Do not execute tools.`});assert.equal(started.status,200);
  await new Promise(resolve=>setTimeout(resolve,1000));
  await manager('turn/interrupt',{threadId:thread.codex_thread_id,turnId:started.data.turn.id});
  await restartAgent();
  const history=await ok(`/api/workspaces/${id}/codex/threads/${thread.id}`);assert.ok(JSON.stringify(history).includes(marker));
  assert.equal((await manager('thread/resume',{threadId:thread.codex_thread_id})).status,200);
  await fs.writeFile('tests/manager-thread-evidence.json',JSON.stringify({date:new Date().toISOString(),realInference:false,results:[{id:'FRESH-THREAD',status:'PASS',detail:'Control-plane reads a native empty thread and manager reuses it without invalid resume; disconnected public turn is rejected.'},{id:'EMPTY-THREAD-RESTART',status:'PASS',detail:'An unpersisted empty thread after app-server restart returns explicit 409 and can still be archived.'},{id:'LOCAL-HISTORY-RESTART',status:'PASS',detail:'A real Codex user turn intentionally interrupted against a disconnected broker persists and resumes across an app-server restart; no successful inference is claimed.'}]},null,2));
  console.log('PASS: fresh-thread flow, empty-thread archive, disconnected turn guard and real local history persistence. No inference performed.');
}finally{await api('/api/auth/logout','POST',{}).catch(()=>{});}

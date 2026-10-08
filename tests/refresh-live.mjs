// Real post-authorization test. Only broker-safe timestamps/rotation booleans
// are inspected; OAuth records, vault keys and OAuth credentials are never read.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import Docker from 'dockerode';
import WebSocket from 'ws';
import {classifyInferenceLimit} from '../services/auth-broker/quota.mjs';

const base=process.env.APP_PUBLIC_URL||'http://127.0.0.1:8080',origin=new URL(base).origin;
const docker=new Docker(),evidenceFile=new URL('./refresh-live-evidence.json',import.meta.url);
const wait=process.argv.includes('--wait'),deadline=Date.now()+90*60*1000;
const report={date:new Date().toISOString(),mode:'live-not-fixture',realInferenceAttempted:false,results:[]};
const clients=[],started=new Set();let aborted=false;
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{aborted=true;});
const pause=async(ms)=>{if(aborted)throw safe('Acceptance interrupted');await new Promise(resolve=>setTimeout(resolve,Math.min(ms,30000)));if(aborted)throw safe('Acceptance interrupted');};
const safe=(message,blocked=false)=>Object.assign(new Error(message),{safeMessage:message,blocked});
const digest=value=>createHash('sha256').update(value).digest('hex');
async function save(){await fs.writeFile(evidenceFile,JSON.stringify(report,null,2)+'\n',{mode:0o600});}
async function record(id,status,detail,metadata={}){report.results.push({id,status,detail,...metadata});await save();console.log(`${status} ${id}: ${detail}`);}

class Client {
  constructor(username,password){this.username=username;this.password=password;this.cookie='';this.csrf='';}
  async request(route,method='GET',body){
    const response=await fetch(base+route,{method,headers:{origin,...(this.cookie?{cookie:this.cookie}:{}),...(this.csrf?{'x-csrf-token':this.csrf}:{}),...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(90000)});
    let data={};try{data=await response.json();}catch{}
    return {status:response.status,data,headers:response.headers};
  }
  async ok(route,method='GET',body){const r=await this.request(route,method,body);if(r.status>=300)throw Object.assign(safe(r.status===429?'Provider inference limit blocks this verification':`Authenticated platform API returned HTTP ${r.status}`,r.status===429),{safeStatus:r.status,safeErrorCode:r.status===429?'provider_limit':undefined});return r.data;}
  async login(){const r=await this.request('/api/auth/login','POST',{username:this.username,password:this.password});if(r.status!==200)throw safe('Acceptance profile login failed');this.cookie=r.headers.get('set-cookie').split(';')[0];this.csrf=r.data.csrfToken;this.password=undefined;clients.push(this);}
  async turn(workspace,thread,file,marker){
    const socket=new WebSocket(base.replace(/^http/,'ws')+`/ws/workspaces/${workspace}/codex`,{headers:{cookie:this.cookie,origin},maxPayload:16*1024*1024});
    let turnId;const completed=new Map();let resolveTurn,rejectTurn;
    const completion=new Promise((resolve,reject)=>{resolveTurn=resolve;rejectTurn=reject;});completion.catch(()=>{});
    const timer=setTimeout(()=>rejectTurn(safe('Real post-refresh turn exceeded five minutes')),300000);
    socket.on('message',raw=>{let message;try{message=JSON.parse(raw.toString());}catch{return;}const p=message.params||{};if(p.threadId!==thread.codex_thread_id)return;
      if(message.method==='runtime/requestUserInput')rejectTurn(safe('Post-refresh acceptance unexpectedly requested interactive input'));
      if(message.method==='turn/completed'&&p.turn?.id){completed.set(p.turn.id,p.turn);if(p.turn.id===turnId)resolveTurn(p.turn);}
    });
    socket.on('error',()=>rejectTurn(safe('Authenticated Codex WebSocket failed')));
    socket.on('close',()=>rejectTurn(safe('Authenticated Codex WebSocket closed before completion')));
    try{
      await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',()=>reject(safe('Cannot open authenticated Codex WebSocket')));});
      const text=`This is the authorized OAuth-refresh acceptance in this existing session. Use the local command tool to run exactly node /workspace/${file}. Do not create, edit, delete or stage files, do not commit, and do not access the network or remote services. Verify the fresh execution output. Reply with exactly the marker printed by that program, with no other text.`;
      const accepted=await this.ok(`/api/workspaces/${workspace}/codex/threads/${thread.id}/turn`,'POST',{text,requestId:randomUUID(),model:'gpt-5.5'});
      turnId=accepted.turn?.id;if(!turnId)throw safe('Codex did not return a post-refresh turn identifier');
      assert.equal(accepted.model,'gpt-5.5');
      if(completed.has(turnId))resolveTurn(completed.get(turnId));
      const turn=await completion;if(turn.status!=='completed'){
        const info=turn.error?.codexErrorInfo,code=typeof info==='string'?info:info&&Object.keys(info)[0];
        const limit=classifyInferenceLimit({...turn.error,code});
        throw Object.assign(safe(limit?limit.status==='usage_limit'?'ChatGPT plan usage limit prevented the post-refresh inference; authorization may still be connected.':'ChatGPT rate limit prevented the post-refresh inference; retry after the cooldown.':'Real post-refresh turn did not complete successfully',!!limit),{safeTurnStatus:turn.status,safeErrorCode:limit?.error});
      }
      // Validate the accepted turn's persisted items, never replayed prior text.
      const history=await this.ok(`/api/workspaces/${workspace}/codex/threads/${thread.id}`);
      const current=history.thread?.turns?.find(item=>item.id===turnId);
      if(!current)throw safe('Completed post-refresh turn was not present in persisted history');
      assert.ok(current.items.some(item=>item.type==='commandExecution'&&item.command.includes(file)&&item.exitCode===0&&item.aggregatedOutput?.includes(marker)),'The new turn must contain successful execution of the existing smoke program');
      assert.ok(current.items.some(item=>item.type==='agentMessage'&&item.text.trim()===marker),'The new turn must reply with its own smoke marker');
      assert.ok(!current.items.some(item=>item.type==='fileChange'),'No file edit may occur in the post-refresh turn');
      return {turnId,commandVerified:true,replyVerified:true};
    }finally{clearTimeout(timer);socket.close();}
  }
}

try{
  const baseline=JSON.parse(await fs.readFile(new URL('./chatgpt-live-evidence.json',import.meta.url),'utf8'));
  if(!baseline.results.some(r=>r.id==='AUTH-01'&&r.status==='PASS')||!Number.isFinite(Date.parse(baseline.date)))throw safe('A successful two-workspace real ChatGPT acceptance is required first',true);
  const brokerKey=(await fs.readFile('/srv/smaartex-code/secrets/app/broker_key','utf8')).trim();
  async function broker(route,method='GET'){
    const state=await docker.getContainer('smaartex-broker').inspect(),ip=state.NetworkSettings.Networks['smaartex-app'].IPAddress;
    const response=await fetch(`http://${ip}:8082${route}`,{method,headers:{authorization:'Bearer '+brokerKey},signal:AbortSignal.timeout(60000)});
    let data={};try{data=await response.json();}catch{}
    if(!response.ok)throw Object.assign(safe(`Internal broker returned HTTP ${response.status}`),{safeStatus:response.status});
    return data;
  }
  const provesRotation=status=>(status.connected===true||status.status==='connected')&&status.lastRefreshProof?.accessTokenRotated===true&&status.lastRefreshProof?.refreshTokenRotated===true&&Date.parse(status.lastRefreshProof.at)>=Date.parse(baseline.date);
  let status=await broker('/status'),refreshPosted=false,lastSchedule='';
  while(!provesRotation(status)){
    if(!['connected','refreshing','usage_limit','rate_limited'].includes(status.status))throw safe('ChatGPT is not connected; administrator action is required before refresh acceptance',true);
    const scheduled=status.earliestRefreshAt||status.nextRefresh;
    const due=Date.parse(scheduled)+5000;
    if(!Number.isFinite(due))throw safe('Broker did not provide a safe refresh schedule',true);
    if(scheduled!==lastSchedule){
      lastSchedule=scheduled;report.refreshSchedule={earliestRefreshAt:status.earliestRefreshAt||null,nextRefresh:status.nextRefresh||null,attemptNotBefore:new Date(due).toISOString()};await save();
      console.log(`Refresh is permitted after ${new Date(due).toISOString()}; waiting uses broker-safe metadata only.`);
    }
    if(Date.now()>=due&&status.status!=='refreshing'){
      if(refreshPosted)throw safe('The permitted refresh did not prove rotation of both tokens',true);
      status=await broker('/refresh','POST');refreshPosted=true;
      if(!provesRotation(status))throw safe('The permitted refresh did not prove rotation of both tokens',true);
      continue;
    }
    if(!wait)throw safe('The provider refresh window has not opened; rerun with --wait or after the recorded time',true);
    if(Date.now()>=deadline)throw safe('Refresh acceptance reached its 90-minute wait limit',true);
    await pause(Math.max(1000,Math.min(30000,due-Date.now())));status=await broker('/status');
  }
  report.refreshProof={at:status.lastRefreshProof.at,accessTokenRotated:true,refreshTokenRotated:true,refreshRequestedByThisTest:refreshPosted};
  await record('AUTH-02-ROTATION','PASS','The central broker reports a real post-acceptance refresh with both credentials rotated.',{refreshedAt:status.lastRefreshProof.at});
  if(['usage_limit','rate_limited'].includes(status.status))throw Object.assign(safe('OAuth remains connected and token rotation is proven, but the provider quota currently blocks the post-refresh turn checks',true),{safeErrorCode:status.error});
  if(['usage_limit','rate_limited'].includes(status.status))throw Object.assign(safe('ChatGPT authorization is connected, but its inference quota is cooling down; retry after the provider limit clears.',true),{safeErrorCode:status.status==='usage_limit'?'chatgpt_usage_limit':'chatgpt_rate_limit'});

  const fixture=JSON.parse(await fs.readFile('/srv/smaartex-code/secrets/app/acceptance-state.json','utf8'));
  const admin=new Client('acceptance-admin',fixture.password);await admin.login();
  for(const key of ['a','b']){
    if(aborted)throw safe('Acceptance interrupted');
    const client=new Client(`acceptance-${key}`,fixture.password),workspace=fixture[key];await client.login();
    if(!/^[0-9a-f-]{36}$/.test(workspace||''))throw safe('Acceptance workspace identifier is unavailable');
    const initial=await client.ok(`/api/workspaces/${workspace}`),wasRunning=initial.runtime?.status==='running';
    if(initial.runtime?.activeTurn||initial.runtime?.terminals)throw safe('Acceptance workspace is busy; it was left undisturbed',true);
    if(!wasRunning){
      const health=await admin.ok('/api/admin/system/health'),manager=health.services?.manager;
      if(!manager?.ok||(manager.workspaces||[]).filter(w=>w.status==='running').length>=Number(manager.maxRunning))throw safe('All runtime slots are occupied; owner workspaces were left undisturbed',true);
      await client.ok(`/api/workspaces/${workspace}/start`,'POST',{});started.add({client,workspace});
    }
    const threads=await client.ok(`/api/workspaces/${workspace}/codex/threads`);
    const thread=threads.threads?.find(t=>t.title===`ChatGPT acceptance ${key.toUpperCase()}`&&t.model==='gpt-5.5');
    if(!thread)throw safe('A pre-existing verified GPT-5.5 acceptance session is required',true);
    const file=`chatgpt-smoke-${key}.mjs`,before=await client.ok(`/api/workspaces/${workspace}/files?type=read&path=${file}`);
    const markers=[...new Set(before.content.match(new RegExp(`SMAARTEX_${key.toUpperCase()}_[0-9a-f-]{36}`,'g'))||[])];
    if(markers.length!==1)throw safe('The existing smoke program must contain one unambiguous acceptance marker');
    report.realInferenceAttempted=true;await save();
    const result=await client.turn(workspace,thread,file,markers[0]);
    const after=await client.ok(`/api/workspaces/${workspace}/files?type=read&path=${file}`);assert.equal(digest(after.content),digest(before.content));
    await record(`AUTH-02-THREAD-${key.toUpperCase()}`,'PASS','Existing isolated Codex session executed its unchanged smoke program and returned its own marker after token rotation.',{model:'gpt-5.5',...result});
    if(!wasRunning){await client.ok(`/api/workspaces/${workspace}/stop`,'POST',{});for(const item of started)if(item.workspace===workspace)started.delete(item);}
  }
  await record('AUTH-02','PASS','Both existing GPT-5.5 workspace sessions completed real local-tool turns after the central OAuth token pair rotated. No new login or credential distribution was used.');
}catch(error){
  await record('AUTH-02',error.blocked?'BLOCKED':'FAIL',error.safeMessage||'Post-refresh acceptance failed its real runtime assertions; no credentials or raw model payload were logged.',{httpStatus:Number.isInteger(error.safeStatus)?error.safeStatus:undefined,turnStatus:error.safeTurnStatus,errorCode:error.safeErrorCode});
  process.exitCode=error.blocked?2:1;
}finally{
  for(const {client,workspace}of started)try{await client.ok(`/api/workspaces/${workspace}/stop`,'POST',{});}catch{await record('REFRESH-CLEANUP','FAIL','A test workspace could not be returned to its original stopped state.');process.exitCode=1;}
  for(const client of clients)await client.request('/api/auth/logout','POST',{}).catch(()=>{});
  report.finishedAt=new Date().toISOString();await save();
}

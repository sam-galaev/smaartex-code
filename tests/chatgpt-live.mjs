// Real, opt-in post-authorization acceptance. No model responses are simulated.
// Run as root after the owner connects ChatGPT. Exit 2 means a genuine blocker.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import Docker from 'dockerode';
import WebSocket from 'ws';
import {classifyInferenceLimit} from '../services/auth-broker/quota.mjs';

const run=promisify(execFile),docker=new Docker();
const base=process.env.APP_PUBLIC_URL||'http://127.0.0.1:8080';
const origin=new URL(base).origin;
const evidenceFile=new URL('./chatgpt-live-evidence.json',import.meta.url);
const report={date:new Date().toISOString(),mode:'live-not-fixture',realInferenceAttempted:false,results:[]};
const clients=[];
const cleanup=[];
async function record(id,status,detail,metadata={}){report.results.push({id,status,detail,...metadata});await fs.writeFile(evidenceFile,JSON.stringify(report,null,2)+'\n');console.log(`${status} ${id}: ${detail}`);}
class Client {
  constructor(username,password){this.username=username;this.password=password;this.cookie='';this.csrf='';}
  async request(route,method='GET',body){const response=await fetch(base+route,{method,headers:{origin,...(this.cookie?{cookie:this.cookie}:{}),...(this.csrf?{'x-csrf-token':this.csrf}:{}),...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(90000)});let data={};try{data=await response.json();}catch{}return {status:response.status,data,headers:response.headers};}
  async ok(route,method='GET',body){const response=await this.request(route,method,body);if(response.status>=300)throw Object.assign(new Error(`Authenticated API returned HTTP ${response.status}`),{safeStatus:response.status,blockedQuota:response.status===429,safeErrorCode:response.status===429?'provider_limit':undefined});return response.data;}
  async login(){const response=await this.request('/api/auth/login','POST',{username:this.username,password:this.password});if(response.status!==200)throw new Error('Acceptance profile login failed');this.cookie=response.headers.get('set-cookie').split(';')[0];this.csrf=response.data.csrfToken;this.password=undefined;clients.push(this);}
  async turn(workspace,thread,text,model){
    const socket=new WebSocket(base.replace(/^http/,'ws')+`/ws/workspaces/${workspace}/codex`,{headers:{cookie:this.cookie,origin},maxPayload:16*1024*1024});
    let turnId=null,output='';const completed=new Map();let completeResolve,completeReject;
    const completion=new Promise((resolve,reject)=>{completeResolve=resolve;completeReject=reject;});
    // Register immediately: Codex can complete before POST returns.
    const timer=setTimeout(()=>completeReject(new Error('Real Codex turn exceeded five minutes')),300000);
    completion.catch(()=>{});
    socket.on('message',raw=>{let message;try{message=JSON.parse(raw.toString());}catch{return;}const p=message.params||{};if(p.threadId!==thread.codex_thread_id)return;
      if(message.method==='runtime/requestUserInput'){completeReject(new Error('Acceptance task unexpectedly requested interactive input'));return;}
      if(message.method==='item/agentMessage/delta')output+=p.delta||'';
      if(message.method==='turn/completed'&&p.turn?.id){completed.set(p.turn.id,p.turn);if(p.turn.id===turnId)completeResolve(p.turn);}
    });
    socket.on('error',()=>completeReject(new Error('Authenticated Codex WebSocket failed')));
    socket.on('close',()=>completeReject(new Error('Authenticated Codex WebSocket closed before completion')));
    try{
      await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',()=>reject(new Error('Cannot open authenticated Codex WebSocket')));});
      const accepted=await this.ok(`/api/workspaces/${workspace}/codex/threads/${thread.id}/turn`,'POST',{text,requestId:randomUUID(),...(model?{model}:{})});
      turnId=accepted.turn?.id;if(!turnId)throw new Error('Real Codex did not return a turn identifier');
      if(completed.has(turnId))completeResolve(completed.get(turnId));
      const turn=await completion;if(turn.status!=='completed'){const text=String(turn.error?.message||'');const status=text.match(/status (\d{3})/i);const info=turn.error?.codexErrorInfo,code=typeof info==='string'?info:info&&Object.keys(info)[0],limit=classifyInferenceLimit({...turn.error,code});throw Object.assign(new Error('Real Codex turn did not complete successfully'),{safeTurnStatus:turn.status,safePolicyRejected:text.includes('Privacy policy violation'),safeUpstreamStatus:status?Number(status[1]):undefined,blockedQuota:!!limit,safeErrorCode:limit?.error});}
      return {output,turnId};
    }finally{clearTimeout(timer);socket.close();}
  }
}

try{
  const fixture=JSON.parse(await fs.readFile('/srv/smaartex-code/secrets/app/acceptance-state.json','utf8'));
  const admin=new Client('acceptance-admin',fixture.password);await admin.login();
  const initial=await admin.ok('/api/admin/openai/status');
  if(initial.status!=='connected'){
    const limited=['usage_limit','rate_limited'].includes(initial.status);
    await record('AUTH-01','BLOCKED',limited?'ChatGPT authorization remains connected, but a provider inference limit is active; retry after its cooldown.':'The owner has not completed a compatible ChatGPT-plan authorization; no inference attempted.',{brokerStatus:initial.status,errorCode:limited?initial.status==='usage_limit'?'chatgpt_usage_limit':'chatgpt_rate_limit':undefined});
    await record('AUTH-02','BLOCKED',limited?'Provider inference limits prevent the post-refresh turn proof; credentials do not need to be replaced.':'A connected renewable ChatGPT-plan session is required to test token rotation.');
    await record('CODEX-LOCAL-TOOLS','BLOCKED',limited?'Provider inference quota is required for real local tool acceptance.':'Real code creation, execution and commits require the owner ChatGPT authorization.');
    process.exitCode=2;
  }else{
    const health=await admin.ok('/api/admin/system/health');
    const runtime=health.services?.manager;
    const otherRunning=(runtime?.workspaces||[]).filter(w=>w.status==='running'&&![fixture.a,fixture.b].includes(w.id)).length;
    if(!runtime?.ok||Number(runtime.maxRunning)-otherRunning<2)throw Object.assign(new Error('Acceptance requires two free workspace slots'),{blockedCapacity:true});
    const cases=[];
    for(const key of ['a','b']){
      if(!/^[0-9a-f-]{36}$/.test(fixture[key]||''))throw new Error('Acceptance workspace identifier is unavailable');
      const client=new Client(`acceptance-${key}`,fixture.password);await client.login();const workspace=fixture[key];
      await client.ok(`/api/workspaces/${workspace}/start`,'POST',{});
      if(!runtime.workspaces.some(w=>w.id===workspace&&w.status==='running'))cleanup.push({client,workspace});
      const policy=await client.ok(`/api/workspaces/${workspace}/policy`);if(policy.forbidden||!policy.approved)throw new Error('Review the acceptance workspace policy before this test');
      const catalog=await client.ok(`/api/workspaces/${workspace}/codex/models`);
      const candidate=catalog.models.find(m=>m.isDefault)||catalog.models[0];
      const model=process.env.LIVE_CODEX_MODEL||candidate?.model||candidate?.id;
      if(!model)throw new Error('No Codex model is available');
      const {thread}=await client.ok(`/api/workspaces/${workspace}/codex/threads`,'POST',{title:`ChatGPT acceptance ${key.toUpperCase()}`,model});
      const marker=`SMAARTEX_${key.toUpperCase()}_${randomUUID()}`,file=`chatgpt-smoke-${key}.mjs`;
      cases.push({key,client,workspace,thread,marker,file,model});
    }
    report.realInferenceAttempted=true;
    await Promise.all(cases.map(async c=>{
      const prompt=`This is an authorized acceptance test in the current /workspace only. Create ${c.file} as a tiny JavaScript ES module that prints exactly ${c.marker}. Run it with Node and verify its output. Stage only that file and create a local Git commit with message exactly ${c.marker}, using the existing Git author configuration. Do not push or call GitHub, do not change any other file, and do not access external services. Finish by replying with exactly ${c.marker}.`;
      const result=await c.client.turn(c.workspace,c.thread,prompt,c.model);assert.ok(result.output.includes(c.marker),'Real assistant output must contain its isolated marker');
      const read=await c.client.ok(`/api/workspaces/${c.workspace}/files?type=read&path=${c.file}`);assert.ok(read.content.includes(c.marker));
      const container=`smaartex-ws-${c.workspace}-shell`;
      const execution=await run('docker',['exec',container,'node',`/workspace/${c.file}`],{timeout:15000,maxBuffer:65536});assert.equal(execution.stdout.trim(),c.marker);
      const commit=await run('docker',['exec',container,'git','log','-1','--format=%s','--',c.file],{timeout:15000,maxBuffer:65536});assert.equal(commit.stdout.trim(),c.marker);
    }));
    await record('AUTH-01','PASS','Two independent workspace app-servers completed real ChatGPT-plan turns through one central broker.');
    await record('CODEX-LOCAL-TOOLS','PASS','In both workspaces Codex created JavaScript, executed it and made a real local Git commit under the configured identity.');
    for(const [index,c]of cases.entries()){
      const foreign=cases[1-index];assert.equal((await c.client.request(`/api/workspaces/${c.workspace}/codex/threads/${foreign.thread.id}`)).status,404);
      const own=await c.client.ok(`/api/workspaces/${c.workspace}/codex/threads/${c.thread.id}`);assert.ok(JSON.stringify(own).includes(c.marker));assert.ok(!JSON.stringify(own).includes(foreign.marker));
    }
    await record('ISO-01-02','PASS','Persisted real Codex histories contain only their own markers; foreign thread identifiers are rejected.');

    const broker=await docker.getContainer('smaartex-broker').inspect(),ip=broker.NetworkSettings.Networks['smaartex-app'].IPAddress;
    const brokerKey=(await fs.readFile('/srv/smaartex-code/secrets/app/broker_key','utf8')).trim();
    const refresh=await fetch(`http://${ip}:8082/refresh`,{method:'POST',headers:{authorization:'Bearer '+brokerKey},signal:AbortSignal.timeout(60000)});
    let refreshed={};try{refreshed=await refresh.json();}catch{}
    if(!refresh.ok||refreshed.status!=='connected'){
      await record('AUTH-02','BLOCKED','The broker could not complete an authorized refresh; inspect administrator connection status without copying credentials.');process.exitCode=2;
    }else if(!refreshed.lastRefresh||refreshed.lastRefresh===initial.lastRefresh){
      await record('AUTH-02','BLOCKED','No new refresh occurred. The broker respects earliest_refresh_at; retry when provider refresh timing permits.',{nextRefresh:refreshed.nextRefresh||null});process.exitCode=2;
    }else{
      const proof=refreshed.lastRefreshProof;
      if(!proof?.accessTokenRotated||!proof?.refreshTokenRotated){await record('AUTH-02','BLOCKED','A refresh timestamp changed, but rotation of both credentials is not proven by broker-safe metadata.');process.exitCode=2;}
      else{
        await Promise.all(cases.map(c=>c.client.turn(c.workspace,c.thread,`Run node /workspace/${c.file}. Do not change files or use the network. Reply with exactly ${c.marker}.`,c.model)));
        await record('AUTH-02','PASS','The single broker refreshed and verified rotation of both tokens; both existing Codex threads then completed another real turn.',{refreshedAt:proof.at});
      }
    }
    for(const c of cases){
      await c.client.ok(`/api/workspaces/${c.workspace}/stop`,'POST',{});await c.client.ok(`/api/workspaces/${c.workspace}/start`,'POST',{});
      const history=await c.client.ok(`/api/workspaces/${c.workspace}/codex/threads/${c.thread.id}`);assert.ok(JSON.stringify(history).includes(c.marker));
      const resumed=await c.client.turn(c.workspace,c.thread,`Run node /workspace/${c.file}, then reply with exactly ${c.marker}. Do not change any file or access the network.`,c.model);assert.ok(resumed.output.includes(c.marker));
    }
    await record('PERSIST-CODEX','PASS','Both real Codex histories resumed successfully after stopping and restarting their workspace containers.');
    await record('GIT-02','BLOCKED','Remote GitHub push and PR still require separately authorized GitHub identities; this test does not initiate remote writes.');
  }
}catch(error){
  if(error.blockedCapacity){await record('AUTH-01','BLOCKED','Two acceptance workspace slots are required. Existing owner workspaces were left running; stop them explicitly before retrying this test.');await record('AUTH-02','BLOCKED','The two-workspace acceptance prerequisite could not run because runtime capacity is occupied.');process.exitCode=2;}
  else{await record('CHATGPT-LIVE',error.blockedQuota?'BLOCKED':'FAIL',error.blockedQuota?'The ChatGPT provider reported an inference usage/rate limit; OAuth authorization may still be connected. Retry after the provider cooldown.':'Real acceptance did not complete. Inspect the authenticated workspace UI; no model payload, credentials or raw upstream error were logged.',{httpStatus:Number.isInteger(error.safeStatus)?error.safeStatus:undefined,turnStatus:error.safeTurnStatus,privacyRejected:error.safePolicyRejected,upstreamStatus:error.safeUpstreamStatus,errorCode:error.safeErrorCode});process.exitCode=error.blockedQuota?2:1;}
}finally{
  for(const {client,workspace}of cleanup.reverse())await client.ok(`/api/workspaces/${workspace}/stop`,'POST',{}).catch(async()=>{await record('ACCEPTANCE-CLEANUP','FAIL','A test workspace could not be returned to its original stopped state; stop that acceptance workspace in the dashboard.');process.exitCode=1;});
  for(const client of clients)await client.request('/api/auth/logout','POST',{}).catch(()=>{});
}

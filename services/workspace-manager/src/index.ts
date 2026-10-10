import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import Docker from 'dockerode';
import { timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {ZodError,z} from 'zod';
import {readReleases,updateWindow,nextUpdateWindow,validTimezone,type UpdateState} from './updates.ts';
import { CodexBridge } from './codex.ts';
import {ensureArchiveArtifactDirectory,withArchiveArtifactDirectory,assertAgentCanReadArchiveArtifact} from './archive-artifacts.ts';
import {conversationMode,modeSettings,type SavedPlan} from '../../../packages/shared/workflow.ts';
import {registerWorkflowRoutes,isWorkflowBusy} from './workflow.ts';
import {SessionLock} from './session-lock.ts';
import { cleanModelCatalog, requireVerifiedThreadModel, selectCleanModel, type CatalogModel } from '../../../packages/shared/clean-models.ts';
import type {ContextUsage} from '../../../packages/shared/context-usage.ts';

const root=process.env.DATA_ROOT||'/srv/smaartex-code';
const policyRoot=process.env.HOST_POLICY_ROOT||'/opt/smaartex-code/docker/workspace/policy';
const image=process.env.WORKSPACE_IMAGE||'smaartex-workspace:0.161.0-capabilities-v1';
const maxRunning=Number(process.env.MAX_RUNNING_WORKSPACES||2);
const memory=Number(process.env.WORKSPACE_MEMORY_MB||768)*1024*1024;
const memoryFor=(role:'shell'|'agent')=>Number(process.env[role==='shell'?'SHELL_MEMORY':'AGENT_MEMORY']||memory);
const cpusFor=(role:'shell'|'agent')=>Number(process.env[role==='shell'?'SHELL_CPUS':'AGENT_CPUS']||1)*1000000000;
const docker=new Docker({socketPath:'/var/run/docker.sock'});
const key=(await fs.readFile(process.env.MANAGER_KEY_FILE||'/run/secrets/manager_key','utf8')).trim();
const app=Fastify({logger:false,bodyLimit:3*1024*1024});
await app.register(websocket,{options:{maxPayload:1024*1024}});
type Record={id:string,ownerId:string,slot:number,createdAt:string,lastActiveAt:string,deletedAt?:string,approvedDigest?:string,manualStopped?:boolean,threads:string[],archivedThreads?:string[],threadReplacements?:{[threadId:string]:string},threadModels?:{[threadId:string]:string},threadPlans?:{[threadId:string]:SavedPlan},threadContextUsage?:{[threadId:string]:ContextUsage},freshThreads?:{[threadId:string]:any},agentReadOnly?:boolean,agentImage?:string,codexVersion?:string,timezone?:string,update?:UpdateState};
const registryFile=path.join(root,'manager','registry.json');
await fs.mkdir(path.dirname(registryFile),{recursive:true,mode:0o700});
let registry:Record[]=[];
try{registry=JSON.parse(await fs.readFile(registryFile,'utf8'));}catch(e:any){if(e.code!=='ENOENT')throw e;}
let lock=Promise.resolve();
async function serial<T>(fn:()=>Promise<T>):Promise<T>{const old=lock;let unlock!:()=>void;lock=new Promise(r=>unlock=r);await old;try{return await fn();}finally{unlock();}}
let persistence=Promise.resolve();
async function persist(){persistence=persistence.catch(()=>{}).then(async()=>{const temp=registryFile+'.tmp',file=await fs.open(temp,'w',0o600);try{await file.writeFile(JSON.stringify(registry));await file.sync();}finally{await file.close();}await fs.rename(temp,registryFile);const dir=await fs.open(path.dirname(registryFile),'r');try{await dir.sync();}finally{await dir.close();}});return persistence;}
const agents=new Map<string,CodexBridge>();
const terminals=new Map<string,Set<any>>();
const updating=new Set<string>();
const inflight=new Map<string,number>();
const initializing=new Map<string,Promise<CodexBridge>>();
const accessChanges=new Set<string>();
const runtimeLock=new SessionLock();
const codexSerial=<T>(id:string,fn:()=>Promise<T>)=>runtimeLock.run(id,fn);
function fail(message:string,statusCode=400):never{throw Object.assign(new Error(message),{statusCode});}
function uuid(value:unknown):string{if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))fail('Invalid workspace identifier');return value.toLowerCase();}
function record(id:unknown,includeDeleted=false){const r=registry.find(x=>x.id===uuid(id));if(!r||r.deletedAt&&!includeDeleted)fail('Workspace not found',404);return r;}
function resolveThreadReplacement(r:Record,threadId:string){const seen=new Set<string>();let current=threadId;while(r.threadReplacements?.[current]&&!seen.has(current)){seen.add(current);current=r.threadReplacements[current];}return current;}
function names(r:Record){return {shell:`smaartex-ws-${r.id}-shell`,agent:`smaartex-ws-${r.id}-agent`,shellNet:`smaartex-ws-${r.id}-shell`,agentNet:`smaartex-ws-${r.id}-agent`};}
function auth(req:any){const actual=Buffer.from((req.headers.authorization||'').replace(/^Bearer /,''));const expected=Buffer.from(key);if(actual.length!==expected.length||!timingSafeEqual(actual,expected))fail('Unauthorized',401);}
app.addHook('onRequest',async(req:any)=>{
 if(req.url.split('?')[0]!=='/healthz')auth(req);
 const id=req.url.match(/^(?:\/ws)?\/workspaces\/([0-9a-f-]{36})\//)?.[1];
 if(id&&!req.url.endsWith('/status')){if(updating.has(id))fail('Codex is updating; retry shortly',503);if(!req.url.startsWith('/ws/')){inflight.set(id,(inflight.get(id)||0)+1);req.workspaceLease=id;}}
});
app.addHook('onResponse',async(req:any)=>{if(req.workspaceLease)inflight.set(req.workspaceLease,Math.max(0,(inflight.get(req.workspaceLease)||1)-1));});
app.setErrorHandler((e:any,req,reply)=>{const privacy=typeof e.message==='string'&&e.message.startsWith('Privacy policy violation'),status=e instanceof ZodError?400:privacy?409:e.statusCode||500,safeCode=e?.code==='ARCHIVE_ARTIFACT_PATH_UNSAFE'?'ARCHIVE_ARTIFACT_PATH_UNSAFE':undefined;process.stderr.write(JSON.stringify({service:'workspace-manager',event:'runtime.error',route:req.routeOptions.url,status})+'\n');reply.code(status).send({error:e instanceof ZodError?'Некорректные параметры запроса':privacy?'Privacy policy violation / unsupported Codex version':e.statusCode?e.message:'Runtime operation failed',...(safeCode?{code:safeCode}:{})});});
app.get('/healthz',async()=>({ok:true,service:'workspace-manager'}));
async function inspect(name:string){try{return await docker.getContainer(name).inspect();}catch(e:any){if(e.statusCode===404)return null;throw e;}}
async function command(r:Record,cmd:string[],input?:string,containerType:'shell'|'agent'='shell',timeout=15000):Promise<{stdout:string,stderr:string,code:number}>{
  const container=docker.getContainer(names(r)[containerType]);
  const exec=await container.exec({Cmd:cmd,AttachStdout:true,AttachStderr:true,AttachStdin:input!==undefined,Tty:false,User:'1000:1000',WorkingDir:'/workspace'});
  const stream:any=await exec.start({hijack:true,stdin:input!==undefined});
  const stdout=new PassThrough(),stderr=new PassThrough();docker.modem.demuxStream(stream,stdout,stderr);
  let out='',err='';stdout.on('data',x=>{out+=x.toString();if(out.length>4*1024*1024)stream.destroy();});stderr.on('data',x=>{err+=x.toString();if(err.length>65536)stream.destroy();});
  if(input!==undefined)stream.end(input);
  await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>{stream.destroy();reject(new Error('Runtime command timed out'));},timeout);stream.on('end',()=>{clearTimeout(timer);resolve();});stream.on('error',(e:any)=>{clearTimeout(timer);reject(e);});});
  const state=await exec.inspect();return {stdout:out,stderr:err,code:state.ExitCode??1};
}
async function file(r:Record,request:any){await ensureRunning(r);const result=await command(r,['python3','/usr/local/lib/smaartex-files.py'],JSON.stringify(request));let answer;try{answer=JSON.parse(result.stdout);}catch{fail('File operation failed',500);}if(!answer.ok)fail(answer.error||'Project operation refused',answer.code===2?404:400);r.lastActiveAt=new Date().toISOString();return answer.result;}
async function directory(p:string){await fs.mkdir(p,{recursive:true,mode:0o700});await fs.chown(p,1000,1000);}
async function diskGuard(){const s=await fs.statfs(root);if(s.bavail*s.bsize<2*1024*1024*1024)fail('Less than 2 GiB of disk remains; free space before starting workspaces',507);}
async function createStorage(r:Record){
  const base=path.join(root,'workspaces',r.id),git=path.join(root,'users',r.ownerId,'git');
  for(const p of ['project','shell-home','agent-home','codex-home'])await directory(path.join(base,p));
  await ensureArchiveArtifactDirectory(path.join(root,'workspaces'),r.id);
  for(const p of ['','gh','ssh'])await directory(path.join(git,p));
  const config=path.join(git,'gitconfig');try{await fs.writeFile(config,'[init]\n\tdefaultBranch = main\n[safe]\n\tdirectory = /workspace\n',{flag:'wx',mode:0o600});await fs.chown(config,1000,1000);}catch(e:any){if(e.code!=='EEXIST')throw e;}
  for(const role of ['shell','agent']){await directory(path.join(base,`${role}-home`,'.config'));}
}
async function ensureNetwork(r:Record,role:'shell'|'agent'){
  const netName=names(r)[role+'Net' as 'shellNet'|'agentNet'];
  try{await docker.getNetwork(netName).inspect();}catch(e:any){if(e.statusCode!==404)throw e;await docker.createNetwork({Name:netName,Driver:'bridge',Internal:true,EnableIPv6:false,Labels:{'smaartex.managed':'true','smaartex.workspace':r.id},IPAM:{Config:[{Subnet:`10.203.${r.slot*2+(role==='agent'?1:0)}.0/28`}]}});}
  const net=docker.getNetwork(netName),subnet=`10.203.${r.slot*2+(role==='agent'?1:0)}`;
  for(const service of ['smaartex-egress','smaartex-preview',...(role==='agent'?['smaartex-broker']:[])]){
    const state=await inspect(service);if(!state)throw new Error('Required workspace service is unavailable');
    const endpoint=state.NetworkSettings.Networks[netName],address=`${subnet}.${service==='smaartex-egress'?2:service==='smaartex-preview'?4:3}`;
    if(endpoint&&endpoint.IPAddress!==address)throw new Error('Workspace network requires managed migration');
    if(!endpoint)await net.connect({Container:service,EndpointConfig:{Aliases:[service==='smaartex-broker'?'auth-broker':service],IPAMConfig:{IPv4Address:address}}});
  }
}
async function createContainer(r:Record,role:'shell'|'agent'){
  const n=names(r);if(await inspect(n[role]))return;
  const base=path.join(root,'workspaces',r.id),git=path.join(root,'users',r.ownerId,'git');
  const access=role==='agent'&&r.agentReadOnly?'ro':'rw';
  const binds=[`${base}/project:/workspace:${access}`,`${base}/${role}-home:/home/dev:rw`,`${git}:/home/dev/.git:${access}`,`${git}/gh:/home/dev/.config/gh:${access}`,`${git}/ssh:/home/dev/.ssh:${access}`];
  if(role==='agent')binds.push(`${base}/codex-home:/home/dev/.codex:rw`);
  await docker.createContainer({name:n[role],Image:role==='agent'?(r.agentImage||image):image,User:'1000:1000',WorkingDir:'/workspace',Cmd:['sleep','infinity'],Env:['HOME=/home/dev','USER=dev','LANG=C.UTF-8','TERM=xterm-256color','CODEX_HOME=/home/dev/.codex','GH_CONFIG_DIR=/home/dev/.config/gh','GIT_CONFIG_GLOBAL=/home/dev/.git/gitconfig','HTTP_PROXY=http://smaartex-egress:3128','HTTPS_PROXY=http://smaartex-egress:3128','http_proxy=http://smaartex-egress:3128','https_proxy=http://smaartex-egress:3128','NO_PROXY=localhost,127.0.0.1,auth-broker','no_proxy=localhost,127.0.0.1,auth-broker',...(role==='agent'?['LOCAL_BROKER_PLACEHOLDER=local']:[])],Labels:{'smaartex.managed':'true','smaartex.workspace':r.id,'smaartex.owner':r.ownerId,'smaartex.role':role},NetworkingConfig:{EndpointsConfig:{[n[role+'Net' as 'shellNet'|'agentNet']]:{IPAMConfig:{IPv4Address:`10.203.${r.slot*2+(role==='agent'?1:0)}.5`}}}},HostConfig:{Binds:binds,NetworkMode:n[role+'Net' as 'shellNet'|'agentNet'],ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true'],Memory:memoryFor(role),MemorySwap:memoryFor(role),NanoCpus:cpusFor(role),PidsLimit:256,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=256m,mode=1777'},RestartPolicy:{Name:'no'},LogConfig:{Type:'json-file',Config:{'max-size':'5m','max-file':'2'}}}});
}
async function ensureRunning(r:Record,explicit=false){return serial(async()=>{
  if(explicit){r.manualStopped=false;await persist();}
  else if(r.manualStopped)fail('Workspace was stopped explicitly; use Start before opening files, terminal or Codex',409);
  const n=names(r),s=await inspect(n.shell),a=await inspect(n.agent);
  // Compose recreations detach shared service containers from dynamic networks.
  for(const role of ['shell','agent'] as const)await ensureNetwork(r,role);
  if(!s?.State.Running||!a?.State.Running){
    await diskGuard();
    const live=await docker.listContainers({filters:JSON.stringify({label:['smaartex.managed=true','smaartex.role=shell']})});
    if(!s?.State.Running&&live.length>=maxRunning)fail('Concurrent workspace limit reached; stop another workspace',409);
    await createStorage(r);
    try{for(const role of ['shell','agent'] as const){await createContainer(r,role);const c=docker.getContainer(n[role]);if(!(await c.inspect()).State.Running)await c.start();}}
    catch(error){for(const name of [n.shell,n.agent]){const c=await inspect(name);if(c?.State.Running)await docker.getContainer(name).stop({t:5}).catch(()=>{});}throw error;}
  }
  await sweepArchiveArtifacts(r);
  r.lastActiveAt=new Date().toISOString();await persist();return {status:'running'};
});}
async function sweepArchiveArtifacts(r:Record){
  await withArchiveArtifactDirectory(path.join(root,'workspaces'),r.id,async access=>{
    for(const name of await fs.readdir(access.directoryFdPath)){if(!/^[0-9a-f-]{36}\.txt(?:\.tmp)?$/i.test(name))continue;const file=access.childPath(name),stat=await fs.lstat(file).catch(()=>null);if(stat?.isSymbolicLink()||stat?.isFile()&&Date.now()-stat.mtimeMs>60*60*1000)await fs.unlink(file).catch(()=>{});}
  });
}
async function stop(r:Record,reason:'manual'|'idle'='manual'){return serial(async()=>{if(reason==='idle'&&(await status(r)).busy)return {status:'running',skipped:'busy'};r.manualStopped=r.manualStopped===true||reason==='manual';await persist();agents.get(r.id)?.close(1008,'Workspace stopped');agents.delete(r.id);for(const stream of terminals.get(r.id)||[]){stream.smaartexPeer?.close(1008,'Workspace stopped');stream.destroy();}terminals.delete(r.id);for(const name of [names(r).shell,names(r).agent]){const s=await inspect(name);if(s?.State.Running)await docker.getContainer(name).stop({t:15});}return {status:'stopped'};});}
async function setAgentAccess(r:Record,readOnly:boolean){
  await ensureRunning(r);
  return serial(async()=>{
    const current=await inspect(names(r).agent),project=current?.Mounts?.find((mount:any)=>mount.Destination==='/workspace');
    if(project&&project.RW===!readOnly){r.agentReadOnly=readOnly;return;}
    if(agents.get(r.id)?.busy)fail('Остановите текущую задачу перед сменой режима',409);
    if(isWorkflowBusy(r.id))fail('Дождитесь завершения операции Git',409);
    accessChanges.add(r.id);
    try{
    const previous=agents.get(r.id);if(previous){r.freshThreads={...(r.freshThreads||{}),...Object.fromEntries(previous.freshThreads)};previous.close(1012,'Conversation permissions changed');agents.delete(r.id);}
    await initializing.get(r.id)?.catch(()=>{});
    if(current)await docker.getContainer(current.Id).remove({force:true});
    r.agentReadOnly=readOnly;await persist();await createContainer(r,'agent');await docker.getContainer(names(r).agent).start();
    const checked=await inspect(names(r).agent),mount=checked?.Mounts?.find((entry:any)=>entry.Destination==='/workspace');
    if(!mount||mount.RW!==!readOnly)fail('Не удалось применить права доступа проекта. Ход не запущен.',409);
    }finally{accessChanges.delete(r.id);}
  });
}
async function status(r:Record){
  const n=names(r),s=await inspect(n.shell),a=await inspect(n.agent);let hasProcesses=false;const version=r.codexVersion||a?.Config.Image.match(/:(\d+\.\d+\.\d+)/)?.[1]||null;
  for(const c of [s,a])if(c?.State.Running){const top:any=await docker.getContainer(c.Id).top({ps_args:'-eo pid,args'});hasProcesses ||= (top.Processes||[]).some((row:string[])=>{const cmd=row.slice(1).join(' ');return !/^((\/usr\/bin\/)?tini\b|sleep infinity$|codex app-server\b|.*\/codex app-server\b|.*codex-code-mode-host(?: |$)|ps -eo pid,args$)/.test(cmd);});}
  return {id:r.id,ownerId:r.ownerId,codexVersion:version,agentImage:r.agentImage||image,update:r.update||null,timezone:r.timezone||null,nextUpdateAt:nextUpdateWindow(r.timezone),status:s?.State.Running&&a?.State.Running?'running':'stopped',manualStopped:!!r.manualStopped,lastActiveAt:r.lastActiveAt,busy:hasProcesses||!!agents.get(r.id)?.busy||!!terminals.get(r.id)?.size,hasProcesses,terminals:terminals.get(r.id)?.size||0,activeTurn:!!agents.get(r.id)?.busy,deletedAt:r.deletedAt||null};
}
async function policy(r:Record){const p=await file(r,{action:'policy'});return {...p,approved:p.files.length===0||r.approvedDigest===p.digest,canApprove:!p.forbidden};}
async function readyAgent(r:Record){
  await ensureRunning(r);const p=await policy(r);
  const globalCheck=await command(r,['python3','-c','import json,os; paths=["/home/dev/AGENTS.md","/home/dev/AGENTS.override.md","/home/dev/.codex/AGENTS.md","/home/dev/.codex/AGENTS.override.md","/home/dev/.codex/auth.json","/home/dev/.codex/hooks.json"]; print(json.dumps([p for p in paths if os.path.lexists(p)]))'],undefined,'agent');
  if(globalCheck.code!==0||JSON.parse(globalCheck.stdout).length)fail('Privacy policy violation: global instructions, hooks or credentials in agent home',409);
  if(p.forbidden)fail('Project contains forbidden Codex/MCP/hooks configuration; remove or quarantine it before running Codex',409);
  if(!p.approved)fail('Review project instructions before running Codex',409);
  if(agents.get(r.id)?.ready)return agents.get(r.id)!;
  if(initializing.has(r.id))return initializing.get(r.id)!;
  const version=await command(r,['codex','--version'],undefined,'agent');const actual=version.stdout.trim().match(/^codex-cli (\d+\.\d+\.\d+)$/)?.[1];if(version.code!==0||!actual||(r.codexVersion&&r.codexVersion!==actual))fail('Unexpected Codex runtime version',409);r.codexVersion=actual;
  if(agents.get(r.id)?.ready)return agents.get(r.id)!;if(initializing.has(r.id))return initializing.get(r.id)!;
  const operation=(async()=>{r.threadContextUsage={};await persist();const bridge=new CodexBridge(docker,docker.getContainer(names(r).agent),async(id)=>{if(!r.threads.includes(id)){r.threads.push(id);await persist();}},async(id,plan)=>{r.threadPlans??={};r.threadPlans[id]=plan;await persist();},r.threadPlans,{saved:{},onUpdate:async(id,usage)=>{r.threadContextUsage??={};if(usage)r.threadContextUsage[id]=usage;else delete r.threadContextUsage[id];await persist();}});bridge.version=actual;bridge.freshThreads=new Map(Object.entries(r.freshThreads||{}));agents.set(r.id,bridge);try{await bridge.start(false);return bridge;}catch(e:any){bridge.close();agents.delete(r.id);if(e.message?.startsWith('Privacy policy violation'))fail(e.message,409);throw e;}finally{initializing.delete(r.id);}})();initializing.set(r.id,operation);return operation;
}
async function availableCleanModels(bridge:CodexBridge){
  const models:CatalogModel[]=[],seen=new Set<string>();let cursor:string|undefined;
  do{
    const page=await bridge.call('model/list',{limit:100,...(cursor?{cursor}:{})});
    if(!Array.isArray(page.data))fail('Codex returned an invalid model catalog',409);
    models.push(...page.data);cursor=page.nextCursor||undefined;
    if(cursor){if(seen.has(cursor)||seen.size>=100)fail('Codex model catalog pagination failed',409);seen.add(cursor);}
  }while(cursor);
  const catalog=cleanModelCatalog(models);
  for(const id of ['gpt-6-astra','gpt-6-luna']){const model=catalog.find(m=>m.model===id);if(!model)fail(`Required model ${id} is unavailable`,409);if(!model.supportedReasoningEfforts?.some((e:any)=>e.reasoningEffort==='medium'))fail(`Required model ${id} does not support medium reasoning`,409);}
  return catalog;
}
app.post('/workspaces/:id/create',async(req:any)=>{
  const id=uuid(req.params.id),ownerId=uuid(req.body?.ownerId);
  return serial(async()=>{const existing=registry.find(x=>x.id===id);if(existing){if(existing.ownerId!==ownerId||existing.deletedAt)fail('Workspace identifier already registered',409);return {id,status:'stopped'};}
  const slot=Array.from({length:120},(_,i)=>i).find(i=>!registry.some(r=>r.slot===i));if(slot===undefined)fail('Workspace registry capacity reached',409);
  await diskGuard();const candidate=(await readReleases(root)).candidate;const r:Record={id,ownerId,slot,createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),threads:[],...(candidate?{agentImage:candidate.imageId,codexVersion:candidate.version}:{})};await createStorage(r);registry.push(r);await persist();return {id,status:'stopped'};});
});
app.post('/workspaces/:id/start',async(req:any)=>ensureRunning(record(req.params.id),true));
app.post('/workspaces/:id/stop',async(req:any)=>stop(record(req.params.id),req.body?.reason==='idle'?'idle':'manual'));
app.get('/workspaces/:id/status',async(req:any)=>status(record(req.params.id)));
app.post('/workspaces/:id/activity',async(req:any)=>{const r=record(req.params.id);r.lastActiveAt=new Date().toISOString();await persist();return {ok:true};});
app.delete('/workspaces/:id',async(req:any)=>{const r=record(req.params.id);await stop(r);r.deletedAt=new Date().toISOString();await persist();return {quarantined:true};});
app.post('/workspaces/:id/restore',async(req:any)=>{const r=record(req.params.id,true);delete r.deletedAt;await persist();return {restored:true};});
app.get('/health',async()=>({ok:true,codexUpdates:await readReleases(root),maxRunning,memoryPerContainerMiB:memory/1024/1024,workspaces:await Promise.all(registry.filter(r=>!r.deletedAt).map(status)),disk:await fs.statfs(root).then(s=>({availableBytes:s.bavail*s.bsize,totalBytes:s.blocks*s.bsize,warning:s.bavail*s.bsize<5*1024*1024*1024}))}));
app.post('/workspaces/:id/codex/archive-artifacts',async(req:any,reply:any)=>{
 const r=record(req.params.id),v=z.object({artifactId:z.string().uuid(),text:z.string().min(1).max(2_500_000)}).strict().parse(req.body);
 await ensureRunning(r);
 return withArchiveArtifactDirectory(path.join(root,'workspaces'),r.id,async access=>{
  const file=access.childPath(`${v.artifactId}.txt`);let installed=false;
  try{
   const handle=await fs.open(file,fsConstants.O_WRONLY|fsConstants.O_CREAT|fsConstants.O_EXCL|fsConstants.O_NOFOLLOW,0o400);installed=true;
   try{await handle.writeFile(v.text);await handle.chown(1000,1000);await handle.chmod(0o400);const stat=await handle.stat();if(!stat.isFile()||stat.uid!==1000||stat.gid!==1000||(stat.mode&0o777)!==0o400)throw new Error('ARCHIVE_ARTIFACT_UNREADABLE');}finally{await handle.close();}
   const stat=await fs.lstat(file);if(stat.isSymbolicLink()||!stat.isFile()||stat.uid!==1000||stat.gid!==1000||(stat.mode&0o777)!==0o400)throw new Error('ARCHIVE_ARTIFACT_UNREADABLE');
   const containerPath=`/home/dev/.cache/smaartex/archive-summary/${v.artifactId}.txt`;
   await assertAgentCanReadArchiveArtifact(containerPath,(args)=>command(r,args,undefined,'agent'));
   return {artifactId:v.artifactId,path:containerPath};
  }catch(error:any){if(installed)await fs.unlink(file).catch(()=>{});if(error?.code==='ARCHIVE_ARTIFACT_UNREADABLE')return reply.code(503).send({error:'Archive artifact is not readable by the workspace agent',code:'ARCHIVE_ARTIFACT_UNREADABLE'});throw error;}
 });
});
app.delete('/workspaces/:id/codex/archive-artifacts/:artifactId',async(req:any)=>{const r=record(req.params.id);const id=z.string().uuid().parse(req.params.artifactId);return withArchiveArtifactDirectory(path.join(root,'workspaces'),r.id,async access=>{await fs.unlink(access.childPath(`${id}.txt`)).catch((error:any)=>{if(error?.code!=='ENOENT')throw error;});return {ok:true};});});
app.put('/runtime/update-timezones',async(req:any)=>{
  if(!Array.isArray(req.body?.users))fail('Invalid timezones');
  for(const u of req.body.users){if(!validTimezone(u.timezone))continue;for(const r of registry.filter(r=>r.ownerId===u.id))r.timezone=u.timezone;}
  await persist();return {ok:true};
});
async function rollbackUpdate(r:Record){
  const u=r.update;if(!u?.previousImage)return;
  if(u.state==='preparing'){const existing=await inspect(names(r).agent);if(u.wasRunning&&existing&&!existing.State.Running)await docker.getContainer(names(r).agent).start();r.update={state:'failed',checkedAt:new Date().toISOString(),reason:'Interrupted update preparation; previous runtime preserved',version:u.version};await persist();return;}
  if(!u.snapshot)throw Error('Missing Codex rollback snapshot');
  const name=names(r).agent;const current=await inspect(name);if(current)await docker.getContainer(name).remove({force:true});
  agents.get(r.id)?.close();agents.delete(r.id);
  const home=path.join(root,'workspaces',r.id,'codex-home');
  await fs.rm(home,{recursive:true,force:true});await fs.cp(u.snapshot,home,{recursive:true,preserveTimestamps:true,verbatimSymlinks:true});
  async function own(p:string){await fs.lchown(p,1000,1000);for(const ent of await fs.readdir(p,{withFileTypes:true})){const child=path.join(p,ent.name);if(ent.isDirectory())await own(child);else await fs.lchown(child,1000,1000);}}await own(home);
  r.agentImage=u.previousImage;r.codexVersion=undefined;await createContainer(r,'agent');
  if(u.wasRunning)await docker.getContainer(name).start();
  r.update={state:'rolled_back',checkedAt:new Date().toISOString(),reason:u.reason||'Candidate failed validation; previous runtime and state restored',version:u.version,candidateImage:u.candidateImage};await persist();
}
app.post('/runtime/updates/apply',async(req:any)=>{
 const r=record(req.body?.workspaceId),now=new Date();
 if(!req.body?.bootstrap&&!updateWindow(r.timezone,now).open)return {state:'outside_window'};
 return serial(async()=>{
  const candidate=(await readReleases(root)).candidate;if(!candidate)fail('No verified Codex candidate',409);
  const old=await inspect(names(r).agent);
  if(old?.Image===candidate.imageId)return {state:'current'};
  const st=await status(r);
  if(st.busy||initializing.has(r.id)||(inflight.get(r.id)||0)>0){r.update={state:'deferred',checkedAt:now.toISOString(),reason:'Workspace is busy',version:candidate.version};await persist();return r.update;}
  if(!req.body?.bootstrap&&r.update?.state==='rolled_back'&&r.update.candidateImage===candidate.imageId)return r.update;
  const next=await docker.getImage(candidate.imageId).inspect();if(next.Id!==candidate.imageId)fail('Candidate image mismatch',409);
  updating.add(r.id);
  try{
    const wasRunning=!!old?.State.Running,previousImage=old?.Image||r.agentImage||image;
    await diskGuard();await ensureNetwork(r,'agent');
    r.update={state:'preparing',checkedAt:now.toISOString(),version:candidate.version,candidateImage:candidate.imageId,previousImage,wasRunning};await persist();
    agents.get(r.id)?.close();agents.delete(r.id);
    if(wasRunning)await docker.getContainer(names(r).agent).stop({t:15});
    const base=path.join(root,'workspaces',r.id),snapshot=path.join(root,'manager','rollback',r.id,Date.now().toString());
    await fs.mkdir(path.dirname(snapshot),{recursive:true,mode:0o700});await fs.cp(path.join(base,'codex-home'),snapshot,{recursive:true,preserveTimestamps:true,verbatimSymlinks:true});
    r.update={state:'applying',checkedAt:now.toISOString(),version:candidate.version,candidateImage:candidate.imageId,previousImage,snapshot,wasRunning};await persist();
    if(old)await docker.getContainer(names(r).agent).remove();
    r.agentImage=candidate.imageId;r.codexVersion=candidate.version;await createContainer(r,'agent');
    await docker.getContainer(names(r).agent).start();
    const probe=new CodexBridge(docker,docker.getContainer(names(r).agent),async()=>{});
    try{const version=await command(r,['codex','--version'],undefined,'agent');if(version.stdout.trim()!==`codex-cli ${candidate.version}`)throw Error('Candidate version mismatch');await probe.start(false);const catalog=await availableCleanModels(probe);if(!catalog.length)throw Error('Empty candidate catalog');}
    finally{probe.close();}
    if(!wasRunning)await docker.getContainer(names(r).agent).stop({t:15});
    r.update={state:'updated',checkedAt:new Date().toISOString(),version:candidate.version};await persist();
    return r.update;
  }catch(e:any){if(r.update)r.update.reason='Candidate validation failed: '+String(e.message).slice(0,180);if(r.update?.state==='applying'||r.update?.state==='preparing')await rollbackUpdate(r);else {r.update={state:'failed',checkedAt:new Date().toISOString(),version:candidate.version,reason:'Update preparation failed'};await persist();}return r.update;}
  finally{updating.delete(r.id);}
 });
});
app.get('/workspaces/:id/files',async(req:any)=>file(record(req.params.id),{action:'list',path:req.query.path||''}));
app.get('/workspaces/:id/file',async(req:any)=>file(record(req.params.id),{action:'read',path:req.query.path}));
app.put('/workspaces/:id/file',async(req:any)=>file(record(req.params.id),{action:'write',path:req.body?.path,content:req.body?.content}));
app.post('/workspaces/:id/files',async(req:any)=>file(record(req.params.id),{action:'create',path:req.body?.path,type:req.body?.type,content:req.body?.content}));
app.post('/workspaces/:id/rename',async(req:any)=>file(record(req.params.id),{action:'rename',path:req.body?.path,newPath:req.body?.newPath}));
app.delete('/workspaces/:id/files',async(req:any)=>file(record(req.params.id),{action:'delete',path:req.query.path}));
app.get('/workspaces/:id/policy',async(req:any)=>policy(record(req.params.id)));
app.post('/workspaces/:id/policy/approve',async(req:any)=>{const r=record(req.params.id),p=await policy(r);if(p.forbidden||p.digest!==req.body?.digest)fail('Policy changed or contains prohibited configuration',409);r.approvedDigest=p.digest;await persist();agents.get(r.id)?.close();agents.delete(r.id);return {approved:true};});
app.get('/workspaces/:id/git',async(req:any)=>{const r=record(req.params.id);await ensureRunning(r);const [name,email,branch,git,gh]=await Promise.all([command(r,['git','config','--global','user.name']),command(r,['git','config','--global','user.email']),command(r,['git','branch','--show-current']),command(r,['git','status','--short']),command(r,['gh','api','user','--jq','.login'])]);return {name:name.stdout.trim(),email:email.stdout.trim(),branch:branch.code===0?branch.stdout.trim():null,status:git.code===0?git.stdout:null,connected:gh.code===0,username:gh.code===0?gh.stdout.trim():null};});
app.put('/workspaces/:id/git',async(req:any)=>{const r=record(req.params.id);const {name,email}=req.body||{};if(typeof name!=='string'||!name.trim()||name.length>120||typeof email!=='string'||!/^\S+@\S+\.\S+$/.test(email)||email.length>254||/[\r\n\0]/.test(name+email))fail('Invalid Git identity');await ensureRunning(r);for(const [field,value] of [['user.name',name],['user.email',email]])if((await command(r,['git','config','--global',field,value])).code!==0)fail('Cannot write Git identity',500);return {saved:true};});
app.post('/workspaces/:id/preview-target',async(req:any)=>{
  const r=record(req.params.id),port=req.body?.port||3000,target=req.body?.target||'shell';
  if(port!==3000||!['shell','agent'].includes(target))fail('Only workspace preview port 3000 is allowed');
  const n=names(r),container=await inspect(n[target as 'shell'|'agent']);
  if(r.manualStopped||!container?.State.Running)fail('Workspace is stopped; start it from the dashboard before opening preview',409);
  // Preview HTTP/HMR retries are passive. They must never undo an explicit stop.
  await ensureNetwork(r,target as 'shell'|'agent');
  return {host:container.NetworkSettings.Networks[n[target+'Net' as 'shellNet'|'agentNet']].IPAddress,port};
});
registerWorkflowRoutes(app,{root,record,ensureRunning,command,busy:(id:string)=>!!agents.get(id)?.busy||accessChanges.has(id),transitioning:(id:string)=>accessChanges.has(id),readonly:(id:string)=>!!record(id).agentReadOnly});
app.post('/workspaces/:id/codex/rpc',async(req:any)=>codexSerial(uuid(req.params.id),async()=>{
  const r=record(req.params.id),method=req.body?.method,input=req.body?.params||{};
  if(!['thread/start','thread/list','thread/read','thread/resume','thread/archive','turn/start','turn/interrupt','model/list','runtime/audit','runtime/respond'].includes(method))fail('Codex operation is not permitted',403);
  if(typeof input.threadId==='string')input.threadId=resolveThreadReplacement(r,input.threadId);
  if(Object.hasOwn(input,'mode'))fail('Поле mode больше не поддерживается. Используйте planning.',400);
  const archivedRead=method==='thread/read'&&input.archiveRead===true;
  if(['thread/resume','turn/start','runtime/respond'].includes(method)&&r.archivedThreads?.includes(input.threadId))fail('Archived conversations are read-only; continue in a new chat',409);
  if(method!=='thread/start'&&method!=='thread/list'&&method!=='model/list'&&method!=='runtime/audit'&&!archivedRead&&(!r.threads.includes(input.threadId)))fail('Thread not found',404);
  // A legacy session can persist a model-specific tool backend. Never relabel
  // it or implicitly migrate it; its history remains readable/archivable.
  const previousModel=method==='thread/resume'||method==='turn/start'?requireVerifiedThreadModel(r.threadModels?.[input.threadId]):undefined;
  if(['thread/start','thread/resume','turn/start'].includes(method)&&('model' in input||'effort' in input))fail('Model and reasoning overrides are disabled by server policy',400);
  if(input.planning!==undefined&&typeof input.planning!=='boolean')fail('planning must be a boolean',400);
  const planning=input.planning??false;
  if(['thread/start','thread/resume','turn/start'].includes(method))await setAgentAccess(r,planning);
  const bridge=await readyAgent(r);let params:any={};
  if(method==='runtime/respond')return bridge.respond(input.threadId,String(input.requestId),input.answers);
  if(method==='runtime/audit')return bridge.audit();
  let selectedModel:string|undefined;let effort:string|undefined;
  if(['model/list','thread/start','thread/resume','turn/start'].includes(method)){
    const catalog=await availableCleanModels(bridge);
    if(method==='model/list')return {data:catalog,nextCursor:null,codexVersion:bridge.version,updatedAt:new Date().toISOString(),stale:false};
    // A model switch is applied explicitly by turn/start. Native resume of an
    // already loaded thread is read-only and must retain its actual model.
    const fixed=method==='thread/resume'?previousModel:'gpt-6-astra';
    selectedModel=selectCleanModel(catalog,fixed);
    effort='medium';
  }
  if(method==='thread/start'||method==='thread/resume'){await bridge.audit();params={cwd:'/workspace',approvalPolicy:'never',sandbox:'danger-full-access',developerInstructions:'',model:selectedModel,...(method==='thread/resume'?{threadId:input.threadId}:{})};}
  if(method==='thread/list')params={limit:100,cwd:'/workspace',archived:false};
  if(method==='thread/read')params={threadId:input.threadId,includeTurns:true};
  if(method==='thread/archive'){if(bridge.snapshot(input.threadId).activeTurn||[...bridge.activeChildren].some(id=>bridge.rootThread(id)===input.threadId))fail('Остановите выполнение перед архивированием сессии',409);params={threadId:input.threadId};}
  if(method==='turn/interrupt')params={threadId:input.threadId,turnId:input.turnId};
  if(method==='turn/start'){
    if(bridge.busy)fail('A Codex turn is already running',409);
    if(isWorkflowBusy(r.id))fail('Дождитесь завершения операции Git',409);
    conversationMode(input.mode);
    const prompt=typeof input.text==='string'?input.text:Array.isArray(input.input)?input.input.filter((x:any)=>x.type==='text'&&typeof x.text==='string').map((x:any)=>x.text).join('\n'):'';
    if(!prompt.trim()||prompt.length>100000)fail('Provide a prompt of 1 to 100000 characters');bridge.busy=true;try{await bridge.audit();}catch(error){bridge.busy=false;throw error;}
    params={threadId:input.threadId,input:[{type:'text',text:prompt,text_elements:[]}],model:selectedModel,effort:'medium',...modeSettings('discussion',selectedModel!,'medium',planning)};bridge.busy=true;
  }
  let result;try{result=await bridge.call(method,params);}catch(e:any){
    if(method==='turn/start')bridge.busy=false;
    if(/no rollout found|rollout.*not found|thread not loaded:|thread not found:|thread [0-9a-f-]{36} not found/i.test(e.message||'')){
      if(method==='thread/archive'){await bridge.forgetContextUsage(input.threadId);r.threads=r.threads.filter(id=>id!==input.threadId);if(r.threadModels)delete r.threadModels[input.threadId];if(r.freshThreads)delete r.freshThreads[input.threadId];bridge.freshThreads.delete(input.threadId);await persist();return {archived:true,empty:true};}
      if(method==='thread/read'||method==='thread/resume')fail('This empty thread has no saved history after runtime restart; create a new session',409);
    }
    if(method==='turn/start'&&planning&&/sandbox|permission|read.?only|collaboration/i.test(e.message||''))fail('Не удалось применить режим только для чтения. Ход не запущен.',409);
    throw e;
  }
  if(selectedModel){
    if(result.model!==undefined&&result.model!==selectedModel){bridge.close();agents.delete(r.id);fail('Codex returned a different model than the verified selection; create a new session',409);}
    const threadId=result.thread?.id||input.threadId;
    if(threadId){r.threadModels??={};r.threadModels[threadId]=selectedModel;}
    result.model=selectedModel;
  }
  if(result.replacedThreadId){const old=result.replacedThreadId;const replacement=result.thread.id;r.freshThreads??={};delete r.freshThreads[old];r.freshThreads[replacement]=result;r.threads=r.threads.filter(id=>id!==old);r.threadReplacements??={};for(const key of Object.keys(r.threadReplacements))if(r.threadReplacements[key]===old)r.threadReplacements[key]=replacement;r.threadReplacements[old]=replacement;if(r.threadModels)delete r.threadModels[old];await persist();}
  if((method==='thread/start'||method==='thread/resume')&&result.thread?.id&&!r.threads.includes(result.thread.id)){r.threads.push(result.thread.id);await persist();}
  if(method==='thread/list')result.data=(result.data||[]).filter((x:any)=>r.threads.includes(x.id)&&!r.archivedThreads?.includes(x.id));
  if(method==='thread/start'&&result.thread?.id){r.freshThreads??={};r.freshThreads[result.thread.id]=result;}
  if((method==='turn/start'||method==='thread/archive')&&r.freshThreads)delete r.freshThreads[input.threadId];
  if(method==='thread/archive'){r.archivedThreads??=[];if(!r.archivedThreads.includes(input.threadId))r.archivedThreads.push(input.threadId);if(r.threadModels)delete r.threadModels[input.threadId];if(r.threadPlans)delete r.threadPlans[input.threadId];bridge.plans.delete(input.threadId);await persist();}
  if(method==='thread/read'&&result.thread){
    if(Array.isArray(result.thread.turns))result.thread.turns=bridge.reconcileTurns(input.threadId,result.thread.turns);
    const saved=[...(result.thread.turns||[])].reverse().flatMap((turn:any)=>[...(turn.items||[])].reverse()).find((item:any)=>item.type==='plan'||item.type==='agentMessage'&&/<proposed_plan>/.test(item.text||''));
    if(!bridge.plans.get(input.threadId)?.last_plan&&saved){const current=bridge.snapshot(input.threadId);const plan={last_plan:String(saved.text||'').replace(/^\s*<proposed_plan>\s*|\s*<\/proposed_plan>\s*$/g,''),plan:current.plan,plan_explanation:current.plan_explanation};bridge.plans.set(input.threadId,plan);r.threadPlans??={};r.threadPlans[input.threadId]=plan;}
    Object.assign(result.thread,bridge.snapshot(input.threadId));
  }
  r.lastActiveAt=new Date().toISOString();await persist();return result;
}));
app.get('/ws/workspaces/:id/codex',{websocket:true},(socket,req:any)=>{
  let after=Number(req.query.after)||0;
  const collect=(raw:any)=>{try{const m=JSON.parse(raw.toString());if(m.type==='replay'&&Number.isSafeInteger(m.after))after=m.after;}catch{socket.close(1008);}};
  socket.on('message',collect);
  void(async()=>{const r=record(req.params.id),bridge=await codexSerial(r.id,()=>readyAgent(r));socket.off('message',collect);if(socket.readyState===1)bridge.attach(socket,after);})().catch(()=>socket.close(registry.find(r=>r.id===req.params.id)?.manualStopped?1008:1011,'Codex unavailable: check project policy and connection'));
});
app.get('/ws/workspaces/:id/terminal',{websocket:true},(socket,req:any)=>{
  let stream:any=null,exec:Docker.Exec|null=null,r:Record|null=null;let pending:string[]=[];let pendingBytes=0;
  let dimensions={w:120,h:30};
  socket.on('message',(raw:any)=>{try{const m=JSON.parse(raw.toString());if(m.type==='input'&&typeof m.data==='string'&&m.data.length<65536){if(stream){stream.write(m.data);if(r)r.lastActiveAt=new Date().toISOString();}else{pendingBytes+=m.data.length;if(pendingBytes>65536){socket.close(1009);return;}pending.push(m.data);}}if(m.type==='resize'&&Number.isInteger(m.cols)&&Number.isInteger(m.rows)&&m.cols>=10&&m.cols<=500&&m.rows>=2&&m.rows<=200){dimensions={w:m.cols,h:m.rows};if(exec)void exec.resize(dimensions).catch(()=>{});}}catch{socket.close(1008);}});
  socket.on('close',()=>{if(stream&&!stream.destroyed){stream.write('\x04');stream.end();}if(r)terminals.get(r.id)?.delete(stream);void persist();});
  void(async()=>{
    r=record(req.params.id);await ensureRunning(r);if(socket.readyState!==1)return;
    exec=await docker.getContainer(names(r).shell).exec({Cmd:['bash','--noprofile','--norc'],User:'1000:1000',WorkingDir:'/workspace',AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:true,Env:['TERM=xterm-256color']});
    stream=await exec.start({hijack:true,stdin:true,Tty:true});if(socket.readyState!==1||r.manualStopped){stream.end('\x04');if(r.manualStopped)socket.close(1008,'Workspace stopped');return;}stream.smaartexPeer=socket;if(!terminals.has(r.id))terminals.set(r.id,new Set());terminals.get(r.id)!.add(stream);
    stream.on('data',(chunk:any)=>{if(socket.readyState===1)socket.send(chunk,{binary:true});});stream.on('end',()=>socket.close(1000));stream.on('error',()=>socket.close(1011));
    await exec.resize(dimensions);for(const data of pending)stream.write(data);pending=[];
  })().catch(()=>socket.close(registry.find(r=>r.id===req.params.id)?.manualStopped?1008:1011,'Terminal unavailable'));
});
for(const r of registry)if(r.update?.state==='applying'||r.update?.state==='preparing')await rollbackUpdate(r);
const archiveDirectoryRepairs=await Promise.allSettled(registry.filter(r=>!r.deletedAt).map(sweepArchiveArtifacts));
const archiveDirectoryRepairFailures=archiveDirectoryRepairs.filter(result=>result.status==='rejected').length;
if(archiveDirectoryRepairFailures)process.stderr.write(JSON.stringify({service:'workspace-manager',event:'archive_artifact_directories_unavailable',count:archiveDirectoryRepairFailures})+'\n');
await app.listen({host:'0.0.0.0',port:Number(process.env.PORT||3002)});
async function reconcile(){for(const r of registry.filter(r=>!r.deletedAt)){try{if((await inspect(names(r).shell))?.State.Running)for(const role of ['shell','agent'] as const)await ensureNetwork(r,role);}catch{/* Services may still be starting; next operation and interval retry. */}}}
void serial(reconcile);setInterval(()=>{void serial(reconcile);},60000).unref();
setInterval(()=>{void Promise.allSettled(registry.filter(r=>!r.deletedAt).map(sweepArchiveArtifacts));},10*60*1000).unref();
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{for(const a of agents.values())a.close();void app.close().then(()=>process.exit(0));});

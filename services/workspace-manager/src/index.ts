import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import Docker from 'dockerode';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import {readRuntimeCommand} from './runtime-command.ts';
import {ZodError,z} from 'zod';
import {readReleases,updateWindow,nextUpdateWindow,validTimezone,type UpdateState} from './updates.ts';
import { CodexBridge } from './codex.ts';
import {ensureArchiveArtifactDirectory,withArchiveArtifactDirectory,assertAgentCanReadArchiveArtifact} from './archive-artifacts.ts';
import {conversationMode,modeSettings,type SavedPlan} from '../../../packages/shared/workflow.ts';
import {registerWorkflowRoutes,isWorkflowBusy} from './workflow.ts';
import {runPassiveWorkspaceRead,workspaceReadIsPassive,checkWorkspaceWake,workspaceStoppedError,idleStopSkipReason,stopWorkspaceRoles} from './workspace-idle.ts';
import {registerWorkspaceRequestLeases} from './workspace-request-leases.ts';
import {SessionLock} from './session-lock.ts';
import {bridgeForCodexOperation} from './codex-approval.ts';
import { cleanModelCatalog, requireVerifiedThreadModel, selectCleanModel, type CatalogModel } from '../../../packages/shared/clean-models.ts';
import type {ContextUsage} from '../../../packages/shared/context-usage.ts';
import {RUNTIME_ENVIRONMENT_LABEL,RUNTIME_ENVIRONMENT_VERSION,migrateRuntimeEnvironmentContainers,runtimeEnvironmentIsBusy,runtimeEnvironmentMigration} from './runtime-environment.ts';
import {WebsocketInitializationTracker} from './websocket-lifecycle.ts';
import {browserSecurityOptions,browserShmSize} from './runtime-security.ts';
import {createPackageSocket} from './package-api.ts';
import {PackageJobManager,validatePackageNames,type PackageImages} from './packages.ts';
import {FilePackageJobStore} from './package-store.ts';
import {DockerPackageBuilder} from './package-builder.ts';
import {ensureCapabilityImage} from './runtime-images.ts';
import {replacePackageContainers} from './package-apply.ts';
import {createRuntimeDiagnostics} from './runtime-diagnostics.ts';
import {withWorkspaceReady} from './workspace-readiness.ts';
import {isClientDisconnected} from './http-request-lifecycle.ts';

const root=process.env.DATA_ROOT||'/srv/smaartex-code';
const policyRoot=process.env.HOST_POLICY_ROOT||'/opt/smaartex-code/docker/workspace/policy';
const image=process.env.WORKSPACE_IMAGE||'smaartex-workspace:0.161.0-browser-packages-v1';
const egressContainer=process.env.EGRESS_CONTAINER||'smaartex-egress';
const previewContainer=process.env.PREVIEW_CONTAINER||'smaartex-preview';
const brokerContainer=process.env.BROKER_CONTAINER||'smaartex-broker';
const maxRunning=Number(process.env.MAX_RUNNING_WORKSPACES||2);
const memory=Number(process.env.WORKSPACE_MEMORY_MB||768)*1024*1024;
const memoryFor=(role:'shell'|'agent')=>Number(process.env[role==='shell'?'SHELL_MEMORY':'AGENT_MEMORY']||memory);
const cpusFor=(role:'shell'|'agent')=>Number(process.env[role==='shell'?'SHELL_CPUS':'AGENT_CPUS']||1)*1000000000;
const docker=new Docker({socketPath:process.env.WORKSPACE_DOCKER_SOCKET||'/var/run/docker.sock'});
const runtimeDiagnostics=createRuntimeDiagnostics();
const key=(await fs.readFile(process.env.MANAGER_KEY_FILE||'/run/secrets/manager_key','utf8')).trim();
const app=Fastify({logger:false,bodyLimit:3*1024*1024});
await app.register(websocket,{options:{maxPayload:1024*1024}});
type Record={id:string,ownerId:string,slot:number,createdAt:string,lastActiveAt:string,deletedAt?:string,approvedDigest?:string,manualStopped?:boolean,idleStopped?:boolean,threads:string[],archivedThreads?:string[],threadReplacements?:{[threadId:string]:string},threadModels?:{[threadId:string]:string},threadPlans?:{[threadId:string]:SavedPlan},threadContextUsage?:{[threadId:string]:ContextUsage},freshThreads?:{[threadId:string]:any},agentReadOnly?:boolean,agentImage?:string,codexVersion?:string,timezone?:string,update?:UpdateState,runtimeEnvironmentPending?:boolean,runtimeImages?:PackageImages,packageTransition?:{previousImages:PackageImages;nextImages:PackageImages}};
const registryFile=path.join(root,'manager','registry.json');
await fs.mkdir(path.dirname(registryFile),{recursive:true,mode:0o700});
let registry:Record[]=[];
try{registry=JSON.parse(await fs.readFile(registryFile,'utf8'));}catch(e:any){if(e.code!=='ENOENT')throw e;}
let lock=Promise.resolve();
let globalLockHolder:{operation:string;workspaceId?:string;startedAt:number}|null=null;
async function serial<T>(fn:()=>Promise<T>,operation='manager',workspaceId?:string):Promise<T>{
  const queuedAt=Date.now();const blocker=globalLockHolder;
  if(workspaceId)runtimeDiagnostics.emit(workspaceId,operation,'manager_serial','phase_started',{blockedBy:blocker?.operation||'queued',blockedByWorkspaceId:blocker?.workspaceId,blockedForMs:blocker?queuedAt-blocker.startedAt:0});
  const old=lock;let unlock!:()=>void;lock=new Promise(r=>unlock=r);await old;
  const holder={operation,workspaceId,startedAt:Date.now()};globalLockHolder=holder;
  if(workspaceId)runtimeDiagnostics.emit(workspaceId,operation,'manager_serial','lock_acquired',{queueWaitMs:holder.startedAt-queuedAt});
  try{return await (workspaceId?runtimeDiagnostics.measure(workspaceId,operation,'manager_serial_operation',fn):fn());}
  finally{if(globalLockHolder===holder)globalLockHolder=null;unlock();}
}
let persistence=Promise.resolve();
async function persist(){persistence=persistence.catch(()=>{}).then(async()=>{const temp=registryFile+'.tmp',file=await fs.open(temp,'w',0o600);try{await file.writeFile(JSON.stringify(registry));await file.sync();}finally{await file.close();}await fs.rename(temp,registryFile);const dir=await fs.open(path.dirname(registryFile),'r');try{await dir.sync();}finally{await dir.close();}});return persistence;}
const agents=new Map<string,CodexBridge>();
const terminals=new Map<string,Set<any>>();
const websocketInitializations=new WebsocketInitializationTracker();
const updating=new Set<string>();
const inflight=new Map<string,number>();
const initializing=new Map<string,Promise<CodexBridge>>();
const accessChanges=new Set<string>();
const runtimeLock=new SessionLock();
const safeCodexMethods=new Set(['thread/start','thread/list','thread/read','thread/resume','thread/archive','turn/start','turn/interrupt','model/list','runtime/audit','runtime/respond']);
const codexSerial=<T>(id:string,method:string,fn:()=>Promise<T>)=>{
  const queuedAt=Date.now();runtimeDiagnostics.emit(id,method,'codex_serial','phase_started');
  return runtimeLock.run(id,async()=>{
    runtimeDiagnostics.emit(id,method,'codex_serial','lock_acquired',{queueWaitMs:Date.now()-queuedAt});
    return runtimeDiagnostics.measure(id,method,'codex_operation',fn);
  });
};
const codexSerialCancellable=<T>(id:string,method:string,isCancelled:()=>boolean,onAcquire:()=>void,fn:()=>Promise<T>)=>{
  const queuedAt=Date.now();runtimeDiagnostics.emit(id,method,'codex_serial','phase_started');
  return runtimeLock.runCancellable(id,isCancelled,()=>{
    onAcquire();runtimeDiagnostics.emit(id,method,'codex_serial','lock_acquired',{queueWaitMs:Date.now()-queuedAt});
  },async()=>runtimeDiagnostics.measure(id,method,'codex_operation',fn)).then(result=>{
    if(result===undefined)runtimeDiagnostics.emit(id,method,'codex_serial','cancelled_before_operation',{queueWaitMs:Date.now()-queuedAt});
    return result;
  });
};
const packageStore=new FilePackageJobStore(path.join(root,'manager','packages'));
const packageSockets=new Map<string,Awaited<ReturnType<typeof createPackageSocket>>>();
const packageJobs=new PackageJobManager(packageStore,{
  build:async input=>{
    const r=record(input.workspaceId);await diskGuard();
    await serial(()=>ensureNetwork(r,'shell'),'package-build-network',r.id);
const builder=new DockerPackageBuilder({docker,proxyNetwork:names(r).shellNet,proxyUrl:'http://smaartex-egress:3128',builderIp:`10.203.${r.slot*2}.6`});
    return builder.build(input);
  },
  apply:async({workspaceId,images})=>applyPackageImages(record(workspaceId),images),
});
function packageSocketDirectory(r:Record){return path.join(root,'manager','package-sockets',r.id);}
function packageToken(r:Record,role:'shell'|'agent'){return createHmac('sha256',key).update(`workspace-packages:v1:${r.id}:${role}`).digest('hex');}
async function packageStatus(r:Record){
  const state=await packageJobs.getState(r.id);
  return {job:state?{id:state.jobId,state:state.status,packages:state.packages,error:state.error,updatedAt:state.updatedAt}:null,applied:state?.appliedPackages||[]};
}
async function baseRuntimeImages(r:Record):Promise<PackageImages>{
  const shell=(await docker.getImage(image).inspect()).Id;
  const agent=await ensureCapabilityImage(docker,shell,r.agentImage||shell);
  return {shell,agent};
}
async function requestPackages(r:Record,value:unknown){
  if(updating.has(r.id)||r.packageTransition)fail('Runtime update in progress; retry shortly',503);
  let packages:string[];try{packages=validatePackageNames(value);}catch{fail('Provide 1–50 valid Debian package names',400);}
  await diskGuard();
  const bases=await baseRuntimeImages(r);
  try{await packageJobs.request(r.id,packages!,bases);}catch(error:any){if(error.message==='A package job is already active for this workspace')fail(error.message,409);throw error;}
  process.stdout.write(JSON.stringify({service:'workspace-manager',event:'packages.requested',workspace:r.id,packages:packages!})+'\n');
  return packageStatus(r);
}
async function ensurePackageSocket(r:Record){
  if(packageSockets.has(r.id))return;
  const socket=await createPackageSocket({directory:packageSocketDirectory(r),tokens:{shell:packageToken(r,'shell'),agent:packageToken(r,'agent')},
    canInstall:role=>{record(r.id);return role==='shell'||!r.agentReadOnly;},
    install:packages=>workspaceLeases.run(r.id,()=>requestPackages(record(r.id),packages)),status:()=>packageStatus(record(r.id)),
  });
  packageSockets.set(r.id,socket);
}
async function refreshRuntimeImages(r:Record){
  const bases=await baseRuntimeImages(r),state=await packageJobs.getState(r.id);
  const installed=state?.appliedPackages||[];
  if(installed.length){
    if(state?.status==='applied'&&(state.baseImages?.shell!==bases.shell||state.baseImages?.agent!==bases.agent))await packageJobs.request(r.id,installed,bases);
    r.runtimeImages??=state?.appliedImages;
  }else if(!state||!['pending_restart'].includes(state.status))r.runtimeImages=bases;
  r.runtimeImages??=bases;
  await persist();
}
function fail(message:string,statusCode=400):never{throw Object.assign(new Error(message),{statusCode});}
function uuid(value:unknown):string{if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))fail('Invalid workspace identifier');return value.toLowerCase();}
function record(id:unknown,includeDeleted=false){const r=registry.find(x=>x.id===uuid(id));if(!r||r.deletedAt&&!includeDeleted)fail('Workspace not found',404);return r;}
function resolveThreadReplacement(r:Record,threadId:string){const seen=new Set<string>();let current=threadId;while(r.threadReplacements?.[current]&&!seen.has(current)){seen.add(current);current=r.threadReplacements[current];}return current;}
function names(r:Record){return {shell:`smaartex-ws-${r.id}-shell`,agent:`smaartex-ws-${r.id}-agent`,shellNet:`smaartex-ws-${r.id}-shell`,agentNet:`smaartex-ws-${r.id}-agent`};}
function auth(req:any){const actual=Buffer.from((req.headers.authorization||'').replace(/^Bearer /,''));const expected=Buffer.from(key);if(actual.length!==expected.length||!timingSafeEqual(actual,expected))fail('Unauthorized',401);}
app.addHook('onRequest',async(req:any)=>{
 if(req.url.split('?')[0]!=='/healthz')auth(req);
});
const workspaceLeases=registerWorkspaceRequestLeases(app,inflight,updating);
app.setErrorHandler((e:any,req,reply)=>{const privacy=typeof e.message==='string'&&e.message.startsWith('Privacy policy violation'),status=e instanceof ZodError?400:privacy?409:e.statusCode||500,safeCode=e?.code==='ARCHIVE_ARTIFACT_PATH_UNSAFE'?'ARCHIVE_ARTIFACT_PATH_UNSAFE':undefined;process.stderr.write(JSON.stringify({service:'workspace-manager',event:'runtime.error',route:req.routeOptions.url,status})+'\n');reply.code(status).send({error:e instanceof ZodError?'Некорректные параметры запроса':privacy?'Privacy policy violation / unsupported Codex version':e.statusCode?e.message:'Runtime operation failed',...(safeCode?{code:safeCode}:{})});});
app.get('/healthz',async()=>({ok:true,service:'workspace-manager'}));
async function inspect(name:string){try{return await docker.getContainer(name).inspect();}catch(e:any){if(e.statusCode===404)return null;throw e;}}
async function command(r:Record,cmd:string[],input?:string,containerType:'shell'|'agent'='shell',timeout=15000):Promise<{stdout:string,stderr:string,code:number}>{
  const container=docker.getContainer(names(r)[containerType]);
  const exec=await container.exec({Cmd:cmd,AttachStdout:true,AttachStderr:true,AttachStdin:input!==undefined,Tty:false,User:'1000:1000',WorkingDir:'/workspace'});
  return readRuntimeCommand(docker,exec,input,timeout);
}
async function file(r:Record,request:any,diagnosticMethod='workspace',workspaceReady=false){return withWorkspaceReady(workspaceReady,()=>ensureRunning(r,false,undefined,diagnosticMethod),async()=>{const result=await runtimeDiagnostics.measure(r.id,diagnosticMethod,'policy_file_command',()=>command(r,['python3','/usr/local/lib/smaartex-files.py'],JSON.stringify(request)));let answer;try{answer=JSON.parse(result.stdout);}catch{fail('File operation failed',500);}if(!answer.ok)fail(answer.error||'Project operation refused',answer.code===2?404:400);if(!workspaceReadIsPassive())r.lastActiveAt=new Date().toISOString();return answer.result;});}
async function directory(p:string){await fs.mkdir(p,{recursive:true,mode:0o700});await fs.chown(p,1000,1000);}
async function diskGuard(){const s=await fs.statfs(root);if(s.bavail*s.bsize<2*1024*1024*1024)fail('Less than 2 GiB of disk remains; free space before starting workspaces',507);}
async function createStorage(r:Record){
  await ensurePackageSocket(r);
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
  for(const service of [egressContainer,previewContainer,...(role==='agent'?[brokerContainer]:[])]){
    const state=await inspect(service);if(!state)throw new Error('Required workspace service is unavailable');
    const endpoint=state.NetworkSettings.Networks[netName],address=`${subnet}.${service===egressContainer?2:service===previewContainer?4:3}`;
    if(endpoint&&endpoint.IPAddress!==address)throw new Error('Workspace network requires managed migration');
    if(!endpoint)await net.connect({Container:service,EndpointConfig:{Aliases:[service===brokerContainer?'auth-broker':service===egressContainer?'smaartex-egress':'smaartex-preview'],IPAMConfig:{IPv4Address:address}}});
  }
}
async function createContainer(r:Record,role:'shell'|'agent',selectedImage?:string){
  const n=names(r);if(await inspect(n[role]))return;
  const base=path.join(root,'workspaces',r.id),git=path.join(root,'users',r.ownerId,'git');
  const access=role==='agent'&&r.agentReadOnly?'ro':'rw';
  const binds=[`${base}/project:/workspace:${access}`,`${base}/${role}-home:/home/dev:rw`,`${git}:/home/dev/.git:${access}`,`${git}/gh:/home/dev/.config/gh:${access}`,`${git}/ssh:/home/dev/.ssh:${access}`];
  if(role==='agent')binds.push(`${base}/codex-home:/home/dev/.codex:rw`);
  binds.push(`${packageSocketDirectory(r)}:/run/workspace-packages:ro`);
await docker.createContainer({name:n[role],Image:selectedImage||r.runtimeImages?.[role]||(role==='agent'?(r.agentImage||image):image),User:'1000:1000',WorkingDir:'/workspace',Entrypoint:['/usr/bin/tini','--'],Cmd:['sleep','infinity'],Env:['PATH=/home/dev/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','HOME=/home/dev','USER=dev','LANG=C.UTF-8','TERM=xterm-256color','CODEX_HOME=/home/dev/.codex','GH_CONFIG_DIR=/home/dev/.config/gh','GIT_CONFIG_GLOBAL=/home/dev/.git/gitconfig','HTTP_PROXY=http://smaartex-egress:3128','HTTPS_PROXY=http://smaartex-egress:3128','http_proxy=http://smaartex-egress:3128','https_proxy=http://smaartex-egress:3128','NO_PROXY=localhost,127.0.0.1,auth-broker','no_proxy=localhost,127.0.0.1,auth-broker','NODE_USE_ENV_PROXY=1',`WORKSPACE_PACKAGES_TOKEN=${packageToken(r,role)}`,'WORKSPACE_PACKAGES_SOCKET=/run/workspace-packages/api.sock',...(role==='agent'?['LOCAL_BROKER_PLACEHOLDER=local']:[])],Labels:{'smaartex.managed':'true','smaartex.workspace':r.id,'smaartex.owner':r.ownerId,'smaartex.role':role,[RUNTIME_ENVIRONMENT_LABEL]:RUNTIME_ENVIRONMENT_VERSION},NetworkingConfig:{EndpointsConfig:{[n[role+'Net' as 'shellNet'|'agentNet']]:{IPAMConfig:{IPv4Address:`10.203.${r.slot*2+(role==='agent'?1:0)}.5`}}}},HostConfig:{Binds:binds,NetworkMode:n[role+'Net' as 'shellNet'|'agentNet'],ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:browserSecurityOptions,ShmSize:browserShmSize,Memory:memoryFor(role),MemorySwap:memoryFor(role),NanoCpus:cpusFor(role),PidsLimit:256,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=256m,mode=1777'},RestartPolicy:{Name:'no'},LogConfig:{Type:'json-file',Config:{'max-size':'5m','max-file':'2'}}}});
}
function verifyPersistentMounts(r:Record,role:'shell'|'agent',container:any){
  if(container?.Config?.Labels?.['smaartex.managed']!=='true'||container.Config.Labels['smaartex.workspace']!==r.id||container.Config.Labels['smaartex.role']!==role)fail('Runtime migration refused: container identity did not match workspace',409);
  const base=path.join(root,'workspaces',r.id),git=path.join(root,'users',r.ownerId,'git');
  const access=role==='agent'&&r.agentReadOnly?'ro':'rw';
  const expected:[string,string,boolean][]=[
    ['/workspace',path.join(base,'project'),role==='shell'||!r.agentReadOnly],
    ['/home/dev',path.join(base,`${role}-home`),true],
    ['/home/dev/.git',git,access==='rw'],
    ['/home/dev/.config/gh',path.join(git,'gh'),access==='rw'],
    ['/home/dev/.ssh',path.join(git,'ssh'),access==='rw'],
  ];
  if(role==='agent')expected.push(['/home/dev/.codex',path.join(base,'codex-home'),true]);
  const binds=(container.Mounts||[]).filter((mount:any)=>mount.Type==='bind');
  // Older containers predate the scoped socket; validate it whenever present.
  if(binds.some((mount:any)=>mount.Destination==='/run/workspace-packages')||container.Config.Labels[RUNTIME_ENVIRONMENT_LABEL]===RUNTIME_ENVIRONMENT_VERSION)expected.push(['/run/workspace-packages',packageSocketDirectory(r),false]);
  for(const [destination,source,rw] of expected){
    const mount=binds.find((entry:any)=>entry.Destination===destination);
    if(mount?.Source!==source||mount.RW!==rw)fail('Runtime migration refused: persistent workspace mounts did not match',409);
  }
  if(binds.length!==expected.length)fail('Runtime migration refused: unexpected persistent mount',409);
}
async function ensureRunning(r:Record,explicit=false,websocketOwner?:number,diagnosticMethod='workspace'){return serial(async()=>{
  const passive=workspaceReadIsPassive();
  checkWorkspaceWake(r,explicit,passive);
  const n=names(r);
  // Older records lack an idle-stop marker. A background read never starts a stopped role.
  const initial=passive?{shell:await inspect(n.shell),agent:await inspect(n.agent)}:undefined;
  if(initial&&(!initial.shell?.State.Running||!initial.agent?.State.Running))throw workspaceStoppedError();
  if(r.packageTransition){
    if(!explicit)fail('Package image recovery is pending; use Start to restore the workspace first',409);
    await recoverPackageTransition(r);
  }
  await runtimeDiagnostics.measure(r.id,diagnosticMethod,'package_socket',()=>ensurePackageSocket(r));
  await runtimeDiagnostics.measure(r.id,diagnosticMethod,'runtime_image_preparation',()=>refreshRuntimeImages(r));
  const containers=await runtimeDiagnostics.measure(r.id,diagnosticMethod,'docker_preflight',async()=>{
    const shell=initial?initial.shell:await inspect(n.shell),agent=initial?initial.agent:await inspect(n.agent);
    // Compose recreations detach shared service containers from dynamic networks.
    for(const role of ['shell','agent'] as const)await ensureNetwork(r,role);
    return {shell,agent};
  });let s=containers.shell,a=containers.agent;
  if(explicit&&!s?.State.Running&&!a?.State.Running){
    const activity=await status(r);
    if(!runtimeEnvironmentIsBusy(activity,inflight.get(r.id)||0,websocketInitializations.count(r.id),false,initializing.has(r.id),accessChanges.has(r.id),isWorkflowBusy(r.id),activity.agentServerRunning&&!agents.has(r.id))){
      const packages=await packageJobs.applyPending(r.id);
      if(packages?.status==='pending_restart'&&packages.error)fail(packages.error,409);
      s=await inspect(n.shell);a=await inspect(n.agent);
    }
  }
  let migration=runtimeEnvironmentMigration({shell:s,agent:a},false,r.runtimeImages);
  let migrationDeferred=false;
  if(migration.stale.length){
    r.runtimeEnvironmentPending=true;await persist();
    let result:{stale:('shell'|'agent')[];deferred:boolean};
    if(updating.has(r.id))result={...migration,deferred:true};
    else {
      updating.add(r.id);
      try{
        const activity=await status(r);
        const ownsWebsocketStart=websocketOwner!==undefined&&websocketInitializations.owns(r.id,websocketOwner);
        const busy=runtimeEnvironmentIsBusy(activity,inflight.get(r.id)||0,websocketInitializations.count(r.id),ownsWebsocketStart,initializing.has(r.id),accessChanges.has(r.id),isWorkflowBusy(r.id),activity.agentServerRunning&&!agents.has(r.id));
        result=await migrateRuntimeEnvironmentContainers({shell:s,agent:a},busy,{
          images:r.runtimeImages,
          verify:(role,current)=>verifyPersistentMounts(r,role,current),
          closeAgent:()=>{const oldBridge=agents.get(r.id);if(oldBridge){r.freshThreads={...(r.freshThreads||{}),...Object.fromEntries(oldBridge.freshThreads)};oldBridge.close(1012,'Runtime environment updated');agents.delete(r.id);}},
          remove:async(role,current)=>{if((current as any).State?.Running)fail('Runtime environment migration requires both containers to be stopped',409);await docker.getContainer((current as any).Id).remove();},
          create:async(role)=>createContainer(r,role),
        });
      }finally{updating.delete(r.id);}
    }
    migrationDeferred=result.deferred;
    if(!result.deferred){
      r.runtimeEnvironmentPending=false;await persist();
      s=await inspect(n.shell);a=await inspect(n.agent);
    }
  }else if(r.runtimeEnvironmentPending){r.runtimeEnvironmentPending=false;await persist();}
  if(migrationDeferred&&(!s?.State.Running||!a?.State.Running))fail('Runtime environment migration is pending while work is active. Stop the workspace after terminals, agent turns and background processes finish, then start it again.',409);
  if(!s?.State.Running||!a?.State.Running){
    await diskGuard();
    const live=await docker.listContainers({filters:JSON.stringify({label:['smaartex.managed=true','smaartex.role=shell']})});
    if(!s?.State.Running&&live.length>=maxRunning)fail('Concurrent workspace limit reached; stop another workspace',409);
    await createStorage(r);
    try{for(const role of ['shell','agent'] as const){await createContainer(r,role);const c=docker.getContainer(n[role]);if(!(await c.inspect()).State.Running)await c.start();}}
    catch(error){for(const name of [n.shell,n.agent]){const c=await inspect(name);if(c?.State.Running)await docker.getContainer(name).stop({t:5}).catch(()=>{});}throw error;}
  }
  await runtimeDiagnostics.measure(r.id,diagnosticMethod,'archive_artifact_sweep',()=>sweepArchiveArtifacts(r));
  if(!passive){
    if(explicit)r.manualStopped=false;
    delete r.idleStopped;
    r.lastActiveAt=new Date().toISOString();await persist();
  }
  return {status:'running'};
},`ensure-running:${diagnosticMethod}`,r.id);}
async function applyPackageImages(r:Record,images:PackageImages){
  if(updating.has(r.id)||initializing.has(r.id)||accessChanges.has(r.id)||isWorkflowBusy(r.id)||agents.get(r.id)?.busy||websocketInitializations.has(r.id)||terminals.get(r.id)?.size)fail('Finish active work before applying packages',409);
  const oldShell=await inspect(names(r).shell),oldAgent=await inspect(names(r).agent);
  const previousImages={shell:oldShell?.Image||r.runtimeImages!.shell,agent:oldAgent?.Image||r.runtimeImages!.agent};
  for(const role of ['shell','agent'] as const){
    const target=await docker.getImage(images[role]).inspect();
    if(target.Id!==images[role]||target.Config?.Labels?.['smaartex.workspace']!==r.id||target.Config.Labels['smaartex.role']!==role)fail('Package image identity mismatch',409);
  }
  updating.add(r.id);
  try{
    await replacePackageContainers(images,{
      previousImages,
      inspect:role=>inspect(names(r)[role]),
      verify:(role,current)=>verifyPersistentMounts(r,role,current),
      persistIntent:async()=>{
        await diskGuard();
        const prior={transition:r.packageTransition,images:r.runtimeImages};
        r.packageTransition={previousImages,nextImages:images};r.runtimeImages=images;
        try{await persist();}catch(error){r.packageTransition=prior.transition;r.runtimeImages=prior.images;throw error;}
      },
      closeAgent:async()=>{const bridge=agents.get(r.id);if(bridge){r.freshThreads={...(r.freshThreads||{}),...Object.fromEntries(bridge.freshThreads)};bridge.close(1012,'System packages updated');agents.delete(r.id);await persist();}},
      remove:async(_role,current)=>{await docker.getContainer(current.Id).remove();},
      create:async(role,selected)=>createContainer(r,role,selected),
      stop:async(_role,current)=>{await docker.getContainer(current.Id).stop({t:5});},
      probe:async role=>{
        const container=docker.getContainer(names(r)[role]),current=await container.inspect();await container.start();
        try{
          // A rollback may restore a legacy image that did not contain a
          // browser. Its absence must not prevent restoring working Codex.
          if(current.Image===images[role]){
            const check=await command(r,['smaartex-browser','--smoke'],undefined,role,45000);
            if(check.code!==0)throw new Error('Browser runtime validation failed');
          }
          const version=await command(r,['codex','--version'],undefined,role);
          if(version.code!==0||!/^codex-cli \d+\.\d+\.\d+\s*$/.test(version.stdout))throw new Error('Codex runtime validation failed');
        }finally{await container.stop({t:5});}
      },
      clearIntent:async success=>{
        const prior={transition:r.packageTransition,images:r.runtimeImages};
        if(!success)r.runtimeImages=previousImages;delete r.packageTransition;
        try{await persist();}catch(error){r.packageTransition=prior.transition;r.runtimeImages=prior.images;throw error;}
      },
    });
  }finally{updating.delete(r.id);}
}
async function recoverPackageTransition(r:Record){
  const journal=r.packageTransition;if(!journal)return;
  // The journal belongs to an interrupted install; no user work is admitted
  // until both roles are restored. Verify every mount before stopping either.
  const pair={shell:await inspect(names(r).shell),agent:await inspect(names(r).agent)};
  for(const role of ['shell','agent'] as const)if(pair[role])verifyPersistentMounts(r,role,pair[role]);
  for(const role of ['shell','agent'] as const){const current=pair[role];if(current?.State.Running)await docker.getContainer(current.Id).stop({t:5});if(current)await docker.getContainer(current.Id).remove();}
  r.runtimeImages=journal.previousImages;await persist();
  await ensurePackageSocket(r);
  for(const role of ['shell','agent'] as const){await ensureNetwork(r,role);await createContainer(r,role,journal.previousImages[role]);}
  delete r.packageTransition;await persist();
}
async function sweepArchiveArtifacts(r:Record){
  await withArchiveArtifactDirectory(path.join(root,'workspaces'),r.id,async access=>{
    for(const name of await fs.readdir(access.directoryFdPath)){if(!/^[0-9a-f-]{36}\.txt(?:\.tmp)?$/i.test(name))continue;const file=access.childPath(name),stat=await fs.lstat(file).catch(()=>null);if(stat?.isSymbolicLink()||stat?.isFile()&&Date.now()-stat.mtimeMs>60*60*1000)await fs.unlink(file).catch(()=>{});}
  });
}
async function stop(r:Record,reason:'manual'|'idle'='manual',expectedLastActiveAt?:string){
  return serial(async()=>{
    if(reason==='idle'){
      const activity=await status(r);
      const occupied=workspaceLeases.hasForeground(r.id)||initializing.has(r.id)||accessChanges.has(r.id)||updating.has(r.id)||isWorkflowBusy(r.id)||!!r.packageTransition;
      const skipped=idleStopSkipReason(activity,r.lastActiveAt,expectedLastActiveAt,occupied,agents.get(r.id)?.ready===true);
      if(skipped)return {status:'running',skipped};
      updating.add(r.id);
    }
    try{
      if(reason==='manual')r.manualStopped=true;else r.idleStopped=true;
      await persist();
      agents.get(r.id)?.close(1008,'Workspace stopped');agents.delete(r.id);
      for(const stream of terminals.get(r.id)||[]){stream.smaartexPeer?.close(1008,'Workspace stopped');stream.destroy();}
      terminals.delete(r.id);
      await stopWorkspaceRoles([names(r).shell,names(r).agent],
        async name=>(await inspect(name))?.State.Running===true,
        name=>docker.getContainer(name).stop({t:15}));
      return {status:'stopped'};
    }finally{if(reason==='idle')updating.delete(r.id);}
  },'stop',r.id);
}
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
  },'agent-access',r.id);
}
async function status(r:Record){
  const n=names(r),s=await inspect(n.shell),a=await inspect(n.agent);let hasProcesses=false,agentServerRunning=false;const version=r.codexVersion||a?.Config.Image.match(/:(\d+\.\d+\.\d+)/)?.[1]||null;
  const environmentPending=runtimeEnvironmentMigration({shell:s,agent:a},false,r.runtimeImages).stale.length>0;
  for(const [role,c]of [['shell',s],['agent',a]] as const)if(c?.State.Running){const top:any=await docker.getContainer(c.Id).top({ps_args:'-eo pid,args'});for(const row of top.Processes||[]){const cmd=row.slice(1).join(' ');if(role==='agent'&&/(^|\/)codex app-server(?: |$)/.test(cmd))agentServerRunning=true;if(!/^((\/usr\/bin\/)?tini\b|sleep infinity$|codex app-server\b|.*\/codex app-server\b|.*codex-code-mode-host(?: |$)|ps -eo pid,args$)/.test(cmd))hasProcesses=true;}}
  return {packages:await packageStatus(r),id:r.id,ownerId:r.ownerId,codexVersion:version,agentImage:r.agentImage||image,update:r.update||null,timezone:r.timezone||null,nextUpdateAt:nextUpdateWindow(r.timezone),status:s?.State.Running&&a?.State.Running?'running':'stopped',manualStopped:!!r.manualStopped,idleStopped:!!r.idleStopped,lastActiveAt:r.lastActiveAt,busy:hasProcesses||!!agents.get(r.id)?.busy||!!terminals.get(r.id)?.size||websocketInitializations.has(r.id),hasProcesses,agentServerRunning,terminals:terminals.get(r.id)?.size||0,activeTurn:!!agents.get(r.id)?.busy,runtimeEnvironmentPending:!!r.runtimeEnvironmentPending||environmentPending,deletedAt:r.deletedAt||null};
}
async function policy(r:Record,diagnosticMethod='workspace',workspaceReady=false){const p=await file(r,{action:'policy'},diagnosticMethod,workspaceReady);return {...p,approved:p.files.length===0||r.approvedDigest===p.digest,canApprove:!p.forbidden};}
async function readyAgent(r:Record,websocketOwner?:number,allowUnapprovedRead=false,diagnosticMethod='websocket'){
  await runtimeDiagnostics.measure(r.id,diagnosticMethod,'ready.ensure_running',()=>ensureRunning(r,false,websocketOwner,diagnosticMethod));
  const p=await runtimeDiagnostics.measure(r.id,diagnosticMethod,'ready.project_policy',()=>policy(r,diagnosticMethod,true));
  const globalCheck=await runtimeDiagnostics.measure(r.id,diagnosticMethod,'ready.global_policy_check',()=>command(r,['python3','-c','import json,os; paths=["/home/dev/AGENTS.md","/home/dev/AGENTS.override.md","/home/dev/.codex/AGENTS.md","/home/dev/.codex/AGENTS.override.md","/home/dev/.codex/auth.json","/home/dev/.codex/hooks.json"]; print(json.dumps([p for p in paths if os.path.lexists(p)]))'],undefined,'agent'));
  if(globalCheck.code!==0||JSON.parse(globalCheck.stdout).length)fail('Privacy policy violation: global instructions, hooks or credentials in agent home',409);
  if(p.forbidden)fail('Project contains forbidden Codex/MCP/hooks configuration; remove or quarantine it before running Codex',409);
  // Loading existing conversation history is read-only. Keep the policy gate
  // for every operation that can start or continue Codex work, but let users
  // inspect their existing sessions and reach the review UI first.
  if(!p.approved&&!allowUnapprovedRead)fail('Review project instructions before running Codex',409);
  if(agents.get(r.id)?.ready)return agents.get(r.id)!;
  if(initializing.has(r.id))return initializing.get(r.id)!;
  const version=await runtimeDiagnostics.measure(r.id,diagnosticMethod,'ready.codex_version',()=>command(r,['codex','--version'],undefined,'agent'));const actual=version.stdout.trim().match(/^codex-cli (\d+\.\d+\.\d+)$/)?.[1];if(version.code!==0||!actual||(r.codexVersion&&r.codexVersion!==actual))fail('Unexpected Codex runtime version',409);r.codexVersion=actual;
  if(agents.get(r.id)?.ready)return agents.get(r.id)!;if(initializing.has(r.id))return initializing.get(r.id)!;
  const operation=(async()=>{
    r.threadContextUsage={};
    await persist();
    const bridge=new CodexBridge(docker,docker.getContainer(names(r).agent),async(id)=>{if(!r.threads.includes(id)){r.threads.push(id);await persist();}},async(id,plan)=>{r.threadPlans??={};r.threadPlans[id]=plan;await persist();},r.threadPlans,{saved:{},onUpdate:async(id,usage)=>{r.threadContextUsage??={};if(usage)r.threadContextUsage[id]=usage;else delete r.threadContextUsage[id];await persist();}},r.id);
    bridge.version=actual;
    bridge.freshThreads=new Map(Object.entries(r.freshThreads||{}));
    agents.set(r.id,bridge);
    try {
      await runtimeDiagnostics.measure(r.id,diagnosticMethod,'ready.bridge_start_and_audit',()=>bridge.start(false));
      return bridge;
    } catch(e:any) {
      bridge.close();
      agents.delete(r.id);
      if(e.message?.startsWith('Privacy policy violation'))fail(e.message,409);
      throw e;
    }
  })();
  initializing.set(r.id,operation);
  try { return await operation; }
  finally { initializing.delete(r.id); }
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
  await diskGuard();const candidate=(await readReleases(root)).candidate;const r:Record={id,ownerId,slot,createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),threads:[],...(candidate?{agentImage:candidate.imageId,codexVersion:candidate.version}:{})};await createStorage(r);registry.push(r);await persist();return {id,status:'stopped'};},'create-workspace',id);
});
app.post('/workspaces/:id/start',async(req:any)=>ensureRunning(record(req.params.id),true));
app.post('/workspaces/:id/stop',async(req:any)=>stop(record(req.params.id),req.body?.reason==='idle'?'idle':'manual',req.body?.expectedLastActiveAt));
app.get('/workspaces/:id/status',async(req:any)=>status(record(req.params.id)));
app.get('/workspaces/:id/packages',async(req:any)=>packageStatus(record(req.params.id)));
app.post('/workspaces/:id/packages',async(req:any,reply)=>{const r=record(req.params.id);const input=z.object({packages:z.array(z.string()).min(1).max(50)}).strict().parse(req.body);const result=await requestPackages(r,input.packages);reply.code(202);return result;});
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
  const name=names(r).agent;let current=await inspect(name);if(current)verifyPersistentMounts(r,'agent',current);if(current?.State.Running)await docker.getContainer(current.Id).stop({t:15});current=await inspect(name);if(current){verifyPersistentMounts(r,'agent',current);await docker.getContainer(current.Id).remove();}
  agents.get(r.id)?.close();agents.delete(r.id);
  const home=path.join(root,'workspaces',r.id,'codex-home');
  await fs.rm(home,{recursive:true,force:true});await fs.cp(u.snapshot,home,{recursive:true,preserveTimestamps:true,verbatimSymlinks:true});
  async function own(p:string){await fs.lchown(p,1000,1000);for(const ent of await fs.readdir(p,{withFileTypes:true})){const child=path.join(p,ent.name);if(ent.isDirectory())await own(child);else await fs.lchown(child,1000,1000);}}await own(home);
  if(u.previousAgentSource!==undefined){if(u.previousAgentSource===null)delete r.agentImage;else r.agentImage=u.previousAgentSource;}else r.agentImage=u.previousImage;
  r.codexVersion=u.previousCodexVersion;
  if(u.previousRuntimeImages)r.runtimeImages=u.previousRuntimeImages;else delete r.runtimeImages;
  if(u.previousPackageState!==undefined){if(u.previousPackageState)await packageStore.save(r.id,u.previousPackageState);else await fs.rm(path.join(root,'manager','packages',`${r.id}.json`),{force:true});}
  await createContainer(r,'agent',u.previousRuntimeImages?.agent||u.previousImage);
  if(u.wasRunning)await docker.getContainer(name).start();
  r.update={state:'rolled_back',checkedAt:new Date().toISOString(),reason:u.reason||'Candidate failed validation; previous runtime and state restored',version:u.version,candidateImage:u.candidateImage};await persist();
}
app.post('/runtime/updates/apply',async(req:any)=>{
 const r=record(req.body?.workspaceId),now=new Date();
 if(!req.body?.bootstrap&&!updateWindow(r.timezone,now).open)return {state:'outside_window'};
 return serial(async()=>{
  const candidate=(await readReleases(root)).candidate;if(!candidate)fail('No verified Codex candidate',409);
  const old=await inspect(names(r).agent),packageState=await packageJobs.getState(r.id);
  const packageStateActive=packageState&&['queued','building','pending_restart'].includes(packageState.status);
  if(packageStateActive){r.update={state:'deferred',checkedAt:now.toISOString(),reason:'Package installation is in progress',version:candidate.version};await persist();return r.update;}
  const workspaceBusy=async()=>(await status(r)).busy||initializing.has(r.id)||(inflight.get(r.id)||0)>0;
  const deferBusy=async()=>{r.update={state:'deferred',checkedAt:now.toISOString(),reason:'Workspace is busy',version:candidate.version};await persist();return r.update;};
  if(await workspaceBusy())return deferBusy();
  if(!req.body?.bootstrap&&r.update?.state==='rolled_back'&&r.update.candidateImage===candidate.imageId)return r.update;
  const next=await docker.getImage(candidate.imageId).inspect();if(next.Id!==candidate.imageId)fail('Candidate image mismatch',409);
  const runtimeBase=(await docker.getImage(image).inspect()).Id;
  const candidateAgentBase=await ensureCapabilityImage(docker,image,candidate.imageId);
  const installedPackages=packageState?.appliedPackages??(packageState?.status==='applied'?packageState.packages:[]);
  const appliedBaseImages=packageState?.appliedBaseImages??(packageState?.status==='applied'?packageState.baseImages:undefined);
  const appliedInstalledVersions=packageState?.appliedInstalledVersions??(packageState?.status==='applied'?packageState.installedVersions:undefined);
  const candidateBases={shell:installedPackages.length?(appliedBaseImages?.shell||packageState?.baseImages?.shell||runtimeBase):runtimeBase,agent:candidateAgentBase};
  const previousRuntimeImages=r.runtimeImages??packageState?.appliedImages??await baseRuntimeImages(r);
  const sourceIsCurrent=(r.agentImage||runtimeBase)===candidate.imageId;
  const currentEffective=old?.Image||previousRuntimeImages.agent;
  const packageBaseIsCurrent=!installedPackages.length||appliedBaseImages?.shell===candidateBases.shell&&appliedBaseImages.agent===candidateBases.agent&&(packageState?.appliedImages?.agent||packageState?.images?.agent)===currentEffective;
  if(sourceIsCurrent&&packageBaseIsCurrent&&(!installedPackages.length?currentEffective===candidateAgentBase:true))return {state:'current'};
  updating.add(r.id);
  try{
    // Image resolution can await Docker builds. Check activity again with admission closed.
    if(await workspaceBusy())return await deferBusy();
    const currentPackages=await packageJobs.getState(r.id);
    if(currentPackages?.jobId!==packageState?.jobId||currentPackages?.status!==packageState?.status||currentPackages?.updatedAt!==packageState?.updatedAt)return await deferBusy();
    const wasRunning=!!old?.State.Running,previousImage=old?.Image||previousRuntimeImages.agent,previousAgentSource=r.agentImage??null,previousCodexVersion=r.codexVersion,previousPackageState=packageState?structuredClone(packageState):null;
    let nextAgentImage=candidateAgentBase,nextPackageState:any;
    if(installedPackages.length){
      await diskGuard();await ensureNetwork(r,'shell');
      const {randomUUID}=await import('node:crypto');const {DockerPackageBuilder}=await import('./package-builder.ts');
      const builder=new DockerPackageBuilder({docker,proxyNetwork:names(r).shellNet,proxyUrl:'http://smaartex-egress:3128',builderIp:`10.203.${r.slot*2}.6`});
      const built=await builder.build({workspaceId:r.id,jobId:randomUUID(),packages:installedPackages,baseImages:candidateBases});
      nextAgentImage=built.images.agent;
      const installedVersions={...built.installedVersions,...(appliedInstalledVersions?.shell?{shell:appliedInstalledVersions.shell}:{} )};
      nextPackageState={...packageState,status:'applied',baseImages:candidateBases,appliedBaseImages:candidateBases,previousImages:packageState?.appliedImages??previousRuntimeImages,images:{shell:previousRuntimeImages.shell,agent:nextAgentImage},appliedImages:{shell:previousRuntimeImages.shell,agent:nextAgentImage},appliedPackages:installedPackages,installedVersions,appliedInstalledVersions:installedVersions,updatedAt:new Date().toISOString()};delete nextPackageState.error;
    }
    const nextRuntimeImages={shell:previousRuntimeImages.shell,agent:nextAgentImage};
    await diskGuard();await ensureNetwork(r,'agent');
    r.update={state:'preparing',checkedAt:now.toISOString(),version:candidate.version,candidateImage:candidate.imageId,candidateRuntimeImages:nextRuntimeImages,...(nextPackageState?{candidatePackageState:nextPackageState}:{}),previousImage,previousAgentSource,previousCodexVersion,previousRuntimeImages,previousPackageState,wasRunning};await persist();
    agents.get(r.id)?.close();agents.delete(r.id);
    if(wasRunning)await docker.getContainer(names(r).agent).stop({t:15});
    const base=path.join(root,'workspaces',r.id),snapshot=path.join(root,'manager','rollback',r.id,Date.now().toString());
    await fs.mkdir(path.dirname(snapshot),{recursive:true,mode:0o700});await fs.cp(path.join(base,'codex-home'),snapshot,{recursive:true,preserveTimestamps:true,verbatimSymlinks:true});
    r.agentImage=candidate.imageId;r.runtimeImages=nextRuntimeImages;r.codexVersion=candidate.version;
    r.update={state:'applying',checkedAt:now.toISOString(),version:candidate.version,candidateImage:candidate.imageId,candidateRuntimeImages:nextRuntimeImages,...(nextPackageState?{candidatePackageState:nextPackageState}:{}),previousImage,previousAgentSource,previousCodexVersion,previousRuntimeImages,previousPackageState,snapshot,wasRunning};await persist();
    if(old)await docker.getContainer(names(r).agent).remove();
    await createContainer(r,'agent',nextRuntimeImages.agent);
    await docker.getContainer(names(r).agent).start();
    const probe=new CodexBridge(docker,docker.getContainer(names(r).agent),async()=>{});
    try{const version=await command(r,['codex','--version'],undefined,'agent');if(version.stdout.trim()!==`codex-cli ${candidate.version}`)throw Error('Candidate version mismatch');await probe.start(false);const catalog=await availableCleanModels(probe);if(!catalog.length)throw Error('Empty candidate catalog');}
    finally{probe.close();}
    if(!wasRunning)await docker.getContainer(names(r).agent).stop({t:15});
    if(nextPackageState)await packageStore.save(r.id,nextPackageState);
    r.update={state:'updated',checkedAt:new Date().toISOString(),version:candidate.version};await persist();
    return r.update;
  }catch(e:any){if(r.update)r.update.reason='Candidate validation failed: '+String(e.message).slice(0,180);if(r.update?.state==='applying'||r.update?.state==='preparing')await rollbackUpdate(r);else {r.update={state:'failed',checkedAt:new Date().toISOString(),version:candidate.version,reason:'Update preparation failed'};await persist();}return r.update;}
  finally{updating.delete(r.id);}
 },'runtime-update',r.id);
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
app.post('/workspaces/:id/codex/rpc',async(req:any,reply:any)=>{
 const workspaceId=uuid(req.params.id),requestedMethod=req.body?.method;
 const diagnosticMethod=typeof requestedMethod==='string'&&safeCodexMethods.has(requestedMethod)?requestedMethod:'other';
 return codexSerialCancellable(workspaceId,diagnosticMethod,()=>isClientDisconnected(req,reply),()=>{},async()=>{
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
  const existingBridge=agents.get(r.id);
  const bridge=await bridgeForCodexOperation(method,existingBridge,existingBridge?.ready===true,
    allowUnapprovedRead=>readyAgent(r,undefined,allowUnapprovedRead,diagnosticMethod));
  let params:any={};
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
  if(!workspaceReadIsPassive())r.lastActiveAt=new Date().toISOString();await persist();return result;
});
});
app.get('/ws/workspaces/:id/codex',{websocket:true},(socket,req:any)=>{
  const workspaceId=uuid(req.params.id),initialization=websocketInitializations.begin(workspaceId),ownerToken=initialization.token;workspaceLeases.releaseWebsocket(req);
  socket.on('close',()=>{initialization.cancel();runtimeDiagnostics.emit(workspaceId,'websocket','websocket_initialization','cancelled');});
  let after=Number(req.query.after)||0;
  const collect=(raw:any)=>{try{const m=JSON.parse(raw.toString());if(m.type==='replay'&&Number.isSafeInteger(m.after))after=m.after;}catch{socket.close(1008);}};
  socket.on('message',collect);
  void runPassiveWorkspaceRead(async()=>{const r=record(req.params.id);if(initialization.cancelled)return;const bridge=await codexSerialCancellable(r.id,'websocket',()=>initialization.cancelled,initialization.activate,()=>readyAgent(r,ownerToken,true,'websocket'));socket.off('message',collect);if(bridge&&!initialization.cancelled&&socket.readyState===1)bridge.attach(socket,after);}).catch((error)=>{if(socket.readyState===1)socket.close(error?.code==='WORKSPACE_STOPPED'?1008:1011,'Codex unavailable: check project policy and connection');}).finally(initialization.complete);
});

for(const r of registry){
  const builder=new DockerPackageBuilder({docker,proxyNetwork:names(r).shellNet,proxyUrl:'http://smaartex-egress:3128',builderIp:`10.203.${r.slot*2}.6`});
  await builder.cleanupOrphans(r.id);
  if(!r.deletedAt)await ensurePackageSocket(r);
  if(r.packageTransition)await recoverPackageTransition(r);
  if(r.update?.state==='applying'||r.update?.state==='preparing')await rollbackUpdate(r);
}
await packageJobs.recover(registry.filter(r=>!r.deletedAt).map(r=>r.id));
const archiveDirectoryRepairs=await Promise.allSettled(registry.filter(r=>!r.deletedAt).map(sweepArchiveArtifacts));
const archiveDirectoryRepairFailures=archiveDirectoryRepairs.filter(result=>result.status==='rejected').length;
if(archiveDirectoryRepairFailures)process.stderr.write(JSON.stringify({service:'workspace-manager',event:'archive_artifact_directories_unavailable',count:archiveDirectoryRepairFailures})+'\n');
await app.listen({host:'0.0.0.0',port:Number(process.env.PORT||3002)});
async function reconcile(){for(const r of registry.filter(r=>!r.deletedAt)){try{if((await inspect(names(r).shell))?.State.Running)for(const role of ['shell','agent'] as const)await ensureNetwork(r,role);}catch{/* Services may still be starting; next operation and interval retry. */}}}
void serial(reconcile);setInterval(()=>{void serial(reconcile);},60000).unref();
setInterval(()=>{void Promise.allSettled(registry.filter(r=>!r.deletedAt).map(sweepArchiveArtifacts));},10*60*1000).unref();
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{for(const a of agents.values())a.close();void Promise.all([app.close(),...Array.from(packageSockets.values(),socket=>socket.close())]).then(()=>process.exit(0));});

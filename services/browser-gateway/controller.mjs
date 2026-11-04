#!/usr/bin/env node
import Fastify from 'fastify';
import Docker from 'dockerode';
import {createHmac,timingSafeEqual,randomUUID} from 'node:crypto';
import {constants as fsConstants} from 'node:fs';
import {access,mkdir,open,readFile,rename,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {pathToFileURL} from 'node:url';
import {BROWSER_JOB_LIMITS,BrowserGatewayError,deriveWorkspaceRoleToken,validateWorkspaceEndpoint} from './protocol.mjs';
import {BrowserJobQueue} from './job-queue.mjs';
import {cleanupAllJobSpools,createBrowserArtifactStore,createBrowserJobStateStore,openAbsoluteDirectoryNoFollow,writeJobSpool,readWorkerArtifact} from './storage.mjs';

const root=process.env.DATA_ROOT||'/srv/smaartex-code';
const workspaceRoot=path.join(root,'workspaces');
const controllerKeyPath=process.env.MANAGER_KEY_FILE||'/run/secrets/manager_key';
const app=Fastify({logger:false,bodyLimit:16*1024});
const docker=new Docker({socketPath:'/var/run/docker.sock'});
const workerImage=process.env.BROWSER_WORKER_IMAGE||'smaartex-workspace:0.161.0-browser-packages-v1';
const gatewayImage=process.env.BROWSER_GATEWAY_IMAGE||'smaartex-browser-gateway:1.0.0';
const controlNetworkName=process.env.BROWSER_CONTROL_NETWORK||'smaartex-browser-control';
const controllerUrl=process.env.BROWSER_CONTROLLER_URL||'http://browser-controller:3003/';
const browserNetwork=JSON.parse(await readFile(process.env.BROWSER_NETWORK_CONFIG||new URL('../../infra/browser-gateway-network.json',import.meta.url),'utf8'));
const jobNetworkName=browserNetwork.network_name;
const jobSubnet=browserNetwork.subnet;
const proxyJobIp=browserNetwork.proxy_ip;
const browserBridge=browserNetwork.bridge;
const browserPolicyRevision=(await readFile(process.env.BROWSER_POLICY_REVISION_FILE||new URL('../../infra/browser-firewall-revision',import.meta.url),'utf8')).trim();
if(browserNetwork.network_name!=='smaartex-browser-jobs'||browserNetwork.subnet!=='172.22.0.0/24'||browserNetwork.proxy_ip!=='172.22.0.2'||typeof browserBridge!=='string'||browserBridge.length>15||browserPolicyRevision==='')throw new Error('Invalid managed browser network policy');
const browserGatePath=process.env.BROWSER_GATE_FILE||'/run/smaartex-egress-gate/browser-ready';
const browserEnabledPath=process.env.BROWSER_ENABLED_FILE||'/etc/smaartex/browser-gateway-enabled';
const relayRoot=path.join(root,'manager','browser-relays');
const spoolRoot=path.join(root,'manager','browser-spool');
const artifactRoot=path.join(root,'manager','browser-artifacts');
const jobStateRoot=path.join(root,'manager','browser-job-state');
const publicClient=await readFile(new URL('./client.mjs',import.meta.url),'utf8');
const homeInstaller=await readFile(new URL('./home-installer.mjs',import.meta.url),'utf8');
const seccomp=JSON.parse(await readFile(new URL('../workspace-manager/src/browser-seccomp.json',import.meta.url),'utf8'));
const masterKey=(await readFile(controllerKeyPath,'utf8')).trim();
if(masterKey.length<32)throw new Error('Invalid browser gateway key');
for(const directory of [relayRoot,spoolRoot,artifactRoot,jobStateRoot])await mkdir(directory,{recursive:true,mode:0o700});
const artifacts=await createBrowserArtifactStore(artifactRoot);
const jobState=await createBrowserJobStateStore(jobStateRoot);
const recoveredJobs=await jobState.load();
for(const record of recoveredJobs)if(['queued','running'].includes(record.status)){record.status='failed';record.errorCode='BrowserServiceRestarted';record.updatedAt=new Date().toISOString();await jobState.save(record);}
const clientInstallations=new Set();
const dockerInspect=async name=>{try{return await docker.getContainer(name).inspect();}catch(error){if(error.statusCode===404)return null;throw error;}};
const roleNet=(id,role)=>`smaartex-ws-${id}-${role}`;
const safeCode=value=>typeof value==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(value)?value:'BrowserServiceUnavailable';
function decodeDockerLogFrames(buffer){
  const output=[],errors=[];let offset=0;
  while(offset+8<=buffer.length){const stream=buffer[offset],size=buffer.readUInt32BE(offset+4);offset+=8;if(size>buffer.length-offset)break;const text=buffer.subarray(offset,offset+size).toString('utf8');(stream===2?errors:output).push(text);offset+=size;}
  return {stdout:output.join('').slice(0,2048),stderr:errors.join('').slice(0,1024)};
}
const queue=new BrowserJobQueue({
  run:runWorker,
  saveArtifact:(workspaceId,jobId,value,expiresAt)=>artifacts.save(workspaceId,jobId,value,expiresAt),
  readArtifact:(workspaceId,jobId)=>artifacts.read(workspaceId,jobId),
  persist:value=>jobState.save(value),
  initialJobs:recoveredJobs,
});
let serviceReady=false;
let admissionCount=0;

async function maintenanceActive(){try{await access(path.join(root,'manager','browser-controller-maintenance'));return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
async function browserEnabled(){try{await access(browserEnabledPath);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}

function authorized(request,workspaceId,role){
  const actual=Buffer.from(String(request.headers.authorization||'').replace(/^Bearer /,''));
  const expected=Buffer.from(deriveWorkspaceRoleToken(masterKey,workspaceId,role,'relay'));
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new BrowserGatewayError('Unauthorized',401);
  if(request.headers['x-browser-workspace']!==workspaceId||request.headers['x-browser-role']!==role)throw new BrowserGatewayError('Unauthorized',401);
}

async function registryRecord(workspaceId){
  const registry=JSON.parse(await readFile(path.join(root,'manager','registry.json'),'utf8'));
  const record=registry.find(entry=>entry.id===workspaceId&&!entry.deletedAt);
  if(!record)throw new BrowserGatewayError('WorkspaceUnavailable',404);
  return record;
}

async function liveEndpoint(workspaceId,role){
  const record=await registryRecord(workspaceId);
  const container=await dockerInspect(`smaartex-ws-${workspaceId}-${role}`);
  let network;try{network=await docker.getNetwork(roleNet(workspaceId,role)).inspect();}catch{network=null;}
  return validateWorkspaceEndpoint({workspaceId,role,container,network,workspaceRoot});
}

async function ensurePrivateDirectory(target){
  const resolved=path.resolve(target),parent=await openAbsoluteDirectoryNoFollow(path.dirname(resolved));
  try{
    try{await mkdir(`/proc/self/fd/${parent.fd}/${path.basename(resolved)}`,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    const result=await openAbsoluteDirectoryNoFollow(resolved);const stat=await result.stat();
    if(stat.uid!==0||(stat.mode&0o7777)!==0o700){await result.close();throw new BrowserGatewayError('ManagedPathConflict',409);}
    return result;
  }finally{await parent.close();}
}

async function atomicRootConfig(directory,name,value){
  const temp=`.tmp-${randomUUID()}`,base=`/proc/self/fd/${directory.fd}`;
  const handle=await open(`${base}/${temp}`,fsConstants.O_WRONLY|fsConstants.O_CREAT|fsConstants.O_EXCL|fsConstants.O_NOFOLLOW,0o600);
  try{await handle.writeFile(JSON.stringify(value));await handle.sync();await handle.chmod(0o444);}finally{await handle.close();}
  await rename(`${base}/${temp}`,`${base}/${name}`);await directory.sync();
}

async function installClientInContainer(endpoint,token){
  const container=docker.getContainer(endpoint.containerId);
  const exec=await container.exec({Cmd:['node','--input-type=module','-e',homeInstaller],AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:false,User:'1000:1000',WorkingDir:'/workspace'});
  const stream=await exec.start({hijack:true,stdin:true});
  const stdout=new PassThrough(),stderr=new PassThrough();let output='',failure='';
  const done=new Promise(resolve=>stdout.once('end',resolve));docker.modem.demuxStream(stream,stdout,stderr);
  stdout.on('data',chunk=>{if(output.length<4096)output+=chunk.toString('utf8').slice(0,4096-output.length);});
  stderr.on('data',chunk=>{if(failure.length<1024)failure+=chunk.toString('utf8').slice(0,1024-failure.length);});
  const timeout=setTimeout(()=>stream.destroy(),15_000);timeout.unref?.();
  try{
    stream.end(JSON.stringify({workspaceId:endpoint.workspaceId,role:endpoint.role,token,clientSource:publicClient}));
    await new Promise((resolve,reject)=>{const poll=async()=>{try{const state=await exec.inspect();if(state.Running)return setTimeout(poll,50);if(state.ExitCode!==0)return reject(new Error('ManagedBrowserClientInstallFailed'));resolve();}catch{reject(new Error('ManagedBrowserClientInstallFailed'));}};void poll();});
    await Promise.race([done,new Promise(resolve=>setTimeout(resolve,1000))]);
    const result=JSON.parse(output.trim());if(result.ok!==true||typeof result.clientPath!=='string')throw new Error('ManagedBrowserClientInstallFailed');
    return result.clientPath;
  }finally{clearTimeout(timeout);}
}

async function ensureRelay(endpoint){
  const {workspaceId,role,networkName,networkSubnet,clientIp,homeSource}=endpoint;
  let phase='prepare';
  try{
  const id=`smaartex-browser-relay-${workspaceId}-${role}`;
  const configPath=path.join(relayRoot,workspaceId,`${role}.json`);
  await mkdir(path.dirname(configPath),{recursive:true,mode:0o700});
  phase='workspace_network';
  const network=await docker.getNetwork(networkName).inspect();
  const matching=network.Containers||{};
  for(const attached of Object.values(matching))if(attached.Name!==id&&attached.IPv4Address?.split('/')[0]===networkSubnet.replace(/\.0\/28$/,'.7'))throw new BrowserGatewayError('BrowserRelayAddressConflict',409);
  const gatewayIp=networkSubnet.replace(/\.0\/28$/,'.7');
  const config={workspaceId,role,clientIp,gatewayIp,controllerUrl,clientToken:deriveWorkspaceRoleToken(masterKey,workspaceId,role,'client'),relayToken:deriveWorkspaceRoleToken(masterKey,workspaceId,role,'relay')};
  const configTag=createHmac('sha256',masterKey).update(JSON.stringify(config)).digest('hex');
  phase='existing_relay';
  const current=await dockerInspect(id);
  if(current){
    if(current.Config?.Labels?.['smaartex.browser']!=='relay'||current.Config?.Labels?.['smaartex.workspace']!==workspaceId||current.Config?.Labels?.['smaartex.role']!==role)throw new BrowserGatewayError('BrowserRelayAddressConflict',409);
    const healthy=current.State?.Running===true
      &&current.Config?.Labels?.['smaartex.workspace']===workspaceId
      &&current.Config?.Labels?.['smaartex.role']===role
      &&current.Config?.Labels?.['smaartex.browser.config']===configTag
      &&current.NetworkSettings?.Networks?.[networkName]?.IPAddress===gatewayIp;
    if(healthy){
      if(!clientInstallations.has(`${workspaceId}:${role}`)){
        await installClientInContainer(endpoint,config.clientToken);
        clientInstallations.add(`${workspaceId}:${role}`);
      }
      return {clientPath:`/home/dev/.smaartex-tools/browser/${workspaceId}/${role}/browser-client.mjs`};
    }
    await docker.getContainer(id).remove({force:true});
  }
  phase='relay_config';
  const configDir=await ensurePrivateDirectory(path.dirname(configPath));
  try{await atomicRootConfig(configDir,path.basename(configPath),config);}finally{await configDir.close();}
  phase='home_client_install';
  await installClientInContainer(endpoint,config.clientToken);
  clientInstallations.add(`${workspaceId}:${role}`);
  phase='relay_create';
  const relay=await docker.createContainer({name:id,Image:gatewayImage,User:'1001:1001',WorkingDir:'/app',Entrypoint:['node'],Cmd:['services/browser-gateway/relay.mjs'],Env:['NODE_ENV=production',`BROWSER_RELAY_CONFIG=/run/browser-relay/config.json`],Labels:{'smaartex.browser':'relay','smaartex.workspace':workspaceId,'smaartex.role':role,'smaartex.browser.config':createHmac('sha256',masterKey).update(JSON.stringify(config)).digest('hex')},HostConfig:{Binds:[`${configPath}:/run/browser-relay/config.json:ro`],ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true'],Memory:64*1024*1024,MemorySwap:64*1024*1024,NanoCpus:250_000_000,PidsLimit:32,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=8m,mode=1777'},RestartPolicy:{Name:'unless-stopped'}},NetworkingConfig:{EndpointsConfig:{[networkName]:{Aliases:['smaartex-browser'],IPAMConfig:{IPv4Address:gatewayIp}},[controlNetworkName]:{Aliases:['browser-controller']}}}});
  phase='relay_start';
  await relay.start();
  return {clientPath:`/home/dev/.smaartex-tools/browser/${workspaceId}/${role}/browser-client.mjs`};
  }catch(error){
    if(error instanceof BrowserGatewayError){error.relayPhase=phase;throw error;}
    throw Object.assign(new BrowserGatewayError('BrowserRelaySetupFailed',503),{relayPhase:phase,relayCode:safeCode(error?.code||error?.message),relayStatus:Number.isInteger(error?.statusCode)?error.statusCode:undefined,relayName:safeCode(error?.name),relayMessage:String(error?.message||'').slice(0,180)});
  }
}

async function runWorker({workspaceId,jobId,request,signal}){
  const name=`smaartex-browser-job-${jobId}`;
  let container,spool,phase='spool_create',logTail;
  try{
    spool=await writeJobSpool({spoolRoot,workspaceId,jobId});
    await spool.writeRequest(request);
    phase='container_create';
    container=await docker.createContainer({name,Image:workerImage,User:'1000:1000',WorkingDir:'/workspace',Entrypoint:['node'],Cmd:['/usr/local/bin/smaartex-browser-worker'],Env:['HOME=/home/dev','PLAYWRIGHT_MODULE=/opt/smaartex-browser/node_modules/playwright/index.mjs','PLAYWRIGHT_BROWSERS_PATH=/opt/smaartex-browser/browsers','HTTP_PROXY=http://smaartex-egress:3128','HTTPS_PROXY=http://smaartex-egress:3128','http_proxy=http://smaartex-egress:3128','https_proxy=http://smaartex-egress:3128','NODE_USE_ENV_PROXY=1','NO_PROXY=localhost,127.0.0.1','no_proxy=localhost,127.0.0.1','BROWSER_JOB_REQUEST_FILE=/run/smaartex-browser-request.json',...(process.env.BROWSER_E2E_DIAGNOSTICS==='1'?['BROWSER_E2E_DIAGNOSTICS=1']:[])],AttachStdout:true,AttachStderr:true,Labels:{'smaartex.browser':'worker','smaartex.browser.workspace':workspaceId,'smaartex.browser.job':jobId},HostConfig:{Binds:[`${spool.path}:/job:rw`,`${spool.requestPath}:/run/smaartex-browser-request.json:ro`],NetworkMode:jobNetworkName,ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true',`seccomp=${JSON.stringify(seccomp)}`],Memory:1024*1024*1024,MemorySwap:1024*1024*1024,NanoCpus:1_000_000_000,PidsLimit:128,ShmSize:512*1024*1024,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=128m,mode=1777'},AutoRemove:false,RestartPolicy:{Name:'no'},LogConfig:process.env.BROWSER_E2E_DIAGNOSTICS==='1'?{Type:'json-file',Config:{'max-size':'1m','max-file':'1'}}:{Type:'none'}}});
    phase='container_attach';
    // Worker input is a job-specific read-only file; stdout has no stdin
    // attachment and can drain independently until its actual EOF.
    const outputStream=await container.attach({stream:true,stdin:false,stdout:true,stderr:true});
    let output='',errors='',outputEnded=false,outputStreamError;const stdout=new PassThrough(),stderr=new PassThrough();
    outputStream.once('end',()=>{stdout.end();stderr.end();});
    outputStream.once('close',()=>{stdout.end();stderr.end();});
    outputStream.once('error',error=>{outputStreamError=error;stdout.end();stderr.end();});
    const outputDone=new Promise(resolve=>stdout.once('end',()=>{outputEnded=true;resolve();}));docker.modem.demuxStream(outputStream,stdout,stderr);
    stdout.on('data',chunk=>{if(output.length<8192)output+=chunk.toString('utf8').slice(0,8192-output.length);});
    stderr.on('data',chunk=>{if(errors.length<1024)errors+=chunk.toString('utf8').slice(0,1024-errors.length);});
    const abort=()=>void container.kill({signal:'SIGKILL'}).catch(()=>{});signal?.addEventListener('abort',abort,{once:true});
    phase='container_start';
    await container.start();
    const timer=setTimeout(()=>void container.kill({signal:'SIGKILL'}).catch(()=>{}),BROWSER_JOB_LIMITS.workerTimeoutMs);timer.unref?.();
    let result;
    phase='container_wait';
    try{result=await container.wait();await Promise.race([outputDone,new Promise(resolve=>setTimeout(resolve,5000))]);if(outputStreamError)throw new BrowserGatewayError('BrowserWorkerOutputFailed',502);if(!outputEnded)throw new BrowserGatewayError('BrowserWorkerOutputTimeout',502);}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
    if(process.env.BROWSER_E2E_DIAGNOSTICS==='1'&&!output.trim())logTail=decodeDockerLogFrames(await container.logs({stdout:true,stderr:true,follow:false}));
    if(result.StatusCode!==0){
      if(process.env.BROWSER_E2E_DIAGNOSTICS==='1')process.stderr.write(JSON.stringify({service:'browser-controller',event:'worker.failed',exit_status:result.StatusCode,stderr:errors.replace(/https?:\/\/\S+/gi,'[URL]').replace(/\b(authorization|cookie|token)\s*[:=]\s*\S+/gi,'$1=[REDACTED]').slice(0,180),worker_stdout:logTail?.stdout,worker_stderr:logTail?.stderr})+'\n');
      throw new BrowserGatewayError('BrowserWorkerFailed',502);
    }
    phase='worker_metadata';
    const metadata=JSON.parse(output.trim());
    phase='worker_artifact';
    const artifact=await readWorkerArtifact(spool.path);
    return {summary:{status:metadata.status,content_type:metadata.content_type,final_hostname:metadata.final_hostname,browser_version:metadata.browser_version,response_count:metadata.response_count,parsed_count:metadata.parsed_count,unclassified_json_count:metadata.unclassified_json_count,business_match_count:0,blocked_request_count:metadata.blocked_request_count},artifact};
  }catch(error){
    if(process.env.BROWSER_E2E_DIAGNOSTICS==='1')process.stderr.write(JSON.stringify({service:'browser-controller',event:'worker.setup_failed',phase,code:safeCode(error?.code||error?.message),error_name:safeCode(error?.name),http_status:Number.isInteger(error?.statusCode)?error.statusCode:undefined,message:String(error?.message||'').replace(/https?:\/\/\S+/gi,'[URL]').replace(/\b(authorization|cookie|token)\s*[:=]\s*\S+/gi,'$1=[REDACTED]').slice(0,180),worker_stdout:logTail?.stdout,worker_stderr:logTail?.stderr})+'\n');
    throw error;
  }finally{
    if(container)await container.remove({force:true}).catch(()=>{});
    await spool?.close();
  }
}

function routeIdentity(request){
  const workspaceId=String(request.headers['x-browser-workspace']||'').toLowerCase();
  const role=request.headers['x-browser-role'];
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(workspaceId)||!['shell','agent'].includes(role))throw new BrowserGatewayError('Unauthorized',401);
  return {workspaceId,role};
}
async function authorize(request){
  admissionCount+=1;let released=false;
  const release=()=>{if(!released){released=true;admissionCount=Math.max(0,admissionCount-1);}};
  request.browserAdmissionRelease=release;
  try{
    if(!serviceReady)throw new BrowserGatewayError('BrowserServiceUnavailable',503);
    if(!await browserEnabled())throw new BrowserGatewayError('BrowserServiceUnavailable',503);
    if(await maintenanceActive())throw new BrowserGatewayError('BrowserMaintenance',503);
    const identity=routeIdentity(request);authorized(request,identity.workspaceId,identity.role);
    await liveEndpoint(identity.workspaceId,identity.role);
    return identity;
  }catch(error){release();throw error;}
}
function sendError(error,reply){
  const status=Number.isInteger(error?.status)&&error.status>=400&&error.status<=599?error.status:503;
  const code=safeCode(error?.code);
  if(status>=500)process.stderr.write(JSON.stringify({service:'browser-controller',event:'request.failed',code})+'\n');
  reply.code(status).send({error:code});
}
app.get('/healthz',async()=>{const enabled=await browserEnabled().catch(()=>false);return {ok:serviceReady&&enabled,service:'browser-controller',browser_service_available:serviceReady&&enabled,maintenance:await maintenanceActive().catch(()=>true),queue:{active:queue.activeCount,queued:queue.queuedCount,admissions:admissionCount}};});
app.get('/v1/capabilities',async(request,reply)=>{
  try{const identity=await authorize(request);return reply.send({browser_service_available:serviceReady,workspace_id:identity.workspaceId,role:identity.role,queue:{active:queue.activeCount,queued:queue.queuedCount},limits:{wait_ms:BROWSER_JOB_LIMITS.waitMs,scroll_steps:BROWSER_JOB_LIMITS.scrollSteps,click_links:BROWSER_JOB_LIMITS.clickLinks,artifact_bytes:BROWSER_JOB_LIMITS.artifactBytes,artifact_ttl_ms:BROWSER_JOB_LIMITS.artifactTtlMs}});}catch(error){return sendError(error,reply);}finally{request.browserAdmissionRelease?.();}
});
app.post('/v1/jobs',async(request,reply)=>{
  try{const identity=await authorize(request);const result=await queue.enqueue({workspaceId:identity.workspaceId,role:identity.role,request:request.body});return reply.code(202).send(result);}catch(error){return sendError(error,reply);}finally{request.browserAdmissionRelease?.();}
});
app.get('/v1/jobs',async(request,reply)=>{
  try{const identity=await authorize(request);return reply.send({jobs:queue.list(identity.workspaceId,identity.role)});}catch(error){return sendError(error,reply);}finally{request.browserAdmissionRelease?.();}
});
app.get('/v1/jobs/:id',async(request,reply)=>{
  try{const identity=await authorize(request);return reply.send(queue.get(identity.workspaceId,request.params.id,identity.role));}catch(error){return sendError(error,reply);}finally{request.browserAdmissionRelease?.();}
});
app.get('/v1/jobs/:id/artifact',async(request,reply)=>{
  try{const identity=await authorize(request);return reply.send(await queue.artifact(identity.workspaceId,request.params.id,identity.role));}catch(error){return sendError(error,reply);}finally{request.browserAdmissionRelease?.();}
});
app.setNotFoundHandler((_request,reply)=>reply.code(404).send({error:'NotFound'}));

let reconciliation=Promise.resolve();
async function reconcile(){
  const records=JSON.parse(await readFile(path.join(root,'manager','registry.json'),'utf8'));
  const active=new Set();
  for(const record of records){
    if(record.deletedAt)continue;
    for(const role of ['shell','agent']){
      const container=await dockerInspect(`smaartex-ws-${record.id}-${role}`);
      if(!container?.State?.Running)continue;
      try{const endpoint=await liveEndpoint(record.id,role);active.add(`${record.id}:${role}`);await ensureRelay(endpoint);}
      catch(error){const event={service:'browser-controller',event:'relay.reconcile_failed',workspace:record.id,role,code:safeCode(error?.relayCode||error?.code||error?.message),phase:safeCode(error?.relayPhase),error_name:safeCode(error?.relayName),http_status:Number.isInteger(error?.relayStatus)?error.relayStatus:undefined};if(process.env.BROWSER_E2E_DIAGNOSTICS==='1')event.debug_message=error?.relayMessage||'';process.stderr.write(JSON.stringify(event)+'\n');}
    }
  }
  await sweepStaleRelays(active);
}
async function ensureBrowserJobNetwork(){
  if(!await browserEnabled())throw new Error('Managed browser gateway is disabled');
  const bootId=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  const mainGate=(await readFile(process.env.EGRESS_GATE_FILE||'/run/smaartex-egress-gate/ready','utf8')).trim().split(/\s+/);
  const expectedEgressRevision=(await readFile(new URL('../../infra/egress-policy-revision',import.meta.url),'utf8')).trim();
  const browserGate=(await readFile(browserGatePath,'utf8')).trim().split(/\s+/);
  if(mainGate.length!==2||mainGate[0]!==bootId||mainGate[1]!==expectedEgressRevision)throw new Error('Main egress destination firewall gate is not ready');
  if(browserGate.length!==2||browserGate[0]!==bootId||browserGate[1]!==browserPolicyRevision)throw new Error('Browser destination firewall gate is not ready');
  const network=await docker.getNetwork(jobNetworkName).inspect();
  const actualSubnet=network.IPAM?.Config?.[0]?.Subnet;
  if(network.Labels?.['smaartex.browser']!=='jobs'||network.Driver!=='bridge'||network.Internal!==true||network.EnableIPv6===true||actualSubnet!==jobSubnet||network.Options?.['com.docker.network.bridge.name']!==browserBridge)throw new Error('Browser job network isolation mismatch');
  const egress=await dockerInspect('smaartex-egress');if(!egress?.State?.Running||egress.Name!=='/smaartex-egress'||egress.Config?.Labels?.['com.docker.compose.service']!=='egress')throw new Error('Managed egress proxy is unavailable or has the wrong identity');
  const endpoint=egress.NetworkSettings?.Networks?.[jobNetworkName];
  if(!endpoint||endpoint.IPAddress!==proxyJobIp||!endpoint.Aliases?.includes('smaartex-egress'))throw new Error('Managed egress proxy network identity or alias is missing');
  await probeProxyListener();
}

async function probeProxyListener(){
  const name=`smaartex-browser-probe-${randomUUID()}`;
  const probe=await docker.createContainer({name,Image:workerImage,User:'1000:1000',Entrypoint:['node'],Cmd:['-e',`const n=require('node:net');const s=n.connect(3128,'smaartex-egress');const t=setTimeout(()=>process.exit(2),2500);s.once('connect',()=>{clearTimeout(t);s.destroy()});s.once('error',()=>process.exit(3))`],HostConfig:{NetworkMode:jobNetworkName,ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true'],Memory:64*1024*1024,MemorySwap:64*1024*1024,NanoCpus:100_000_000,PidsLimit:16,AutoRemove:false,LogConfig:{Type:'none'}}});
  try{await probe.start();const result=await probe.wait();if(result.StatusCode!==0)throw new Error(`Managed egress proxy listener probe failed (${result.StatusCode})`);}finally{await probe.remove({force:true}).catch(()=>{});}
}
async function sweepOrphanWorkers(){
  const containers=await docker.listContainers({all:true,filters:{label:['smaartex.browser=worker']}});
  for(const item of containers){
    const workspaceId=item.Labels?.['smaartex.browser.workspace'],jobId=item.Labels?.['smaartex.browser.job'];
    if(item.Labels?.['smaartex.browser']!=='worker'||!/^[0-9a-f-]{36}$/i.test(workspaceId||'')||!/^[0-9a-f-]{36}$/i.test(jobId||'')||item.Names?.[0]!==`/smaartex-browser-job-${jobId}`||item.Image!==workerImage)throw new Error('Unrecognized browser worker container prevents service readiness');
    const state=await docker.getContainer(item.Id).inspect();
    const expectedSpool=path.join(spoolRoot,workspaceId,jobId),outputMount=(state.Mounts||[]).find(mount=>mount.Destination==='/job'),requestMount=(state.Mounts||[]).find(mount=>mount.Destination==='/run/smaartex-browser-request.json');
    if(state.Config?.Image!==workerImage||state.Config?.User!=='1000:1000'||state.Config?.Entrypoint?.join(' ')!=='node'||state.Config?.Cmd?.join(' ')!=='/usr/local/bin/smaartex-browser-worker'||state.Config?.Labels?.['smaartex.browser']!=='worker'||state.Config?.Labels?.['smaartex.browser.workspace']!==workspaceId||state.Config?.Labels?.['smaartex.browser.job']!==jobId||state.HostConfig?.NetworkMode!==jobNetworkName||(state.Mounts||[]).length!==2||outputMount?.Type!=='bind'||outputMount?.Source!==`${expectedSpool}/output`||outputMount?.RW!==true||requestMount?.Type!=='bind'||requestMount?.Source!==`${expectedSpool}/request.json`||requestMount?.RW!==false)throw new Error('Browser worker container identity or mount mismatch');
    const worker=docker.getContainer(item.Id);await worker.remove({force:true}).catch(error=>{if(error.statusCode!==404)throw error;});
  }
}
async function sweepStaleRelays(active){
  const containers=await docker.listContainers({all:true,filters:{label:['smaartex.browser=relay']}});
  for(const item of containers){
    const workspaceId=item.Labels?.['smaartex.workspace'],role=item.Labels?.['smaartex.role'];
    if(item.Labels?.['smaartex.browser']!=='relay'||!/^[0-9a-f-]{36}$/i.test(workspaceId||'')||!['shell','agent'].includes(role)||item.Names?.[0]!==`/smaartex-browser-relay-${workspaceId}-${role}`||item.Image!==gatewayImage)continue;
    if(active.has(`${workspaceId}:${role}`))continue;
    const relay=docker.getContainer(item.Id),state=await relay.inspect();
    const configPath=path.join(relayRoot,workspaceId,`${role}.json`);
    if(state.Config?.Labels?.['smaartex.browser']!=='relay'||state.Config?.Labels?.['smaartex.workspace']!==workspaceId||state.Config?.Labels?.['smaartex.role']!==role||state.Config?.Image!==gatewayImage||(state.Mounts||[]).length!==1||state.Mounts[0].Source!==configPath||state.Mounts[0].Destination!=='/run/browser-relay/config.json'||state.Mounts[0].RW!==false||!state.NetworkSettings?.Networks?.[roleNet(workspaceId,role)])continue;
    await relay.remove({force:true}).catch(error=>{if(error.statusCode!==404)throw error;});
  }
}
async function start(){
  let listening=false,timer;
  try{
    if(!await browserEnabled()){await queue.close();await artifacts.close();await jobState.close();return;}
    await sweepOrphanWorkers();
    await cleanupAllJobSpools(spoolRoot);
    await artifacts.pruneExpired();
    await jobState.pruneExpired();
    await ensureBrowserJobNetwork();
    await app.listen({host:'0.0.0.0',port:Number(process.env.BROWSER_CONTROLLER_PORT||3003)});
    listening=true;
    await reconcile();
    serviceReady=true;
    const tick=()=>{reconciliation=reconciliation.then(reconcile).catch(()=>{});void artifacts.pruneExpired().catch(()=>{});void jobState.pruneExpired().catch(()=>{});};
    timer=setInterval(tick,30_000);timer.unref?.();
    const shutdown=async()=>{serviceReady=false;clearInterval(timer);await app.close();await queue.close();await artifacts.close();await jobState.close();};
    process.once('SIGTERM',()=>void shutdown());process.once('SIGINT',()=>void shutdown());
  }catch(error){serviceReady=false;clearInterval(timer);if(listening)await app.close().catch(()=>{});await queue.close();await artifacts.close();await jobState.close();throw error;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await start();

export {app,authorize,ensureBrowserJobNetwork,ensureRelay,liveEndpoint,queue,reconcile,runWorker,start,sweepOrphanWorkers,sweepStaleRelays};

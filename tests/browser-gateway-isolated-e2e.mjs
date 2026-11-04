import assert from 'node:assert/strict';
import Docker from 'dockerode';
import {constants as fsConstants} from 'node:fs';
import {mkdir,mkdtemp,readFile,rm,writeFile,chmod,chown} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';

if(process.env.RUN_BROWSER_GATEWAY_ISOLATED_E2E!=='1')throw new Error('Set RUN_BROWSER_GATEWAY_ISOLATED_E2E=1 to run this Docker and browser-only host-firewall acceptance test.');
const docker=new Docker({socketPath:'/var/run/docker.sock'});
const root='/opt/smaartex-code';
const workerImage='smaartex-workspace:0.161.0-browser-gateway-v1';
const roleImage=process.env.BROWSER_E2E_ROLE_IMAGE||'smaartex-workspace:0.161.0-capabilities-v1';
const gatewayImage='smaartex-browser-gateway:1.0.0';
const jobNetwork='smaartex-browser-jobs';
const testId=randomUUID();
const controlNetwork=`smaartex-browser-control-e2e-${testId.slice(0,8)}`;
const workspaceId=testId;
const roleNetwork=`smaartex-ws-${workspaceId}-shell`;
const fixtureRoot=await mkdtemp('/srv/smaartex-code/manager/browser-e2e-');
const home=path.join(fixtureRoot,'workspaces',workspaceId,'shell-home');
const project=path.join(fixtureRoot,'workspaces',workspaceId,'project');
const manager=path.join(fixtureRoot,'manager');
const enabledFile=path.join(fixtureRoot,'browser-gateway-enabled');
const keyFile=path.join(fixtureRoot,'manager_key');
const roleName=`smaartex-ws-${workspaceId}-shell`;
const controllerName=`smaartex-browser-controller-e2e-${testId.slice(0,8)}`;
const hostSpool=path.join(manager,'browser-spool');
const images=await Promise.all([workerImage,roleImage,gatewayImage].map(async image=>{try{return await docker.getImage(image).inspect();}catch{throw new Error(`Required E2E image is missing: ${image}`);}}));
assert.equal(images.length,3);

function command(command,args,env={}){
  const result=spawnSync(command,args,{cwd:root,encoding:'utf8',timeout:30_000,env:{...process.env,...env}});
  if(result.status!==0)throw new Error(`${command} ${args[0]||''} failed safely: ${result.stderr||result.stdout||result.status}`);
  return result.stdout.trim();
}
async function inspect(name){try{return await docker.getContainer(name).inspect();}catch(error){if(error.statusCode===404)return null;throw error;}}
async function removeNamed(name){const state=await inspect(name);if(state)await docker.getContainer(name).remove({force:true}).catch(()=>{});}
async function ensureNetwork(name,{subnet,internal=true,aliases}={}){
  const config={Name:name,Driver:'bridge',Internal:internal,EnableIPv6:false,Labels:{'smaartex.browser.e2e':'true'}};
  if(subnet)config.IPAM={Config:[{Subnet:subnet}]};
  return docker.createNetwork(config);
}
function findFreeWorkspaceSubnet(){
  const ids=command('docker',['network','ls','-q']).split(/\s+/).filter(Boolean);
  const existing=ids.length?JSON.parse(command('docker',['network','inspect',...ids])):[];
  const ranges=(existing||[]).flatMap(network=>(network.IPAM?.Config||[]).map(config=>config.Subnet).filter(Boolean)).map(cidr=>{
    const [address,prefixText]=cidr.split('/');if(!/^\d{1,3}(\.\d{1,3}){3}$/.test(address))return null;
    const octets=address.split('.').map(Number);if(octets.some(value=>value>255))return null;
    const bits=Number(prefixText);if(!Number.isInteger(bits)||bits<0||bits>32)return null;
    const number=octets.reduce((value,octet)=>(value*256+octet)>>>0,0)>>>0;const mask=bits===0?0:(0xffffffff<<(32-bits))>>>0;const start=(number&mask)>>>0;const size=2**(32-bits);
    return [start,start+size-1];
  }).filter(Boolean);
  for(let third=0;third<256;third++){
    const start=((10*256+203)*256+third)*256;const end=start+15;
    if(!ranges.some(([left,right])=>start<=right&&end>=left))return `10.203.${third}.0/28`;
  }
  throw new Error('No unused 10.203.0.0/16 /28 remains for the E2E workspace fixture.');
}
function stage(name,details={}){process.stdout.write(`${JSON.stringify({stage:name,...details})}\n`);}
async function runContainer({name,image,user='1000:1000',network,entrypoint,cmd,env=[],mounts=[],memory=128*1024*1024,shm=64*1024*1024,stdin}={}){
  const container=await docker.createContainer({name,Image:image,User:user,WorkingDir:'/workspace',Entrypoint:entrypoint,Cmd:cmd,Env:env,OpenStdin:stdin!==undefined,StdinOnce:stdin!==undefined,AttachStdin:stdin!==undefined,AttachStdout:true,AttachStderr:true,Labels:{'smaartex.browser.e2e':'probe'},HostConfig:{NetworkMode:network,ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true'],Memory:memory,MemorySwap:memory,NanoCpus:500_000_000,PidsLimit:64,ShmSize:shm,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=128m,mode=1777'},Binds:mounts,AutoRemove:false,LogConfig:{Type:'none'}}});
  const stream=await container.attach({stream:true,stdin:stdin!==undefined,stdout:true,stderr:true});
  const stdout=new PassThrough(),stderr=new PassThrough();let out='',err='';const done=new Promise(resolve=>stdout.once('end',resolve));docker.modem.demuxStream(stream,stdout,stderr);
  stdout.on('data',chunk=>{if(out.length<16_000)out+=chunk.toString('utf8').slice(0,16_000-out.length);});stderr.on('data',chunk=>{if(err.length<2048)err+=chunk.toString('utf8').slice(0,2048-err.length);});
  await container.start();if(stdin!==undefined)stream.end(stdin);
  const state=await container.wait();await Promise.race([done,new Promise(resolve=>setTimeout(resolve,1000))]);
  await container.remove({force:true}).catch(()=>{});
  return {code:state.StatusCode,stdout:out,stderr:err};
}
async function execWorkspace(container,cmd,stdin){
  const exec=await container.exec({Cmd:cmd,AttachStdin:stdin!==undefined,AttachStdout:true,AttachStderr:true,Tty:false,User:'1000:1000',WorkingDir:'/workspace'});
  const stream=await exec.start({hijack:true,stdin:stdin!==undefined});
  const stdout=new PassThrough(),stderr=new PassThrough();let out='',err='';const done=new Promise(resolve=>stdout.once('end',resolve));docker.modem.demuxStream(stream,stdout,stderr);
  stdout.on('data',chunk=>{if(out.length<16000)out+=chunk.toString('utf8').slice(0,16000-out.length);});stderr.on('data',chunk=>{if(err.length<2048)err+=chunk.toString('utf8').slice(0,2048-err.length);});
  if(stdin!==undefined)stream.end(stdin);
  const deadline=Date.now()+20_000;let state;
  do{state=await exec.inspect();if(!state.Running)break;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<deadline);
  if(state?.Running)throw new Error('Workspace fixture command timed out');
  await Promise.race([done,new Promise(resolve=>setTimeout(resolve,1000))]);
  if(state.ExitCode!==0)throw new Error(`Workspace fixture CLI failed safely (${state.ExitCode}): ${err}`);
  return JSON.parse(out.trim());
}
async function execContainer(container,cmd){
  const exec=await container.exec({Cmd:cmd,AttachStdout:true,AttachStderr:true,Tty:false,User:'0:0'});
  const stream=await exec.start({hijack:true});const stdout=new PassThrough(),stderr=new PassThrough();let out='',err='';const done=new Promise(resolve=>stdout.once('end',resolve));docker.modem.demuxStream(stream,stdout,stderr);
  stdout.on('data',chunk=>out+=chunk.toString('utf8'));stderr.on('data',chunk=>err+=chunk.toString('utf8'));
  const deadline=Date.now()+5000;let state;
  do{state=await exec.inspect();if(!state.Running)break;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<deadline);
  if(state?.Running)throw new Error('Controller health query timed out');
  await Promise.race([done,new Promise(resolve=>setTimeout(resolve,500))]);
  if(state.ExitCode!==0)throw new Error(`Controller health query failed safely: ${err}`);
  return JSON.parse(out.trim());
}
function safeControllerLogs(){
  const value=spawnSync('docker',['logs',controllerName],{encoding:'utf8',timeout:3000});
  const lines=`${value.stdout||''}\n${value.stderr||''}`.split(/\r?\n/).filter(line=>line.includes('relay.reconcile_failed')||line.includes('worker.failed')||line.includes('worker.setup_failed'));
  return lines.slice(-8).map(line=>{try{const event=JSON.parse(line);return {event:event.event,role:event.role,code:event.code,phase:event.phase,error_name:event.error_name,http_status:event.http_status,debug_message:event.debug_message,exit_status:event.exit_status,stderr:event.stderr,message:event.message,worker_stdout:event.worker_stdout,worker_stderr:event.worker_stderr};}catch{return {event:'unparsed-log'};}});
}
function browserPackets(chain,source){
  const result=spawnSync('iptables',['-nvxL',chain],{encoding:'utf8'});if(result.status!==0)return 0;
  for(const line of result.stdout.split('\n')){const parts=line.trim().split(/\s+/);if(parts[2]==='DROP'&&line.includes(source))return Number(parts[0])||0;}
  return 0;
}
let roleContainer,controllerContainer,controlNet,roleNetRef,hostListener,aliasWasSet=false;
const originalWorkspaceState=new Map();
for(const role of ['shell','agent'])for(const id of command('docker',['ps','-aq','--filter','label=smaartex.managed=true','--filter',`label=smaartex.role=${role}`]).split(/\s+/).filter(Boolean)){
  const value=await docker.getContainer(id).inspect();originalWorkspaceState.set(id,value.State.StartedAt);
}
const originalEgress=await docker.getContainer('smaartex-egress').inspect();
const ready=(await readFile('/run/smaartex-egress-gate/ready','utf8')).trim().split(/\s+/);
assert.equal(ready[0],(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),'Main egress gate must be current before the isolated run');
assert.equal(await inspect('smaartex-browser-controller'),null,'The production controller must not be running during this isolated candidate test');
assert.equal(await docker.getNetwork(jobNetwork).inspect().then(()=>true).catch(()=>false),false,'The browser job network must not already exist');
const aliasList=command('ipset',['list','smaartex-egress-aliases']);aliasWasSet=/172\.22\.0\.2/.test(aliasList);
let testPolicyApplied=false;

try{
  stage('fixture_setup',{workspace:workspaceId});
  await chmod(fixtureRoot,0o711);
  await mkdir(home,{recursive:true,mode:0o700});await chown(home,1000,1000);await chmod(home,0o700);await mkdir(project,{recursive:true,mode:0o700});
  await writeFile(path.join(home,'.bashrc'),'# preserve-home-smoke\n',{mode:0o600});
  await mkdir(manager,{recursive:true,mode:0o700});
  await mkdir(path.join(fixtureRoot,'workspaces'),{recursive:true,mode:0o711});await chmod(path.join(fixtureRoot,'workspaces'),0o711);
  await writeFile(keyFile,`e2e-browser-gateway-key-${testId}-0123456789abcdef`,{mode:0o400});
  await writeFile(enabledFile,'enabled\n',{mode:0o444});
  const registry=[{id:workspaceId,ownerId:'fixture-owner',slot:127,createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),threads:[]}];
  await writeFile(path.join(manager,'registry.json'),JSON.stringify(registry),{mode:0o600});
  testPolicyApplied=true;
  const browserFirewall=spawnSync('bash',[path.join(root,'scripts/browser-gateway-firewall.sh')],{cwd:root,encoding:'utf8',timeout:30000,env:{...process.env,SMAARTEX_BROWSER_ENABLED_FILE:enabledFile}});
  assert.equal(browserFirewall.status,0,browserFirewall.stderr||browserFirewall.stdout);
  const gate=(await readFile('/run/smaartex-egress-gate/browser-ready','utf8')).trim().split(/\s+/);assert.equal(gate[0],ready[0]);
  stage('firewall_ready',{revision:gate[1]});

  controlNet=await ensureNetwork(controlNetwork);
  const roleSubnet=findFreeWorkspaceSubnet();
  const roleAddress=roleSubnet.split('/')[0].replace(/\.\d+$/,value=>`.${Number(value.slice(1))+5}`);
  roleNetRef=await ensureNetwork(roleNetwork,{subnet:roleSubnet});
  roleContainer=await docker.createContainer({name:roleName,Image:roleImage,User:'1000:1000',WorkingDir:'/workspace',Entrypoint:['/usr/bin/tini','--'],Cmd:['sleep','infinity'],Env:['HOME=/home/dev','USER=dev','LANG=C.UTF-8','TERM=xterm-256color'],Labels:{'smaartex.managed':'true','smaartex.workspace':workspaceId,'smaartex.role':'shell','smaartex.browser.e2e':'true'},HostConfig:{Binds:[`${project}:/workspace:ro`,`${home}:/home/dev:rw`],NetworkMode:roleNetwork,ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true'],Memory:512*1024*1024,MemorySwap:512*1024*1024,NanoCpus:500_000_000,PidsLimit:128,ShmSize:64*1024*1024,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=64m,mode=1777'},RestartPolicy:{Name:'no'},LogConfig:{Type:'none'}},NetworkingConfig:{EndpointsConfig:{[roleNetwork]:{IPAMConfig:{IPv4Address:roleAddress}}}}});
  await roleContainer.start();

  controllerContainer=await docker.createContainer({name:controllerName,Image:gatewayImage,User:'0:0',WorkingDir:'/app',Cmd:['node','services/browser-gateway/controller.mjs'],Env:['NODE_ENV=production','BROWSER_E2E_DIAGNOSTICS=1',`DATA_ROOT=${fixtureRoot}`,`MANAGER_KEY_FILE=/run/secrets/manager_key`,`BROWSER_CONTROLLER_URL=http://browser-controller:3003/`,`BROWSER_CONTROL_NETWORK=${controlNetwork}`,`BROWSER_WORKER_IMAGE=${workerImage}`,`BROWSER_ENABLED_FILE=/run/smaartex-host/browser-gateway-enabled`,`BROWSER_GATE_FILE=/run/smaartex-egress-gate/browser-ready`,`EGRESS_GATE_FILE=/run/smaartex-egress-gate/ready`],HostConfig:{Binds:['/var/run/docker.sock:/var/run/docker.sock',`${fixtureRoot}:${fixtureRoot}`,`${keyFile}:/run/secrets/manager_key:ro`,`${enabledFile}:/run/smaartex-host/browser-gateway-enabled:ro`,'/run/smaartex-egress-gate:/run/smaartex-egress-gate:ro'],ReadonlyRootfs:true,CapDrop:['ALL'],CapAdd:['CHOWN','DAC_OVERRIDE','FOWNER'],SecurityOpt:['no-new-privileges:true'],Memory:512*1024*1024,MemorySwap:512*1024*1024,NanoCpus:1_000_000_000,PidsLimit:128,Tmpfs:{'/tmp':'rw,nosuid,nodev,size=64m,mode=1777'},RestartPolicy:{Name:'no'},LogConfig:{Type:'json-file',Config:{'max-size':'1m','max-file':'1'}}},NetworkingConfig:{EndpointsConfig:{[controlNetwork]:{Aliases:['browser-controller']}}}});
  await controllerContainer.start();

  let health;
  for(let attempt=0;attempt<120;attempt+=1){
    const targetState=await controllerContainer.inspect();
    if(targetState.State.Status==='running')health=await execContainer(controllerContainer,['node','-e','fetch("http://127.0.0.1:3003/healthz").then(r=>r.json()).then(x=>process.stdout.write(JSON.stringify(x))).catch(()=>process.exit(1))']).catch(()=>undefined);
    if(health?.browser_service_available===true)break;
    await new Promise(resolve=>setTimeout(resolve,500));
  }
  assert.equal(health?.browser_service_available,true,'Controller must finish proxy readiness and reconcile only the fake workspace fixture');
  await docker.getNetwork(jobNetwork).inspect();

  const clientPath=`/home/dev/.smaartex-tools/browser/${workspaceId}/shell/browser-client.mjs`;
  const guide=await readFile(path.join(home,'.smaartex-tools/browser/README.md'),'utf8');assert.ok(guide.includes(clientPath));
  const bashrc=await readFile(path.join(home,'.bashrc'),'utf8');assert.equal(bashrc,'# preserve-home-smoke\n');
  const relay=await inspect(`smaartex-browser-relay-${workspaceId}-shell`);
  stage('relay_ready',{running:relay?.State?.Running===true,ip:relay?.NetworkSettings?.Networks?.[roleNetwork]?.IPAddress||null,controller_events:safeControllerLogs()});
  const transport=await execWorkspace(roleContainer,['node','-e',`const dns=require('node:dns').promises;(async()=>{let address=null,health=null;try{address=(await dns.lookup('smaartex-browser')).address;const r=await fetch('http://smaartex-browser:8083/healthz',{signal:AbortSignal.timeout(2500)});health=r.status;}catch{}process.stdout.write(JSON.stringify({address,health}));})()`]);
  stage('workspace_relay_transport',transport);
  const caps=await execWorkspace(roleContainer,['node',clientPath,'capabilities']);
  assert.equal(caps.browser_service_available,true);assert.equal(caps.role,'shell');
  stage('client_capabilities',{browser_service_available:caps.browser_service_available,role:caps.role});

  const publicProxyProbe=await runContainer({name:`smaartex-browser-public-probe-${testId.slice(0,8)}`,image:workerImage,network:jobNetwork,entrypoint:['/usr/bin/curl'],cmd:['--silent','--show-error','--proxy','http://smaartex-egress:3128','--connect-timeout','5','--max-time','12','--output','/dev/null','--write-out','%{http_connect}|%{http_code}','https://example.com/'],memory:96*1024*1024});
  assert.equal(publicProxyProbe.code,0,`public Squid request failed (exit=${publicProxyProbe.code}, connect+origin=${publicProxyProbe.stdout})`);assert.match(publicProxyProbe.stdout,/^200\|200$/);
  stage('public_squid_https',{curl_exit:publicProxyProbe.code,http_connect:publicProxyProbe.stdout.split('|')[0],origin_http_status:publicProxyProbe.stdout.split('|')[1]});

  const submitted=await execWorkspace(roleContainer,['node',clientPath,'submit'],JSON.stringify({url:'https://example.com/',wait_ms:0,scroll_steps:0,click_links:[]}));
  assert.equal(submitted.status,'queued');
  stage('job_queued',{job_id:submitted.id,status:submitted.status});
  let state;
  for(let attempt=0;attempt<120;attempt+=1){
    state=await execWorkspace(roleContainer,['node',clientPath,'status',submitted.id]);
    if(state.status==='completed'||state.status==='failed')break;
    await new Promise(resolve=>setTimeout(resolve,500));
  }
  if(state.status==='failed')stage('job_worker_diagnostics',{status:state.status,error_code:state.errorCode,controller_events:safeControllerLogs()});
  assert.equal(state.status,'completed',`public HTTPS capture failed: ${state.errorCode||'unknown'}`);
  stage('job_completed',{status:state.status,http_status:state.summary.status,final_hostname:state.summary.final_hostname,business_matches:state.summary.business_match_count});
  assert.equal(state.summary.status,200);assert.equal(state.summary.final_hostname,'example.com');assert.equal(state.summary.business_match_count,0);
  const artifact=await execWorkspace(roleContainer,['node',clientPath,'artifact',submitted.id]);
  assert.equal(artifact.format,'smaartex-browser-json-capture-v1');assert.ok(Array.isArray(artifact.responses));
  assert.equal(artifact.responses.every(response=>response.classification==='unclassified_json'),true);
  assert.doesNotMatch(JSON.stringify(artifact),/must-not-be-captured|authorization|cookie/i);

  const proxyPrivate=await runContainer({name:`smaartex-browser-private-probe-${testId.slice(0,8)}`,image:workerImage,network:jobNetwork,entrypoint:['/usr/bin/curl'],cmd:['--silent','--show-error','--insecure','--proxy','http://smaartex-egress:3128','--connect-timeout','4','--max-time','8','--output','/dev/null','--write-out','%{http_connect}|%{http_code}','https://127.0.0.1/'],memory:96*1024*1024});
  assert.equal(proxyPrivate.code,56,`private CONNECT should be denied by Squid (status=${proxyPrivate.code}, output=${proxyPrivate.stdout})`);assert.match(proxyPrivate.stdout,/^403\|000$/);
  stage('private_connect_denied',{curl_exit:proxyPrivate.code,http_connect:proxyPrivate.stdout.split('|')[0],origin_http_status:proxyPrivate.stdout.split('|')[1]});

  const directPublic=await runContainer({name:`smaartex-browser-direct-probe-${testId.slice(0,8)}`,image:workerImage,network:jobNetwork,entrypoint:['/usr/bin/curl'],cmd:['--silent','--show-error','--noproxy','*','--connect-timeout','3','--max-time','4','--output','/dev/null','https://example.com/'],memory:96*1024*1024});
  assert.notEqual(directPublic.code,0,'Direct public egress from the internal job network must fail');
  stage('direct_public_egress_denied',{curl_exit:directPublic.code});

  const gateway=(await docker.getNetwork(jobNetwork).inspect()).IPAM.Config[0].Gateway;
  hostListener=net.createServer(socket=>socket.end('forbidden-host-listener'));
  await new Promise((resolve,reject)=>{hostListener.once('error',reject);hostListener.listen(39241,gateway,()=>{hostListener.off('error',reject);resolve();});});
  const inputDropsBefore=browserPackets('SMAARTEX-BROWSER-HOST','172.22.0.0/24');
  const directHost=await runContainer({name:`smaartex-browser-host-probe-${testId.slice(0,8)}`,image:workerImage,network:jobNetwork,entrypoint:['node'],cmd:['-e',`const n=require('node:net'),s=n.connect(39241,'${gateway}');let done=false;const finish=x=>{if(done)return;done=true;console.log(x);process.exit(x==='CONNECTED'?9:0)};s.once('connect',()=>finish('CONNECTED'));s.once('error',()=>finish('BLOCKED'));setTimeout(()=>finish('BLOCKED_TIMEOUT'),2500)`],memory:96*1024*1024});
  assert.equal(directHost.code,0);assert.doesNotMatch(directHost.stdout,/CONNECTED/);
  const inputDropsAfter=browserPackets('SMAARTEX-BROWSER-HOST','172.22.0.0/24');assert.ok(inputDropsAfter>inputDropsBefore,'host INPUT browser DROP counter should increase');
  await new Promise(resolve=>hostListener.close(resolve));hostListener=null;

  const proxyAfter=await docker.getContainer('smaartex-egress').inspect();assert.equal(proxyAfter.Id,originalEgress.Id);assert.equal(proxyAfter.State.StartedAt,originalEgress.State.StartedAt);
  const hostWorkspaceState=new Map();
  for(const [id] of originalWorkspaceState){const state=await docker.getContainer(id).inspect();hostWorkspaceState.set(id,state.State.StartedAt);}
  for(const [id,startedAt] of originalWorkspaceState)assert.equal(hostWorkspaceState.get(id),startedAt,'existing managed workspace StartedAt must stay unchanged');
  process.stdout.write(JSON.stringify({ok:true,scope:'disposable controller/workspace fixture on production host firewall and Squid; packet netns results are separate',controller:'real Docker candidate',workspace_fixture:'temporary managed-label role container',browser_version:state.summary.browser_version,public_https_status:state.summary.status,private_connect:proxyPrivate.stdout,direct_egress:directPublic.code,host_input_drop_counter_delta:inputDropsAfter-inputDropsBefore,live_workspace_count:originalWorkspaceState.size,egress_started_at_unchanged:true})+'\n');
}catch(error){
  stage('failure',{code:typeof error?.code==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(error.code)?error.code:'E2EFailed',message:String(error?.message||'E2EFailed').slice(0,240)});
  throw error;
}finally{
  await new Promise(resolve=>hostListener?.close(()=>resolve())||resolve());
  await removeNamed(roleName);
  if(controllerContainer)await controllerContainer.stop({t:10}).catch(()=>{});
  await removeNamed(controllerName);
  await removeNamed(`smaartex-browser-relay-${workspaceId}-shell`);
  const currentJobNetwork=await docker.getNetwork(jobNetwork).inspect().catch(()=>null);
  if(currentJobNetwork?.Labels?.['smaartex.browser']==='jobs'){
    const egress=await docker.getContainer('smaartex-egress').inspect().catch(()=>null);
    if(egress&&currentJobNetwork.Containers?.[egress.Id]){
      try{command('docker',['network','disconnect','-f',jobNetwork,'smaartex-egress']);}
      catch(error){process.stderr.write(`WARNING: could not detach Squid from temporary browser network: ${error.message}\n`);}
    }
    if(Object.keys(currentJobNetwork.Containers||{}).length<=1)try{command('docker',['network','rm',jobNetwork]);}catch(error){process.stderr.write(`WARNING: could not remove temporary browser network: ${error.message}\n`);}
  }
  for(const [name,reference] of [[roleNetwork,roleNetRef],[controlNetwork,controlNet]])if(reference){
    const network=await docker.getNetwork(name).inspect().catch(()=>null);
    if(network?.Labels?.['smaartex.browser.e2e']==='true'&&Object.keys(network.Containers||{}).length===0){
      try{command('docker',['network','rm',name]);}catch(error){process.stderr.write(`WARNING: could not remove temporary network ${name}: ${error.message}\n`);}
    }
  }
  if(testPolicyApplied){
    const remove=spawnSync('bash',[path.join(root,'scripts/browser-gateway-firewall.sh'),'--remove'],{cwd:root,encoding:'utf8',timeout:15000,env:{...process.env,SMAARTEX_BROWSER_ENABLED_FILE:enabledFile}});
    if(remove.status!==0)process.stderr.write('WARNING: browser firewall cleanup did not complete; host browser-only chains may remain fail-closed.\n');
    if(!aliasWasSet)spawnSync('ipset',['del','smaartex-egress-aliases','172.22.0.2'],{encoding:'utf8'});
  }
  await rm(fixtureRoot,{recursive:true,force:true});
}

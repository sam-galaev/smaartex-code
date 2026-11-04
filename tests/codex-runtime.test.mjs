import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Docker from 'dockerode';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';
import {modeSettings,SUBAGENT_DEVELOPER_INSTRUCTIONS} from '../packages/shared/workflow.ts';

test('root coordinator receives managed browser discovery guidance without changing fixed child contract',()=>{
  const settings=modeSettings('discussion','gpt-6-astra','medium',false).collaborationMode.settings.developer_instructions;
  assert.match(settings,/\/home\/dev\/\.smaartex-tools\/browser\/README\.md/);
  assert.match(settings,/include this absolute path and the read-only\/unclassified-evidence limits/);
  assert.match(settings,/installing browser packages or changing the project/);
  assert.doesNotMatch(SUBAGENT_DEVELOPER_INSTRUCTIONS,/smaartex-tools|browser\.README|public webpage JSON/);
});

test('real Codex fresh threads can be read and reused before a rollout exists; closing bridge leaves no process',{timeout:60000},async()=>{
  const docker=new Docker();const directory=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-native-thread-'));
  await fs.chown(directory,1000,1000);await fs.mkdir(path.join(directory,'.codex'));await fs.chown(path.join(directory,'.codex'),1000,1000);
  await fs.copyFile(new URL('../docker/workspace/policy/config.toml',import.meta.url),path.join(directory,'.codex/config.toml'));
  const policy=path.resolve(new URL('../docker/workspace/policy',import.meta.url).pathname);
  const container=await docker.createContainer({Image:process.env.CODEX_TEST_IMAGE||'smaartex-workspace:0.161.0-capabilities-v1',User:'1000:1000',Cmd:['sleep','infinity'],Env:['HOME=/home/dev','CODEX_HOME=/home/dev/.codex','LOCAL_BROKER_PLACEHOLDER=local'],HostConfig:{NetworkMode:'none',CapDrop:['ALL'],ReadonlyRootfs:true,SecurityOpt:['no-new-privileges:true'],Binds:[`${directory}:/home/dev:rw`,`${policy}/config.toml:/etc/codex/config.toml:ro`,`${policy}/requirements.toml:/etc/codex/requirements.toml:ro`],Tmpfs:{'/tmp':'rw,mode=1777,size=64m'}}});
  let bridge;
  try{
    await container.start();bridge=new CodexBridge(docker,container,async()=>{});await bridge.start(false);
    const catalog=await bridge.call('model/list',{});assert.ok(catalog.data.some(m=>m.model==='gpt-6-astra'));
    const model='gpt-6-astra';
    const started=await bridge.call('thread/start',{cwd:'/workspace',model});
    const read=await bridge.call('thread/read',{threadId:started.thread.id,includeTurns:true});assert.deepEqual(read.thread,started.thread);
    const resumed=await bridge.call('thread/resume',{threadId:started.thread.id,cwd:'/workspace'});assert.equal(resumed.thread.id,started.thread.id);
    await bridge.call('thread/archive',{threadId:started.thread.id});
    const empty=await bridge.call('thread/start',{cwd:'/workspace',model});
    bridge.close();await new Promise(resolve=>setTimeout(resolve,1000));
    const top=await container.top({ps_args:'-eo pid,args'});assert.ok(top.Processes.every(row=>!row.slice(1).join(' ').includes('codex app-server')));
    bridge=new CodexBridge(docker,container,async()=>{});await bridge.start(false);
    await assert.rejects(()=>bridge.call('thread/resume',{threadId:empty.thread.id,cwd:'/workspace'}),/no rollout found|rollout.*not found/i);
    await assert.rejects(()=>bridge.call('thread/read',{threadId:empty.thread.id,includeTurns:true}),/thread not loaded:/i);
    await assert.rejects(()=>bridge.call('thread/archive',{threadId:empty.thread.id}),/no rollout found|thread [0-9a-f-]{36} not found/i);
  }finally{bridge?.close();await container.remove({force:true});await fs.rm(directory,{recursive:true,force:true});}
});

test('CodexBridge applies proxy environment policy over a legacy pinned image config without changing the image',{timeout:60000},async()=>{
  const docker=new Docker(),directory=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-legacy-codex-policy-'));
  await fs.chown(directory,1000,1000);await fs.mkdir(path.join(directory,'.codex'));await fs.chown(path.join(directory,'.codex'),1000,1000);
  const current=await fs.readFile(new URL('../docker/workspace/policy/config.toml',import.meta.url),'utf8');
  const legacy=current.replace(/include_only\s*=\s*\[[^\]]*\]/,'include_only = ["PATH", "HOME", "USER", "LANG", "TERM", "GH_CONFIG_DIR", "GIT_CONFIG_GLOBAL", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]');
  assert.notEqual(legacy,current);const legacyFile=path.join(directory,'legacy-config.toml');await fs.writeFile(legacyFile,legacy,{mode:0o444});await fs.copyFile(legacyFile,path.join(directory,'.codex/config.toml'));await fs.chmod(path.join(directory,'.codex/config.toml'),0o444);
  const policy=path.resolve(new URL('../docker/workspace/policy',import.meta.url).pathname);
  const image=process.env.CODEX_TEST_IMAGE||'smaartex-workspace:0.161.0-capabilities-v1';
  const container=await docker.createContainer({Image:image,User:'1000:1000',Cmd:['sleep','infinity'],Env:['HOME=/home/dev','CODEX_HOME=/home/dev/.codex','LOCAL_BROKER_PLACEHOLDER=local','HTTP_PROXY=http://smaartex-egress:3128','HTTPS_PROXY=http://smaartex-egress:3128','http_proxy=http://smaartex-egress:3128','https_proxy=http://smaartex-egress:3128','NO_PROXY=localhost,127.0.0.1,auth-broker','no_proxy=localhost,127.0.0.1,auth-broker','NODE_USE_ENV_PROXY=1'],HostConfig:{NetworkMode:'none',CapDrop:['ALL'],ReadonlyRootfs:true,SecurityOpt:['no-new-privileges:true'],Binds:[`${directory}:/home/dev:rw`,`${legacyFile}:/etc/codex/config.toml:ro`,`${policy}/requirements.toml:/etc/codex/requirements.toml:ro`],Tmpfs:{'/tmp':'rw,mode=1777,size=64m'}}});
  let bridge;
  try{
    await container.start();bridge=new CodexBridge(docker,container,async()=>{});await bridge.start(false);
    const managed=await fs.readFile(path.join(directory,'.codex/config.toml'),'utf8');
    for(const name of ['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','NO_PROXY','no_proxy','NODE_USE_ENV_PROXY'])assert.match(managed,new RegExp(`"${name}"`));
    assert.match(managed,/approval_policy = "never"/);assert.match(managed,/sandbox_mode = "danger-full-access"/);assert.match(managed,/apps = false/);
    const effective=await bridge.call('config/read',{cwd:'/workspace',includeLayers:false});
    for(const name of ['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','NO_PROXY','no_proxy','NODE_USE_ENV_PROXY'])assert.ok(effective.config.shell_environment_policy.include_only.includes(name));
    assert.deepEqual((await container.inspect()).Config.Image,image);
    // The app-server initialized successfully from that effective config. Model
    // the filtered command env and assert the lowercase values survive while an
    // unrelated sensitive variable remains excluded.
    const allowlist=effective.config.shell_environment_policy.include_only;
    const provided={PATH:'/usr/bin:/bin',HOME:'/home/dev',HTTP_PROXY:'http://smaartex-egress:3128',HTTPS_PROXY:'http://smaartex-egress:3128',http_proxy:'http://smaartex-egress:3128',https_proxy:'http://smaartex-egress:3128',NO_PROXY:'localhost,127.0.0.1,auth-broker',no_proxy:'localhost,127.0.0.1,auth-broker',NODE_USE_ENV_PROXY:'1',UNRELATED_SECRET:'excluded'};
    const childEnv=Object.fromEntries(allowlist.filter(name=>name in provided).map(name=>[name,provided[name]]));
    const command=await container.exec({Cmd:['sh','-c','printf "%s\\n" "$NODE_USE_ENV_PROXY" "$http_proxy" "$https_proxy"; test -z "${UNRELATED_SECRET+x}"'],Env:Object.entries(childEnv).map(([k,v])=>`${k}=${v}`),User:'1000:1000',AttachStdout:true,AttachStderr:true});
    const stream=await command.start({hijack:true,stdin:false});let output='';await new Promise((resolve,reject)=>{docker.modem.demuxStream(stream,{write:x=>output+=x.toString(),end:resolve},{write:x=>reject(Error(x.toString())),end:resolve});stream.on('end',resolve);stream.on('error',reject);});
    assert.match(output,/1\r?\nhttp:\/\/smaartex-egress:3128\r?\nhttp:\/\/smaartex-egress:3128/);assert.equal((await command.inspect()).ExitCode,0);
  }finally{bridge?.close();await container.remove({force:true});await fs.rm(directory,{recursive:true,force:true});}
});

test('a child agent keeps the workspace busy after its parent turn completes',()=>{
 const bridge=new CodexBridge({}, {}, async()=>{});
 bridge.receive({method:'turn/started',params:{threadId:'root',turn:{id:'parent'}}});
 bridge.receive({method:'item/completed',params:{threadId:'root',item:{type:'subAgentActivity',agentThreadId:'child',kind:'started'}}});
 bridge.receive({method:'turn/completed',params:{threadId:'root',turn:{id:'parent'}}});assert.equal(bridge.busy,true);
 bridge.receive({method:'item/completed',params:{threadId:'root',item:{type:'subAgentActivity',agentThreadId:'child',kind:'completed'}}});assert.equal(bridge.busy,false);
});

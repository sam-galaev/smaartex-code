import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Docker from 'dockerode';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';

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

test('a child agent keeps the workspace busy after its parent turn completes',()=>{
 const bridge=new CodexBridge({}, {}, async()=>{});
 bridge.receive({method:'turn/started',params:{threadId:'root',turn:{id:'parent'}}});
 bridge.receive({method:'item/completed',params:{threadId:'root',item:{type:'subAgentActivity',agentThreadId:'child',kind:'started'}}});
 bridge.receive({method:'turn/completed',params:{threadId:'root',turn:{id:'parent'}}});assert.equal(bridge.busy,true);
 bridge.receive({method:'item/completed',params:{threadId:'root',item:{type:'subAgentActivity',agentThreadId:'child',kind:'completed'}}});assert.equal(bridge.busy,false);
});

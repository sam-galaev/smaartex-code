import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Docker from 'dockerode';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';
import {modeSettings} from '../packages/shared/workflow.ts';

test('Docker read-only project permits inspection, blocks parent and child writes, restores empty sessions and execute writes',{timeout:60000},async()=>{
  const docker=new Docker(),directory=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-readonly-'));let container,bridge;
  await fs.chown(directory,1000,1000);
  for(const name of ['project','codex']){await fs.mkdir(path.join(directory,name));await fs.chown(path.join(directory,name),1000,1000);}
  await fs.writeFile(path.join(directory,'project','existing.txt'),'existing');
  async function start(readOnly,saved={}) {
    const policy=path.resolve(new URL('../docker/workspace/policy',import.meta.url).pathname);
    container=await docker.createContainer({Image:process.env.CODEX_TEST_IMAGE||'smaartex-workspace:0.161.0-capabilities-v1',User:'1000:1000',Cmd:['sleep','infinity'],Env:['HOME=/home/dev','CODEX_HOME=/home/dev/.codex','LOCAL_BROKER_PLACEHOLDER=fixture'],HostConfig:{NetworkMode:'none',CapDrop:['ALL'],ReadonlyRootfs:true,SecurityOpt:['no-new-privileges:true'],Binds:[`${directory}/project:/workspace:${readOnly?'ro':'rw'}`,`${directory}/codex:/home/dev/.codex:rw`,`${policy}/config.toml:/etc/codex/config.toml:ro`,`${policy}/requirements.toml:/etc/codex/requirements.toml:ro`],Tmpfs:{'/tmp':'rw,mode=1777,size=64m'}}});
    await container.start();bridge=new CodexBridge(docker,container,async()=>{});bridge.freshThreads=new Map(Object.entries(saved));await bridge.start(false);
  }
  try {
    await start(true);
    const sandboxPolicy=modeSettings('discussion','gpt-6-astra','medium',true).sandboxPolicy;
    const run=command=>bridge.call('command/exec',{command,cwd:'/workspace',sandboxPolicy});
    const read=await run(['cat','/workspace/existing.txt']);assert.equal(read.exitCode,0,read.stderr);assert.equal(read.stdout,'existing');
    const write=await run(['sh','-c','printf blocked > /workspace/blocked.txt']);assert.notEqual(write.exitCode,0);assert.match(write.stderr,/Read-only file system/i);
    const child=await run(['python3','-c',"import subprocess; raise SystemExit(subprocess.run(['sh','-c','printf blocked > /workspace/child.txt']).returncode)"]);assert.notEqual(child.exitCode,0);assert.match(child.stderr,/Read-only file system/i);
    const edit=await run(['sh','-c','printf changed > /workspace/existing.txt']);assert.notEqual(edit.exitCode,0);
    const unlink=await run(['rm','/workspace/existing.txt']);assert.notEqual(unlink.exitCode,0);
    const catalog=await bridge.call('model/list',{});const model=(catalog.data.find(item=>item.isDefault)||catalog.data[0]).model;
    const fresh=await bridge.call('thread/start',{cwd:'/workspace',model});const saved=Object.fromEntries(bridge.freshThreads);
    bridge.close();await container.remove({force:true});container=null;
    await start(false,saved);
    const restored=await bridge.call('thread/read',{threadId:fresh.thread.id,includeTurns:true});assert.equal(restored.thread.id,fresh.thread.id);assert.deepEqual(restored.thread.turns,[]);
    const resumed=await bridge.call('thread/resume',{threadId:fresh.thread.id,cwd:'/workspace',model});assert.equal(resumed.replacedThreadId,fresh.thread.id);assert.notEqual(resumed.thread.id,fresh.thread.id);
    const execute=await bridge.call('command/exec',{command:['sh','-c','test ! -e /workspace/blocked.txt && test ! -e /workspace/child.txt && printf allowed > /workspace/allowed.txt'],cwd:'/workspace',sandboxPolicy:modeSettings('discussion','gpt-6-astra','medium',false).sandboxPolicy});assert.equal(execute.exitCode,0,execute.stderr);
    assert.equal(await fs.readFile(path.join(directory,'project','existing.txt'),'utf8'),'existing');assert.equal(await fs.readFile(path.join(directory,'project','allowed.txt'),'utf8'),'allowed');
    // No inference endpoint or credentials are available. Starting and immediately
    // interrupting a turn still validates protocol settings and saves local history.
    const turn=await bridge.call('turn/start',{threadId:resumed.thread.id,input:[{type:'text',text:'Fixture history; no inference endpoint.',text_elements:[]}],...modeSettings('discussion','gpt-6-astra','medium',false)});
    await bridge.call('turn/interrupt',{threadId:resumed.thread.id,turnId:turn.turn.id}).catch(error=>{if(!/no active turn/i.test(error.message))throw error;});
    for(let i=0;i<100&&bridge.busy;i++)await new Promise(resolve=>setTimeout(resolve,20));
    bridge.close();await container.remove({force:true});container=null;await start(true);
    const archivedRead=await bridge.call('thread/read',{threadId:resumed.thread.id,includeTurns:true});assert.equal(archivedRead.thread.id,resumed.thread.id);assert.ok(Array.isArray(archivedRead.thread.turns),'Direct thread/read returns saved history metadata without starting a model turn');
    const persisted=await bridge.call('thread/resume',{threadId:resumed.thread.id,cwd:'/workspace',model});assert.equal(persisted.thread.id,resumed.thread.id);assert.equal(persisted.replacedThreadId,undefined);assert.ok(persisted.thread.turns.length);
    const planTurn=await bridge.call('turn/start',{threadId:persisted.thread.id,input:[{type:'text',text:'Plan only; no inference endpoint.',text_elements:[]}],...modeSettings('discussion','gpt-6-astra','medium',true)});
    await bridge.call('turn/interrupt',{threadId:persisted.thread.id,turnId:planTurn.turn.id}).catch(error=>{if(!/no active turn/i.test(error.message))throw error;});
  }finally{bridge?.close();await container?.remove({force:true});await fs.rm(directory,{recursive:true,force:true});}
});

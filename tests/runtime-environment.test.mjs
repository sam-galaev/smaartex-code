import assert from 'node:assert/strict';
import test from 'node:test';
import {RUNTIME_ENVIRONMENT_LABEL,RUNTIME_ENVIRONMENT_VERSION,migrateRuntimeEnvironmentContainers,runtimeEnvironmentIsBusy,runtimeEnvironmentMigration} from '../services/workspace-manager/src/runtime-environment.ts';
import {WebsocketInitializationTracker} from '../services/workspace-manager/src/websocket-lifecycle.ts';
import {SessionLock} from '../services/workspace-manager/src/session-lock.ts';

const legacy=(running=false)=>({State:{Running:running},Config:{Labels:{'smaartex.managed':'true'},Env:['HTTPS_PROXY=http://smaartex-egress:3128']}});
const current=(running=false)=>({State:{Running:running},Config:{Labels:{[RUNTIME_ENVIRONMENT_LABEL]:RUNTIME_ENVIRONMENT_VERSION},Env:['HTTPS_PROXY=http://smaartex-egress:3128','NODE_USE_ENV_PROXY=1']}});

test('migration defers busy or running containers, including a partial pair',async()=>{
  for(const [containers,busy] of [
    [{shell:legacy(true),agent:legacy(true)},false],
    [{shell:legacy(false),agent:legacy(false)},true],
    [{shell:legacy(false),agent:legacy(true)},true],
  ]){
    const calls=[];
    const result=await migrateRuntimeEnvironmentContainers(containers,busy,{
      verify:()=>calls.push('verify'),closeAgent:()=>calls.push('close'),remove:()=>calls.push('remove'),create:()=>calls.push('create'),
    });
    assert.equal(result.deferred,true);assert.deepEqual(calls,[]);
  }
});

test('a stopped legacy pair is migrated after all persistent mounts are verified',async()=>{
  const calls=[];
  const result=await migrateRuntimeEnvironmentContainers({shell:legacy(false),agent:legacy(false)},false,{
    verify:role=>calls.push(`verify:${role}`),closeAgent:()=>calls.push('close-agent'),
    remove:async(role,container)=>{assert.equal(container.State.Running,false);calls.push(`remove:${role}`);},
    create:async role=>calls.push(`create:${role}`),
  });
  assert.equal(result.deferred,false);
  assert.deepEqual(calls,['verify:shell','verify:agent','close-agent','remove:shell','create:shell','remove:agent','create:agent']);
});

test('all old mounts are verified before either stopped container is removed',async()=>{
  const calls=[];
  await migrateRuntimeEnvironmentContainers({shell:legacy(),agent:legacy()},false,{
    verify:role=>calls.push(`verify:${role}`),closeAgent:()=>calls.push('close-agent'),
    remove:async role=>calls.push(`remove:${role}`),create:async role=>calls.push(`create:${role}`),
  });
  assert.deepEqual(calls,['verify:shell','verify:agent','close-agent','remove:shell','create:shell','remove:agent','create:agent']);
});

test('a failed partial migration can retry without recreating an already current role',async()=>{
  const containers={shell:legacy(),agent:legacy()};let failOnce=true;const calls=[];
  const ops={
    verify:()=>{},closeAgent:()=>{},
    remove:async role=>{calls.push(`remove:${role}`);delete containers[role];},
    create:async role=>{calls.push(`create:${role}`);if(role==='shell'&&failOnce){failOnce=false;throw Error('simulated create failure');}containers[role]=current(false);},
  };
  await assert.rejects(migrateRuntimeEnvironmentContainers(containers,false,ops),/simulated create failure/);
  await migrateRuntimeEnvironmentContainers(containers,false,ops);
  assert.deepEqual(calls,['remove:shell','create:shell','remove:agent','create:agent']);
  assert.deepEqual(runtimeEnvironmentMigration(containers,false).stale,[]);
});

test('a valid new container is left alone; missing Node proxy env requires recreation',()=>{
  assert.deepEqual(runtimeEnvironmentMigration({shell:current(true),agent:current(false)},false).stale,[]);
  const broken=current(false);broken.Config.Env=['HTTPS_PROXY=http://smaartex-egress:3128'];
  assert.deepEqual(runtimeEnvironmentMigration({shell:broken},false).stale,['shell']);
});

test('an image update requires stopped migration even when the runtime label is current',async()=>{
  const shell={...current(true),Image:'sha256:old'},agent={...current(),Image:'sha256:agent'};
  const images={shell:'sha256:new',agent:'sha256:agent'};
  assert.deepEqual(runtimeEnvironmentMigration({shell,agent},false,images),{stale:['shell'],deferred:true});
  shell.State.Running=false;
  const actions=[];
  await migrateRuntimeEnvironmentContainers({shell,agent},false,{images,verify:role=>actions.push(`verify:${role}`),closeAgent:()=>{},remove:async role=>actions.push(`remove:${role}`),create:async role=>actions.push(`create:${role}`)});
  assert.deepEqual(actions,['verify:shell','remove:shell','create:shell']);
});

test('the initiating WebSocket is excluded from busy state while competing starts block migration',()=>{
  const idle={hasProcesses:false,terminals:0,activeTurn:false,agentServerRunning:false};
  assert.equal(runtimeEnvironmentIsBusy(idle,0,1,true,false,false,false,false),false);
  assert.equal(runtimeEnvironmentIsBusy(idle,1,1,true,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy(idle,1,2,true,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy(idle,1,0,false,false,false,false,false),false);
  assert.equal(runtimeEnvironmentIsBusy(idle,1,1,false,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy(idle,2,0,false,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy({...idle,hasProcesses:true},1,1,true,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy({...idle,terminals:1},1,1,true,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy({...idle,activeTurn:true},1,1,true,false,false,false,false),true);
  assert.equal(runtimeEnvironmentIsBusy({...idle,agentServerRunning:true},1,1,true,false,false,false,true),true);
});

test('cancelled queued sockets stop counting immediately; active initialization remains guarded until completion',async()=>{
  const tracker=new WebsocketInitializationTracker(),first=tracker.begin('workspace');
  first.cancel();assert.equal(first.cancelled,true);assert.equal(tracker.count('workspace'),0);
  const competing=tracker.begin('workspace');competing.activate();assert.equal(tracker.count('workspace'),1);assert.equal(tracker.owns('workspace',competing.token),true);
  competing.cancel();assert.equal(competing.cancelled,true);assert.equal(tracker.count('workspace'),1);
  competing.complete();assert.equal(tracker.has('workspace'),false);
  competing.complete();assert.equal(tracker.has('workspace'),false);
});

test('socket cancellation racing with lock acquisition skips work but keeps the active tracker until cleanup',async()=>{
  const tracker=new WebsocketInitializationTracker(),lock=new SessionLock(),socket=tracker.begin('workspace');let initialized=false;
  const result=await lock.runCancellable('workspace',()=>socket.cancelled,()=>{socket.activate();socket.cancel();},async()=>{initialized=true;});
  assert.equal(result,undefined);assert.equal(initialized,false);assert.equal(tracker.count('workspace'),1);
  socket.complete();assert.equal(tracker.count('workspace'),0);
});

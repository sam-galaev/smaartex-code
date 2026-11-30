import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import {checkWorkspaceWake, idleStopSkipReason, passiveWorkspaceRequest, stopWorkspaceRoles, workspaceReadIsPassive} from '../services/workspace-manager/src/workspace-idle.ts';
import {registerWorkspaceRequestLeases} from '../services/workspace-manager/src/workspace-request-leases.ts';

test('an owned idle agent server may sleep, including with a connected tab',()=>{
  const activity={agentServerRunning:true,busy:false,packages:{job:null}};
  assert.equal(idleStopSkipReason(activity,'old','old',false,true),null);
  assert.equal(idleStopSkipReason(activity,'new','old',false,true),'activity');
  assert.equal(idleStopSkipReason(activity,'old',undefined,true,true),'busy');
  assert.equal(idleStopSkipReason(activity,'old',undefined,false,false),'busy');
  assert.equal(idleStopSkipReason({...activity,busy:true},'old',undefined,false,true),'busy');
  for(const state of ['queued','building'])assert.equal(idleStopSkipReason({...activity,packages:{job:{state}}},'old',undefined,false,true),'busy');
});
test('idle sleep permits deliberate lazy wake while manual stop requires explicit Start',()=>{
  assert.throws(()=>checkWorkspaceWake({idleStopped:true},false,true),{statusCode:409});
  assert.doesNotThrow(()=>checkWorkspaceWake({idleStopped:true},false,false));
  for(const read of [true,false])assert.throws(()=>checkWorkspaceWake({manualStopped:true},false,read),{code:'WORKSPACE_STOPPED'});
  assert.doesNotThrow(()=>checkWorkspaceWake({manualStopped:true},true,false));
});
test('only read calls may opt in to passive runtime admission',()=>{
  assert.equal(passiveWorkspaceRequest('GET','/workspaces/:id/file',undefined,{}),false);
  assert.equal(passiveWorkspaceRequest('GET','/workspaces/:id/file','1',{}),true);
  assert.equal(passiveWorkspaceRequest('POST','/workspaces/:id/codex/rpc','1',{method:'thread/read'}),true);
  assert.equal(passiveWorkspaceRequest('POST','/workspaces/:id/codex/rpc','1',{method:'turn/start'}),false);
  assert.equal(passiveWorkspaceRequest('PUT','/workspaces/:id/file','1',{}),false);
});
test('concurrent passive reads and deliberate actions have independent activity context',async()=>{
  const app=Fastify(), inflight=new Map(), leases=registerWorkspaceRequestLeases(app,inflight,new Set());
  const entered=Promise.withResolvers(), finish=Promise.withResolvers(), enteredUser=Promise.withResolvers(),finishUser=Promise.withResolvers();
  app.get('/workspaces/:id/file',async()=>{
    const passive=workspaceReadIsPassive();
    (passive?entered:enteredUser).resolve();
    await (passive?finish:finishUser).promise;
    return {passive:workspaceReadIsPassive()};
  });
  let read,user;
  try{
    read=app.inject({url:'/workspaces/w/file',headers:{'x-smaartex-passive':'1'}});
    await entered.promise;assert.equal(leases.hasForeground('w'),false);
    user=app.inject('/workspaces/w/file');await enteredUser.promise;
    assert.equal(leases.hasForeground('w'),true);
    finish.resolve();assert.deepEqual((await read).json(),{passive:true});assert.equal(leases.hasForeground('w'),true);
    finishUser.resolve();assert.deepEqual((await user).json(),{passive:false});
    assert.equal(leases.hasForeground('w'),false);assert.equal(inflight.size,0);
  }finally{finish.resolve();finishUser.resolve();await app.close();}
});

test('an interrupted stop retries just the surviving role and verifies both are stopped',async()=>{
  const active=new Set(['shell','agent']), attempts=[];
  const running=async name=>active.has(name);
  const stop=async name=>{
    attempts.push(name);
    if(attempts.length===2)throw Error('temporary Docker error');
    active.delete(name);
  };
  await assert.rejects(stopWorkspaceRoles(['shell','agent'],running,stop),/temporary Docker error/);
  assert.deepEqual([...active],['agent']);
  await assert.rejects(stopWorkspaceRoles(['shell','agent'],running,async()=>{}),/still running/);
  await stopWorkspaceRoles(['shell','agent'],running,stop);
  assert.deepEqual(attempts,['shell','agent','agent']);assert.equal(active.size,0);
});

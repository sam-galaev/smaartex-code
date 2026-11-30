import assert from 'node:assert/strict';
import test from 'node:test';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';

function fixture() {
  const bridge=new CodexBridge({}, {}, async()=>{});
  const writes=[];
  bridge.stream={write(raw){writes.push(JSON.parse(raw));},destroy(){}};
  const reply=(request,result)=>bridge.receive({id:request.id,result});
  const event=(method,threadId='thread',id='turn')=>bridge.receive({
    method,params:{threadId,turn:{id,status:method==='turn/started'?'inProgress':'completed'}}
  });
  async function accepted(first){
    const start=bridge.call('turn/start',{threadId:'thread'});
    if(first)event(first);
    reply(writes[0],{turn:{id:'turn',status:'inProgress'}});
    await start;
  }
  return {bridge,writes,reply,event,accepted};
}

test('interrupt after acceptance waits for the matching native start event',async()=>{
  const {bridge,writes,reply,event,accepted}=fixture();
  let pending;
  try{
    await accepted();
    pending=bridge.call('turn/interrupt',{threadId:'thread',turnId:'turn'});
    pending.catch(()=>{});
    await Promise.resolve();assert.equal(writes.length,1);
    event('turn/started','another','other');await Promise.resolve();assert.equal(writes.length,1);
    event('turn/started');
    await Promise.resolve();assert.equal(writes.length,2);assert.equal(writes[1].method,'turn/interrupt');
    reply(writes[1],{});await pending;
  }finally{bridge.close();}
});

test('start notification before the RPC response needs no wait; unassociated IDs go to native validation',async()=>{
  const {bridge,writes,reply,accepted}=fixture();
  try{
    await accepted('turn/started');
    for(const turnId of ['turn','unknown']){
      const pending=bridge.call('turn/interrupt',{threadId:'thread',turnId});
      assert.equal(writes.at(-1).params.turnId,turnId);
      reply(writes.at(-1),{});await pending;
    }
  }finally{bridge.close();}
});

test('disconnect releases an interrupt waiting for start without sending another RPC',async()=>{
  const {bridge,writes,accepted}=fixture();
  await accepted();
  const pending=bridge.call('turn/interrupt',{threadId:'thread',turnId:'turn'});
  bridge.close();
  await assert.rejects(pending,/disconnected/);
  assert.equal(writes.length,1);
});

test('a missing native start expires at the RPC deadline and releases the workspace',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bridge,writes,accepted}=fixture();
  try{
    await accepted();
    const pending=bridge.call('turn/interrupt',{threadId:'thread',turnId:'turn'});
    t.mock.timers.tick(60000);
    await assert.rejects(pending,/notification timeout/);
    assert.equal(writes.length,1);
    assert.equal(bridge.awaitingStart.size,0);
  }finally{bridge.close();}
});

test('completion before an interrupt is dispatched preserves the native terminal response',async()=>{
  const {bridge,writes,event,accepted}=fixture();
  try{
    await accepted();
    const pending=bridge.call('turn/interrupt',{threadId:'thread',turnId:'turn'});
    event('turn/completed');
    await Promise.resolve();
    bridge.receive({id:writes.at(-1).id,error:{message:'no active turn'}});
    await assert.rejects(pending,/no active turn/);
    assert.equal(bridge.awaitingStart.size,0);
  }finally{bridge.close();}
});

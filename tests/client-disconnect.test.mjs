import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {clientDisconnectSignal} from '../apps/control-plane/src/client-disconnect.ts';
import {upstreamAbortSignal} from '../apps/control-plane/src/upstream-signal.ts';
import {SessionLock} from '../services/workspace-manager/src/session-lock.ts';

function fixture(){
  const reqRaw=new EventEmitter();reqRaw.aborted=false;reqRaw.socket={destroyed:false};
  const replyRaw=new EventEmitter();replyRaw.writableFinished=false;
  return {req:{raw:reqRaw},reply:{raw:replyRaw},reqRaw,replyRaw};
}

test('already disconnected client aborts before listener registration',()=>{
  const f=fixture();f.replyRaw.destroyed=true;
  const linked=clientDisconnectSignal(f.req,f.reply);
  assert.equal(linked.signal.aborted,true);
  assert.equal(f.reqRaw.listenerCount('aborted'),0);assert.equal(f.replyRaw.listenerCount('close'),0);
  linked.dispose();
});

test('client close aborts upstream while response is still open and listeners clean up',()=>{
  const f=fixture(),linked=clientDisconnectSignal(f.req,f.reply);
  assert.equal(linked.signal.aborted,false);
  f.replyRaw.destroyed=true;f.replyRaw.emit('close');
  assert.equal(linked.signal.aborted,true);
  linked.dispose();
  assert.equal(f.reqRaw.listenerCount('aborted'),0);assert.equal(f.replyRaw.listenerCount('close'),0);
});

test('normal response close after finish does not abort upstream',()=>{
  const f=fixture(),linked=clientDisconnectSignal(f.req,f.reply);
  f.replyRaw.writableFinished=true;f.replyRaw.emit('close');
  assert.equal(linked.signal.aborted,false);linked.dispose();
});

test('aborted incoming request cancels upstream',()=>{
  const f=fixture(),linked=clientDisconnectSignal(f.req,f.reply);
  f.reqRaw.aborted=true;f.reqRaw.socket.destroyed=true;f.reqRaw.emit('aborted');
  assert.equal(linked.signal.aborted,true);linked.dispose();
});

test('an aborted request body alone does not skip a response that can still be written',()=>{
  const f=fixture(),linked=clientDisconnectSignal(f.req,f.reply);
  f.reqRaw.aborted=true;f.reqRaw.emit('aborted');
  assert.equal(linked.signal.aborted,false);linked.dispose();
});

test('client disconnect aborts upstream and skips a queued manager read without releasing the holder',async()=>{
  const f=fixture(),linked=clientDisconnectSignal(f.req,f.reply),upstream=upstreamAbortSignal(linked.signal,1000);
  const lock=new SessionLock(),events=[];let releaseHolder;let readStarted=false;
  const holder=lock.run('workspace',async()=>{events.push('holder-started');await new Promise(resolve=>releaseHolder=resolve);events.push('holder-finished');});
  await Promise.resolve();assert.deepEqual(events,['holder-started']);
  const read=lock.runCancellable('workspace',()=>upstream.aborted,()=>events.push('read-acquired'),async()=>{readStarted=true;});
  f.replyRaw.destroyed=true;f.replyRaw.emit('close');
  assert.equal(upstream.aborted,true);
  releaseHolder();await holder;assert.equal(await read,undefined);
  assert.equal(readStarted,false);assert.deepEqual(events,['holder-started','holder-finished','read-acquired']);
  linked.dispose();
});

test('manager timeout remains active when there is no client disconnect',async()=>{
  const signal=upstreamAbortSignal(undefined,20);
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  assert.equal(signal.aborted,true);
});

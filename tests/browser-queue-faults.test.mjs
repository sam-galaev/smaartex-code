import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {BrowserJobQueue} from '../services/browser-gateway/job-queue.mjs';

const first='12345678-1234-4234-8234-123456789abc';
const second='22345678-1234-4234-8234-123456789abc';
const req=workspaceId=>({workspaceId,role:'shell',request:{url:'https://public.example/'}});
function fixture(persist){
  const ran=[];
  const queue=new BrowserJobQueue({persist,run:async({workspaceId})=>{ran.push(workspaceId);return {artifact:{},summary:{ok:true}};},saveArtifact:async()=>{},readArtifact:async()=>({})});
  return {queue,ran};
}
test('failed admission releases its reservation and the same workspace can retry',async()=>{
  let fail=true;
  const {queue,ran}=fixture(async()=>{if(fail)throw new Error('disk');});
  await assert.rejects(queue.enqueue(req(first)),/disk/);
  assert.equal(queue.queuedCount,0);
  assert.deepEqual(queue.list(first),[]);
  fail=false;
  await queue.enqueue(req(first));await nextTurn();
  assert.deepEqual(ran,[first]);await queue.close();
});
test('overlapping admissions preserve FIFO and never execute an uncommitted request',async()=>{
  const gate=Promise.withResolvers();
  const {queue,ran}=fixture(async job=>{if(job.workspaceId===first&&job.status==='queued')await gate.promise;});
  const a=queue.enqueue(req(first));
  await queue.enqueue(req(second));await nextTurn();
  try { assert.deepEqual(ran,[]); }
  finally {gate.resolve();await a;await nextTurn();await queue.close();}
  assert.deepEqual(ran,[first,second]);
});
test('shutdown waits for a pending write before persisting the terminal state',async()=>{
  const gate=Promise.withResolvers(),writes=[];
  const {queue,ran}=fixture(async job=>{if(job.status==='queued')await gate.promise;writes.push(job.status);});
  const admission=queue.enqueue(req(first));const rejection=assert.rejects(admission,e=>e.code==='BrowserServiceUnavailable');
  const close=queue.close();await nextTurn();gate.resolve();
  await close;await rejection;
  assert.deepEqual(writes,['queued','failed']);assert.deepEqual(ran,[]);
});
test('failed completion metadata does not advertise an available result',async()=>{
  const {queue}=fixture(async job=>{if(job.status==='completed')throw new Error('disk');});
  const job=await queue.enqueue(req(first));await nextTurn();
  const final=queue.get(first,job.id);
  assert.equal(final.status,'failed');assert.equal(final.artifactAvailable,false);assert.equal(final.summary,null);
  await queue.close();
});

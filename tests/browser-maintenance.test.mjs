import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {startMaintenance} from '../services/browser-gateway/maintenance.mjs';

test('slow maintenance uses one pass, drains during shutdown and stays stopped', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const gate=Promise.withResolvers();let calls=0;
  const stop=startMaintenance([async()=>{calls++;await gate.promise;},async()=>{throw new Error('fixture');}],30);
  t.mock.timers.tick(30);await flush();t.mock.timers.tick(300);await flush();
  assert.equal(calls,1);
  let stopped=false;const drain=stop().then(()=>{stopped=true;});
  await flush();assert.equal(stopped,false);gate.resolve();await drain;
  t.mock.timers.tick(300);await flush();assert.equal(calls,1);
});
test('one failed task does not prevent a subsequent maintenance pass',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let runs=0;
  const stop=startMaintenance([async()=>{runs++;throw Error('fixture');}],25);
  for(let n=0;n<3;n++){t.mock.timers.tick(25);await flush();}
  await stop();assert.equal(runs,3);
});

import {waitForWorker} from '../services/browser-gateway/worker-lifecycle.mjs';
test('cancellation during start kills the running worker; prior cancellation skips start',async()=>{
  const gate=Promise.withResolvers(),exit=Promise.withResolvers(),ac=new AbortController();
  let started=0,killed=0;
  const worker={start:async()=>{started++;await gate.promise;},wait:()=>exit.promise,kill:async()=>{killed++;exit.resolve({StatusCode:137});}};
  const run=waitForWorker(worker,ac.signal,10000);ac.abort();gate.resolve();
  await assert.rejects(run,{name:'AbortError'});assert.equal(killed,1);
  await assert.rejects(waitForWorker(worker,ac.signal,10000),{name:'AbortError'});assert.equal(started,1);
});

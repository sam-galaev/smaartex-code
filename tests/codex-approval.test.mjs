import test from 'node:test';
import assert from 'node:assert/strict';
import {bridgeForCodexOperation,mayRunBeforeProjectApproval} from '../services/workspace-manager/src/codex-approval.ts';

test('session inspection and interrupt remain available before project approval',()=>{
  for(const method of ['thread/read','turn/interrupt']) {
    assert.equal(mayRunBeforeProjectApproval(method),true,method);
  }
});

test('turn/interrupt dispatches on an existing bridge while project approval is pending',async()=>{
  const calls=[];let policyCheckCalled=false;
  const existing={ready:true,call:async(method,params)=>{calls.push({method,params});return {turn:{status:'interrupted'}};}};
  const params={threadId:'thread-1',turnId:'turn-1'};
  const bridge=await bridgeForCodexOperation('turn/interrupt',existing,true,async()=>{
    policyCheckCalled=true;throw new Error('Review project instructions before running Codex');
  });
  const response=await bridge.call('turn/interrupt',params);
  assert.equal(policyCheckCalled,false);
  assert.deepEqual(calls,[{method:'turn/interrupt',params}]);
  assert.equal(response.turn.status,'interrupted');
});

test('interrupt without an existing bridge uses regular policy checks',async()=>{
  let allowRead;await bridgeForCodexOperation('turn/interrupt',undefined,false,async value=>{allowRead=value;return 'bridge';});
  assert.equal(allowRead,true);
  await bridgeForCodexOperation('turn/start',undefined,false,async value=>{allowRead=value;return 'bridge';});
  assert.equal(allowRead,false);
});

test('operations that can change or continue project work still require approval',()=>{
  for(const method of ['thread/start','thread/resume','thread/archive','turn/start','runtime/respond']) {
    assert.equal(mayRunBeforeProjectApproval(method),false,method);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {isClientDisconnected} from '../services/workspace-manager/src/http-request-lifecycle.ts';

test('queued manager request can be skipped after a client disconnect',()=>{
  const req={raw:{aborted:false}},reply={raw:{destroyed:false,writableFinished:false}};
  assert.equal(isClientDisconnected(req,reply),false);
  reply.raw.destroyed=true;
  assert.equal(isClientDisconnected(req,reply),true);
});

test('a normally finished response is not treated as a disconnected client',()=>{
  const req={raw:{aborted:false}},reply={raw:{destroyed:true,writableFinished:true}};
  assert.equal(isClientDisconnected(req,reply),false);
});

test('an aborted request is skipped only after its response socket is gone',()=>{
  assert.equal(isClientDisconnected({raw:{aborted:true}},{raw:{destroyed:false,writableFinished:false,socket:{destroyed:false}}}),false);
  assert.equal(isClientDisconnected({raw:{aborted:true}},{raw:{destroyed:false,writableFinished:false,socket:{destroyed:true}}}),true);
});

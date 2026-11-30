import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {readRuntimeCommand} from '../services/workspace-manager/src/runtime-command.ts';

function readCommand(feed, timeout=1000) {
  const stream = new Duplex({read(){}, write(_chunk,_encoding,callback){callback();}});
  const docker = {modem:{demuxStream(source, stdout, stderr){
    queueMicrotask(()=>feed(source,stdout,stderr));
  }}};
  const exec = {start: async()=>stream, inspect:async()=>({ExitCode:0})};
  return readRuntimeCommand(docker,exec,undefined,timeout);
}

test('command stdout and stderr retain Unicode split over Docker frames', async()=>{
  const answer = await readCommand((source,stdout,stderr)=>{
    for(const byte of Buffer.from('🚀ёж'))stdout.write(Buffer.from([byte]));
    for(const byte of Buffer.from('—'))stderr.write(Buffer.from([byte]));
    source.emit('end');
  });
  assert.deepEqual(answer,{code:0,stdout:'🚀ёж',stderr:'—'});
});

test('a premature command socket close is reported as a disconnect', async()=>{
  await assert.rejects(readCommand(source=>source.destroy(),50),/disconnect|premature close/i);
});

test('command output limits surface an output error promptly', async()=>{
  await assert.rejects(readCommand((_source,_stdout,stderr)=>stderr.write(Buffer.alloc(65537)),50),/output limit/i);
});

test('a stalled command still expires using its configured timeout', async()=>{
  await assert.rejects(readCommand(()=>{},20),/timed out/i);
});

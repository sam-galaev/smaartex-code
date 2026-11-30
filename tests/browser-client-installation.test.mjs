import assert from 'node:assert/strict';
import {Duplex} from 'node:stream';
import {setImmediate as flush,setTimeout as wait} from 'node:timers/promises';
import test from 'node:test';
import Docker from 'dockerode';
import {readClientInstallation} from '../services/browser-gateway/client-installation.mjs';

function fixture(){
  let running=false,inspections=0;
  const wire=new Duplex({read(){},write(_chunk,_enc,cb){cb();}});
  const exec={start:async()=>wire,inspect:async()=>{inspections++;return {Running:running,ExitCode:running?null:0};}};
  const docker=new Docker({socketPath:'/synthetic/never-opened'});
  function complete(){
    const data=Buffer.from(JSON.stringify({ok:true,clientPath:'/home/dev/client'}));
    const header=Buffer.alloc(8);header[0]=1;header.writeUInt32BE(data.length,4);
    wire.push(Buffer.concat([header,data]));wire.push(null);
  }
  return {wire,exec,docker,complete,setRunning:value=>running=value,inspections:()=>inspections};
}
test('installation completes at Docker stream EOF without a one-second tail wait',async()=>{
  const f=fixture();let settled=false;
  const result=readClientInstallation(f.docker,f.exec,'fixture',2000).then(value=>{settled=true;return value;});
  await flush();f.complete();
  await flush();assert.equal(settled,true);assert.equal(await result,'/home/dev/client');
});
test('stalled installer stops inspecting after its deadline',async()=>{
  const f=fixture();f.setRunning(true);
  let settled=false;
  const outcome=readClientInstallation(f.docker,f.exec,'fixture',25).then(()=>{settled=true;return 'ok';},()=>{settled=true;return 'error';});
  try{
    await wait(140);
    assert.equal(settled,true);assert.equal(await outcome,'error');
    const count=f.inspections();await wait(80);assert.equal(f.inspections(),count);
  }finally{f.setRunning(false);f.wire.destroy();}
});

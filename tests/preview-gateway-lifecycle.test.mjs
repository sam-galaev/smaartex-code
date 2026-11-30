import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {Socket,createConnection} from 'node:net';
import {once,EventEmitter} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import proxy from 'http-proxy';

test('preview gateway cleans up upgrades when the client disconnects',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'preview-lifecycle-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  process.env.MANAGER_KEY_FILE=join(dir,'fixture-key');
  await writeFile(process.env.MANAGER_KEY_FILE,'synthetic-key',{mode:0o600});
  process.env.PREVIEW_PUBLIC_URL='http://preview.test';
  process.env.MANAGER_URL='http://manager.test';
  process.env.CONTROL_PLANE_URL='http://control.test';
  const wid='10000000-0000-4000-8000-000000000001',host=wid+'.preview.test';
  const upstreamSignal=[],upgrades=[];
  let queueTarget,tickets=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(new URL(url).hostname==='control.test'){
      if(JSON.parse(options.body).ticket)tickets++;
      return Response.json({valid:true,sessionId:'test-session',port:3000});
    }
    assert.equal(new URL(url).hostname,'manager.test');
    upstreamSignal.push(options.signal);
    await queueTarget?.();
    return Response.json({host:'10.203.1.2',port:3000});
  });
  const adapter=new EventEmitter();
  adapter.close=()=>{};
  adapter.ws=(req,socket)=>{upgrades.push(socket);};
  t.mock.method(proxy,'createProxyServer',()=>adapter);
  let server;
  const listen=http.Server.prototype.listen;
  const binding=t.mock.method(http.Server.prototype,'listen',function(){
    server=this;
    return listen.call(this,0,'127.0.0.1');
  });
  const previousShutdown=new Set(process.listeners('SIGTERM'));
  await import('../services/preview-gateway/src/index.ts');
  const shutdown=process.listeners('SIGTERM').find(handler=>!previousShutdown.has(handler));
  binding.mock.restore();
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  if(!server.listening)await once(server,'listening');
  const port=server.address().port;
  const grant=await new Promise((resolve,reject)=>{
    const req=http.get({host:'127.0.0.1',port,path:'/p/'+wid+'/?ticket=test',headers:{host}},res=>{
      res.resume();
      try{assert.equal(res.statusCode,303);resolve(res.headers['set-cookie'][0].split(';')[0]);}catch(e){reject(e);}
    });req.on('error',reject);
  });
  assert.equal(tickets,1);
  function upgrade(socket){
    const req={headers:{host,origin:'http://'+host,cookie:grant}};
    server.emit('upgrade',req,socket,Buffer.alloc(0));
  }
  const timers=new Set();
  const interval=t.mock.method(globalThis,'setInterval',(_callback,ms)=>{
    assert.equal(ms,30000);const timer={unref(){}};timers.add(timer);return timer;
  });
  t.mock.method(globalThis,'clearInterval',timer=>timers.delete(timer));
  const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));

  await t.test('disconnect while target lookup is pending allocates no upstream socket or interval',async()=>{
    const pending=Promise.withResolvers(),started=Promise.withResolvers();
    queueTarget=()=>{started.resolve();return pending.promise;};
    const socket=new Socket();upgrade(socket);await started.promise;
    const closed=once(socket,'close');socket.destroy();await closed;
    pending.resolve();await nextTurn();
    assert.deepEqual({upgrades:upgrades.length,intervals:timers.size},{upgrades:0,intervals:0});
    assert.equal(upstreamSignal.at(-1).aborted,true);
  });

  await t.test('25 disconnects during target lookup leave zero proxy calls and validation intervals',async()=>{
    upgrades.length=0;timers.clear();
    for(let i=0;i<25;i++){
      const pending=Promise.withResolvers(),started=Promise.withResolvers();
      queueTarget=()=>{started.resolve();return pending.promise;};
      const socket=new Socket();upgrade(socket);await started.promise;
      const closed=once(socket,'close');socket.destroy();await closed;
      pending.resolve();await nextTurn();
    }
    assert.deepEqual({upgrades:upgrades.length,intervals:timers.size},{upgrades:0,intervals:0});
  });
  await t.test('established connection keeps one timer and releases it on close',async()=>{
    queueTarget=undefined;timers.clear();upgrades.length=0;
    const socket=new Socket();upgrade(socket);await nextTurn();
    assert.deepEqual(upgrades,[socket]);assert.equal(timers.size,1);
    const closed=once(socket,'close');socket.destroy();await closed;
    assert.equal(timers.size,0);
  });
  await t.test('ordinary HTTP disconnect cancels the outstanding target request',async()=>{
    const started=Promise.withResolvers(),pending=Promise.withResolvers();
    queueTarget=()=>{started.resolve();return pending.promise;};
    const req=http.get({host:'127.0.0.1',port,path:'/asset.js',headers:{host,cookie:grant}});
    req.on('error',()=>{});
    await started.promise;
    const lookup=upstreamSignal.at(-1);
    const aborted=once(lookup,'abort',{signal:AbortSignal.timeout(1000)});
    req.destroy();
    try{await aborted;assert.equal(lookup.aborted,true);}finally{pending.resolve();}
  });
  await t.test('an actual upgrade closed before validation does not connect to a backend',async()=>{
    const started=Promise.withResolvers(),pending=Promise.withResolvers();
    queueTarget=()=>{started.resolve();return pending.promise;};
    const client=createConnection({host:'127.0.0.1',port});await once(client,'connect');
    client.write('GET / HTTP/1.1\r\nHost: '+host+'\r\nOrigin: http://'+host+'\r\nCookie: '+grant+'\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await started.promise;
    const lookup=upstreamSignal.at(-1);
    const aborted=once(lookup,'abort',{signal:AbortSignal.timeout(1000)});
    client.destroy();
    try{await aborted;}finally{pending.resolve();}
  });
  await t.test('shutdown closes established upgrades and clears validation intervals',async()=>{
    timers.clear();queueTarget=undefined;
    t.mock.method(process,'exit',()=>{});
    const socket=new Socket();upgrade(socket);await nextTurn();
    const closed=once(socket,'close');
    shutdown();
    assert.equal(socket.destroyed,true);
    await closed;assert.equal(timers.size,0);
  });
  interval.mock.restore();
});

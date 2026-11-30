import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import {WebSocket} from 'ws';
import Fastify from 'fastify';
import {registerWorkspaceRequestLeases} from '../services/workspace-manager/src/workspace-request-leases.ts';

test('workspace requests release their lease after the handler settles on disconnect', async () => {
  const app=Fastify(), leases=new Map(), updating=new Set();
  registerWorkspaceRequestLeases(app,leases,updating);
  const started=Promise.withResolvers(), allowFinish=Promise.withResolvers(), closed=Promise.withResolvers();
  const wid='10000000-0000-4000-8000-000000000001';
  app.get('/workspaces/:id/changes',async(_req,reply)=>{
    reply.raw.on('close',()=>closed.resolve());
    started.resolve(); await allowFinish.promise; return {files:[]};
  });
  const url=await app.listen({host:'127.0.0.1',port:0});
  const path='/workspaces/'+wid+'/changes';
  const req=request(url+path);
  req.on('error',()=>{});
  try {
    req.end();await started.promise;
    assert.equal(leases.get(wid),1);
    req.destroy();await closed.promise;
    assert.equal(leases.get(wid),1,'the handler is still performing work');
    allowFinish.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(leases.get(wid)??0,0,'completed handler releases lease even if response cannot finish');
    assert.equal(leases.size,0);
    updating.add(wid);
    assert.equal((await app.inject(path)).statusCode,503);
    assert.equal(leases.size,0);
    updating.clear();
    assert.equal((await app.inject(path)).statusCode,200);
    assert.equal(leases.size,0);
  }finally{allowFinish.resolve();req.destroy();await app.close();}
});

test('websocket upgrade hands off exactly one lease and allows status during maintenance', async () => {
  const {default:websocket}=await import('@fastify/websocket');
  const app=Fastify(), leases=new Map(), updating=new Set();
  await app.register(websocket);
  const {releaseWebsocket:release}=registerWorkspaceRequestLeases(app,leases,updating);
  const wid='10000000-0000-4000-8000-000000000001';
  let before,after;
  app.get('/ws/workspaces/:id/codex',{websocket:true},(socket,req)=>{
    before=leases.get(wid);
    release(req);release(req);
    after=leases.size;
    socket.on('message',()=>socket.send('ready'));
  });
  app.get('/workspaces/:id/status',async()=>({ok:true}));
  let socket;
  try{
    const url=await app.listen({host:'127.0.0.1',port:0});
    socket=new WebSocket(url.replace(/^http/,'ws')+'/ws/workspaces/'+wid+'/codex');
    await once(socket,'open');
    const response=new Promise(resolve=>socket.once('message',msg=>resolve(msg.toString())));
    socket.send('ping');
    assert.equal(await response,'ready');
    assert.equal(before,1);
    assert.equal(after,0);
    updating.add(wid);
    assert.equal((await app.inject('/workspaces/'+wid+'/status')).statusCode,200);
  }finally{socket?.terminate();await app.close();}
});


test('package socket admission covers asynchronous preparation and maintenance blocks new installs', async()=>{
  const app=Fastify(), active=new Map(), updating=new Set();
  const {run}=registerWorkspaceRequestLeases(app,active,updating);
  const job=Promise.withResolvers(), started=Promise.withResolvers();
  let requests=0;
  try{
    const install=run('fixture',async()=>{started.resolve();await job.promise;requests++;});
    await started.promise;
    assert.equal(active.get('fixture'),1);
    updating.add('fixture');
    await assert.rejects(run('fixture',async()=>{requests++;}),{statusCode:503});
    job.resolve();await install;
    assert.equal(requests,1);
    assert.equal(active.size,0);
    updating.clear();
    await assert.rejects(run('fixture',async()=>{throw Error('disk');}),/disk/);
    assert.equal(active.size,0);
  }finally{job.resolve();await app.close();}
});

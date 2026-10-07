import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import http from 'node:http';

test('broker HTTP trust boundaries and real PKCE authorization URL',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'smaartex-broker-http-'));
  const key=randomBytes(32).toString('hex');await fs.writeFile(path.join(dir,'admin-key'),key,{mode:0o600});await fs.writeFile(path.join(dir,'vault-key'),randomBytes(32),{mode:0o600});
  const proc=spawn(process.execPath,[new URL('../services/auth-broker/index.mjs',import.meta.url).pathname],{env:{...process.env,SECRET_DIR:path.join(dir,'vault'),BROKER_KEY_FILE:path.join(dir,'admin-key'),VAULT_KEY_FILE:path.join(dir,'vault-key'),BROKER_ADMIN_PORT:'18082',BROKER_INFERENCE_PORT:'18083',BROKER_CALLBACK_PORT:'11455'},stdio:['ignore','pipe','pipe']});
  try{
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Broker startup timeout')),10000);proc.stdout.once('data',()=>{clearTimeout(timer);resolve();});proc.once('exit',c=>{clearTimeout(timer);reject(new Error(`Broker exited ${c}`));});});
    const admin='http://127.0.0.1:18082',inference='http://127.0.0.1:18083',headers={Authorization:`Bearer ${key}`};
    for(let attempt=0;;attempt++){try{await fetch(admin+'/status');break;}catch(e){if(attempt>=100)throw e;await new Promise(r=>setTimeout(r,50));}}
    assert.equal((await fetch(admin+'/status')).status,401);
    const status=await (await fetch(admin+'/status',{headers})).json();assert.equal(status.status,'disconnected');assert.equal(JSON.stringify(status).includes('refresh_token'),false);
    for(const route of ['/status','/connect','/oauth/token','/v1/chat/completions'])assert.equal((await fetch(inference+route)).status,403);
    const absoluteStatus=await new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:18083,path:'http://example.test/'},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});assert.equal(absoluteStatus,403);
    assert.equal((await fetch(inference+'/v1/models')).status,503);
    const response=await fetch(admin+'/connect',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({mode:'siwc'})});assert.equal(response.status,200);
    const flow=await response.json();const url=new URL(flow.authorizationUrl);assert.equal(url.origin,'https://auth.openai.com');assert.equal(url.pathname,'/api/accounts/authorize');assert.equal(url.searchParams.get('client_id'),'dynamic_agent_client');assert.equal(url.searchParams.get('agent_name_hint'),'smaartex-code');assert.equal(url.searchParams.get('resource'),'https://api.openai.com/v1');assert.equal(url.searchParams.get('redirect_uri'),'http://127.0.0.1:1455/auth/callback');assert.equal(url.searchParams.get('code_challenge_method'),'S256');assert.ok(url.searchParams.get('scope').includes('chatgpt.tokens.use.direct'));assert.equal(url.searchParams.has('code_verifier'),false);assert.equal(url.searchParams.has('id_token_hint'),false);
    assert.equal((await fetch('http://127.0.0.1:11455/auth/callback?state=invalid&code=invalid')).status,400);
    assert.equal((await fetch(admin+'/cancel',{method:'POST',headers})).status,200);
  }finally{proc.kill('SIGTERM');await new Promise(r=>proc.once('exit',r));await fs.rm(dir,{recursive:true,force:true});}
});

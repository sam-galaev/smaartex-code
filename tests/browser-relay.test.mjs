import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createBrowserRelayServer} from '../services/browser-gateway/relay.mjs';

const workspaceId='12345678-1234-4234-8234-123456789abc';
const clientToken='a'.repeat(64);
const relayToken='b'.repeat(64);
const jobId='42345678-1234-4234-8234-123456789abc';

function relayConfig(overrides={}){
  return {workspaceId,role:'shell',clientIp:'127.0.0.1',gatewayIp:'127.0.0.1',controllerUrl:'http://browser-controller:8084',clientToken,relayToken,...overrides};
}

async function withServer(t,config,requestImpl){
  const server=createBrowserRelayServer({config,requestImpl});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const {port}=server.address();
  t.after(()=>new Promise(resolve=>server.close(()=>resolve())));
  return port;
}

function request(port,{method='GET',pathname='/healthz',headers={},body}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port,method,path:pathname,headers,agent:false},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });
    req.on('error',reject);if(body!==undefined)req.write(body);req.end();
  });
}

test('health endpoint is unauthenticated but reveals no relay configuration',async t=>{
  let calls=0;const port=await withServer(t,relayConfig(),async()=>{calls+=1;throw new Error('must not forward');});
  const response=await request(port);
  assert.equal(response.status,200);
  assert.deepEqual(JSON.parse(response.body),{ok:true});
  assert.doesNotMatch(response.body.toString(),new RegExp(`${workspaceId}|${clientToken}|${relayToken}|browser-controller`));
  assert.equal(calls,0);
});

test('valid client requests forward only approved routes with configured relay identity',async t=>{
  const calls=[];
  const port=await withServer(t,relayConfig(),async options=>{
    calls.push(options);
    return {status:201,headers:{'content-type':'text/html'},body:Buffer.from('{"id":"job","status":"queued"}')};
  });
  const body=JSON.stringify({url:'https://public.example/path'});
  const response=await request(port,{method:'POST',pathname:'/v1/jobs',headers:{authorization:`Bearer ${clientToken}`,'content-type':'application/json','x-browser-workspace':'attacker','x-browser-role':'agent'},body});
  assert.equal(response.status,201);
  assert.equal(response.headers['content-type'],'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(response.body),{id:'job',status:'queued'});
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'http://browser-controller:8084/v1/jobs');
  assert.equal(calls[0].method,'POST');
  assert.equal(calls[0].agent,false);
  assert.equal(calls[0].headers.authorization,`Bearer ${relayToken}`);
  assert.equal(calls[0].headers['x-browser-workspace'],workspaceId);
  assert.equal(calls[0].headers['x-browser-role'],'shell');
  assert.notEqual(calls[0].headers['x-browser-workspace'],'attacker');
  assert.notEqual(calls[0].headers['x-browser-role'],'agent');
  assert.equal(calls[0].body.toString(),body);
});

test('capabilities are forwarded with the authenticated role identity',async t=>{
  const calls=[];
  const port=await withServer(t,relayConfig({role:'agent'}),async options=>{
    calls.push(options);
    return {status:200,headers:{},body:Buffer.from(JSON.stringify({browser_service_available:true,role:'agent',workspace_id:workspaceId}))};
  });
  const response=await request(port,{method:'GET',pathname:'/v1/capabilities',headers:{authorization:`Bearer ${clientToken}`,'x-browser-role':'shell','x-browser-workspace':'other'}});
  assert.equal(response.status,200);
  assert.equal(JSON.parse(response.body).browser_service_available,true);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'http://browser-controller:8084/v1/capabilities');
  assert.equal(calls[0].headers.authorization,`Bearer ${relayToken}`);
  assert.equal(calls[0].headers['x-browser-workspace'],workspaceId);
  assert.equal(calls[0].headers['x-browser-role'],'agent');
});

test('bad bearer and spoofed forwarded source headers cannot authorize the actual socket',async t=>{
  let calls=0;
  const port=await withServer(t,relayConfig({clientIp:'10.203.4.5'}),async()=>{calls+=1;return {status:200,headers:{},body:Buffer.from('{}')};});
  const badToken=await request(port,{method:'GET',pathname:'/v1/jobs',headers:{authorization:`Bearer ${'c'.repeat(64)}`,'x-forwarded-for':'10.203.4.5'}});
  assert.equal(badToken.status,401);
  const wrongSocket=await request(port,{method:'GET',pathname:'/v1/jobs',headers:{authorization:`Bearer ${clientToken}`,'x-forwarded-for':'10.203.4.5','x-real-ip':'10.203.4.5'}});
  assert.equal(wrongSocket.status,401);
  assert.equal(calls,0);
  for(const response of [badToken,wrongSocket])assert.doesNotMatch(response.body.toString(),/aaaa|cccc|Bearer|secret/i);
});

test('unsupported paths, query strings, and body over limit never reach controller',async t=>{
  let calls=0;
  const port=await withServer(t,relayConfig(),async()=>{calls+=1;return {status:200,headers:{},body:Buffer.from('{}')};});
  const auth={authorization:`Bearer ${clientToken}`};
  for(const pathname of ['/http://evil.example/v1/jobs','/v1/jobs?url=http://evil','/v1/jobs/../healthz','/v1/jobs/not-a-uuid','/v1/config']){
    const response=await request(port,{method:'GET',pathname,headers:auth});
    assert.equal(response.status,404,pathname);
  }
  const oversizedBody=JSON.stringify({data:'x'.repeat(20*1024)});
  const oversized=await request(port,{method:'POST',pathname:'/v1/jobs',headers:{...auth,'content-type':'application/json'},body:oversizedBody});
  assert.equal(oversized.status,413);
  assert.equal(calls,0);
});

test('oversized controller output and unsafe upstream errors return bounded sanitized responses',async t=>{
  const tooLarge=await withServer(t,relayConfig(),async()=>({status:200,headers:{},body:Buffer.alloc(12*1024*1024+1)}));
  const response=await request(tooLarge,{method:'GET',pathname:`/v1/jobs/${jobId}`,headers:{authorization:`Bearer ${clientToken}`}});
  assert.equal(response.status,503);
  assert.deepEqual(JSON.parse(response.body),{error:'ControllerUnavailable'});
  assert.doesNotMatch(response.body.toString(),/token|secret|browser-controller/i);

  const unsafeError=await withServer(t,relayConfig(),async()=>({status:500,headers:{},body:Buffer.from(JSON.stringify({error:'Bearer leaked-secret'}))}));
  const failed=await request(unsafeError,{method:'GET',pathname:`/v1/jobs/${jobId}/artifact`,headers:{authorization:`Bearer ${clientToken}`}});
  assert.equal(failed.status,500);
  assert.deepEqual(JSON.parse(failed.body),{error:'BrowserServiceUnavailable'});
  assert.doesNotMatch(failed.body.toString(),/leaked-secret|Bearer/);
});

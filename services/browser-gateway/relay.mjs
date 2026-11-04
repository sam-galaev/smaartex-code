#!/usr/bin/env node
import {open} from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {authorizeRelayRequest,BrowserGatewayError} from './protocol.mjs';

const requestBytes=16*1024;
const responseBytes=12*1024*1024;
const timeoutMs=65_000;
const safeCode=value=>typeof value==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(value)?value:'BrowserServiceUnavailable';
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validConfig(config){
  if(!config||typeof config!=='object'||!uuidPattern.test(config.workspaceId)||!['shell','agent'].includes(config.role)
    ||typeof config.clientIp!=='string'||typeof config.gatewayIp!=='string'
    ||typeof config.clientToken!=='string'||!/^[a-f0-9]{64}$/.test(config.clientToken)
    ||typeof config.relayToken!=='string'||!/^[a-f0-9]{64}$/.test(config.relayToken))throw new TypeError('Invalid browser relay configuration');
  let endpoint;
  try{endpoint=new URL(config.controllerUrl);}catch{throw new TypeError('Invalid browser relay configuration');}
  if(endpoint.protocol!=='http:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/')throw new TypeError('Invalid browser relay configuration');
  return Object.freeze({...config,workspaceId:config.workspaceId.toLowerCase(),controllerUrl:endpoint.origin});
}

async function readBody(req){
  const declared=Number(req.headers['content-length']||0);
  if(!Number.isSafeInteger(declared)||declared<0||declared>requestBytes)throw new BrowserGatewayError('RequestTooLarge',413);
  const chunks=[];let size=0;
  for await(const value of req){const chunk=Buffer.isBuffer(value)?value:Buffer.from(value);size+=chunk.length;if(size>requestBytes)throw new BrowserGatewayError('RequestTooLarge',413);chunks.push(chunk);}
  let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new BrowserGatewayError('InvalidRequest',400);}
  if(!body||typeof body!=='object'||Array.isArray(body))throw new BrowserGatewayError('InvalidRequest',400);
  return body;
}

function collectResponse(response,maxBytes){
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0;
    response.on('data',chunk=>{size+=chunk.length;if(size>maxBytes){response.destroy();reject(new BrowserGatewayError('ControllerResponseTooLarge',502));return;}chunks.push(chunk);});
    response.on('end',()=>resolve({status:response.statusCode||502,headers:response.headers,body:Buffer.concat(chunks)}));
    response.on('error',()=>reject(new BrowserGatewayError('ControllerUnavailable',503)));
  });
}

function sendControllerRequest({url,method,headers,body,maxBytes=responseBytes,timeout=timeoutMs}){
  const target=new URL(url);
  return new Promise((resolve,reject)=>{
    let settled=false;
    let timer;
    const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);fn(value);};
    const req=http.request({
      protocol:target.protocol,hostname:target.hostname,port:target.port||80,path:`${target.pathname}${target.search}`,
      method,headers,agent:false,timeout,
    },response=>{void collectResponse(response,maxBytes).then(value=>finish(resolve,value),error=>finish(reject,error));});
    timer=setTimeout(()=>req.destroy(new Error('timeout')),timeout);timer.unref?.();
    req.on('error',()=>finish(reject,new BrowserGatewayError('ControllerUnavailable',503)));
    if(body)req.write(body);
    req.end();
  });
}

function routeFor(method,pathname){
  if(method==='GET'&&pathname==='/v1/capabilities')return pathname;
  if(method==='POST'&&pathname==='/v1/jobs')return pathname;
  if(method==='GET'&&pathname==='/v1/jobs')return pathname;
  const match=pathname.match(/^\/v1\/jobs\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(\/artifact)?$/i);
  if(match&&method==='GET')return pathname;
  return null;
}

function sendJson(res,status,value){
  const body=Buffer.from(JSON.stringify(value));
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','content-length':body.length,'cache-control':'no-store'});res.end(body);
}

async function handle(req,res,config,requestImpl){
  if(req.method==='GET'&&req.url==='/healthz'){sendJson(res,200,{ok:true});return;}
  let parsed;
  try{parsed=new URL(req.url||'','http://relay.local');}catch{sendJson(res,404,{error:'Not found'});return;}
  if(parsed.search||parsed.hash){sendJson(res,404,{error:'Not found'});return;}
  const route=routeFor(req.method,parsed.pathname);if(!route){sendJson(res,404,{error:'Not found'});return;}
  try{
    authorizeRelayRequest({
      authorization:req.headers.authorization,
      remoteAddress:req.socket.remoteAddress,
      localAddress:req.socket.localAddress,
      expectedClientIp:config.clientIp,
      expectedGatewayIp:config.gatewayIp,
      token:config.clientToken,
    });
    const body=req.method==='POST'?Buffer.from(JSON.stringify(await readBody(req))):undefined;
    const target=new URL(route,`${config.controllerUrl}/`);
    const response=await requestImpl({
      url:target.toString(),method:req.method,agent:false,timeout:timeoutMs,maxBytes:responseBytes,
      headers:{authorization:`Bearer ${config.relayToken}`,'x-browser-workspace':config.workspaceId,'x-browser-role':config.role,...(body?{'content-type':'application/json','content-length':String(body.length)}:{})},
      ...(body?{body}:{}),
    });
    if(!response||!Number.isInteger(response.status)||!Buffer.isBuffer(response.body)||response.body.length>responseBytes)throw new BrowserGatewayError('ControllerUnavailable',503);
    if(response.status<200||response.status>299){
      let code='BrowserServiceUnavailable';try{code=safeCode(JSON.parse(response.body.toString('utf8')).error);}catch{}
      const status=response.status>=400&&response.status<=599?response.status:502;
      sendJson(res,status,{error:code});return;
    }
    res.writeHead(response.status,{'content-type':'application/json; charset=utf-8','content-length':response.body.length,'cache-control':'no-store'});res.end(response.body);
  }catch(error){
    const status=Number.isInteger(error?.status)&&error.status>=400&&error.status<=599?error.status:503;
    const code=safeCode(error?.code);
    if(res.headersSent){res.destroy();return;}
    sendJson(res,status,{error:code});
  }
}

export function createBrowserRelayServer({config,requestImpl=sendControllerRequest}){
  const normalized=validConfig(config);
  if(typeof requestImpl!=='function')throw new TypeError('Invalid browser relay request adapter');
  const server=http.createServer((req,res)=>{void handle(req,res,normalized,requestImpl);});
  server.requestTimeout=10_000;server.headersTimeout=5_000;server.keepAliveTimeout=5_000;
  return server;
}

async function readConfig(file){
  const handle=await open(file,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC);
  try{
    const info=await handle.stat();
    if(!info.isFile()||info.uid!==0||(info.mode&0o222)!==0||info.size>8192)throw new TypeError('Invalid browser relay configuration file');
    return JSON.parse(await handle.readFile('utf8'));
  }finally{await handle.close();}
}

export async function startBrowserRelay({configPath=process.env.BROWSER_RELAY_CONFIG||'/run/browser-relay/config.json',port=8083}={}){
  if(!path.isAbsolute(configPath))throw new TypeError('Browser relay config path must be absolute');
  const config=await readConfig(configPath),server=createBrowserRelayServer({config});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'0.0.0.0',()=>{server.off('error',reject);resolve();});});
  return {server,close:()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  startBrowserRelay().catch(()=>{process.stderr.write('Browser relay failed to start\n');process.exitCode=1;});
}

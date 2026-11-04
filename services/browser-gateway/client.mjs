#!/usr/bin/env node
import {open} from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import http from 'node:http';

const configPath=new URL('./browser.json',import.meta.url);
const limit=16*1024;
const safeCode=value=>typeof value==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(value)?value:'BrowserServiceUnavailable';
async function load(){
  const file=await open(configPath,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC);
  try{const stat=await file.stat();if(!stat.isFile()||stat.uid!==1000||(stat.mode&0o077)!==0||stat.size>4096)throw new Error('BrowserServiceUnavailable');const value=JSON.parse(await file.readFile('utf8'));if(value.version!==1||!['shell','agent'].includes(value.role)||typeof value.workspace_id!=='string'||!/^[a-f0-9-]{36}$/.test(value.workspace_id)||typeof value.token!=='string'||!/^[a-f0-9]{64}$/.test(value.token))throw new Error('BrowserServiceUnavailable');const endpoint=new URL(value.endpoint);if(endpoint.protocol!=='http:'||endpoint.hostname!=='smaartex-browser'||endpoint.port!=='8083'||endpoint.username||endpoint.password)throw new Error('BrowserServiceUnavailable');return {...value,endpoint};}finally{await file.close();}
}
async function readStdin(){let text='';for await(const chunk of process.stdin){text+=chunk.toString('utf8');if(Buffer.byteLength(text)>limit)throw new Error('InvalidRequest');}try{return JSON.parse(text);}catch{throw new Error('InvalidRequest');}}
function request(config,method,path,body){return new Promise((resolve,reject)=>{const data=body===undefined?undefined:Buffer.from(JSON.stringify(body));const req=http.request({hostname:config.endpoint.hostname,port:config.endpoint.port,path,method,agent:false,timeout:65_000,headers:{authorization:`Bearer ${config.token}`,...(data?{'content-type':'application/json','content-length':data.length}:{})}},res=>{const chunks=[];let size=0;res.on('data',chunk=>{size+=chunk.length;if(size>12*1024*1024){res.destroy();reject(new Error('BrowserResponseTooLarge'));return;}chunks.push(chunk);});res.on('end',()=>{let value;try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{reject(new Error('BrowserServiceUnavailable'));return;}if(res.statusCode<200||res.statusCode>=300){reject(new Error(safeCode(value.error)));return;}resolve(value);});});req.on('error',()=>reject(new Error('BrowserServiceUnavailable')));if(data)req.write(data);req.end();});}
function usage(){process.stdout.write('Usage: node /home/dev/.smaartex-tools/browser/<workspace-id>/<role>/browser-client.mjs submit|status|artifact|list [job-id]\nSubmit a JSON request on stdin: {"url":"https://...","wait_ms":3000,"scroll_steps":0,"click_links":[]}\n');}
try{
  const config=await load();const [action,id]=process.argv.slice(2);
  if(action==='--help'||action==='help'){usage();process.exit(0);}
  let result;
  if(action==='capabilities')result=await request(config,'GET','/v1/capabilities');
  else if(action==='submit')result=await request(config,'POST','/v1/jobs',await readStdin());
  else if(action==='list')result=await request(config,'GET','/v1/jobs');
  else if((action==='status'||action==='artifact')&&typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id))result=await request(config,'GET',`/v1/jobs/${id}${action==='artifact'?'/artifact':''}`);
  else{usage();process.exitCode=2;}
  if(result!==undefined)process.stdout.write(`${JSON.stringify(result)}\n`);
}catch(error){process.stderr.write(`${safeCode(error?.message)}\n`);process.exitCode=1;}

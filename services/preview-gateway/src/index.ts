import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash,createCipheriv,createDecipheriv,randomBytes } from 'node:crypto';
import httpProxy from 'http-proxy';

const key=(await readFile(process.env.MANAGER_KEY_FILE||'/run/secrets/manager_key','utf8')).trim();
const cookieKey=createHash('sha256').update('smaartex-preview-v1:'+key).digest();
const manager=process.env.MANAGER_URL||'http://workspace-manager:3002';
const control=process.env.CONTROL_PLANE_URL||'http://control-plane:3001';
const publicUrl=new URL(process.env.PREVIEW_PUBLIC_URL||'http://smaartex.localhost:8081');
const appUrl=new URL(process.env.APP_PUBLIC_URL||'http://app.smaartex.localhost:8080');
const cookieName='smaartex_preview';
type Grant={workspaceId:string,sessionId:string,port:number,target:'shell'|'agent',expires:number};
function seal(grant:Grant){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',cookieKey,iv);const data=Buffer.concat([cipher.update(JSON.stringify(grant)),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');}
function unseal(req:IncomingMessage):Grant|null{try{const raw=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1);if(!raw||raw.length>4096)return null;const data=Buffer.from(raw,'base64url'),decipher=createDecipheriv('aes-256-gcm',cookieKey,data.subarray(0,12));decipher.setAuthTag(data.subarray(12,28));const grant=JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString());return grant.expires>Date.now()?grant:null;}catch{return null;}}
function hostWorkspace(req:IncomingMessage):string|null{const host=(req.headers.host||'').toLowerCase(),suffix='.'+publicUrl.host.toLowerCase();if(!host.endsWith(suffix))return null;const id=host.slice(0,-suffix.length);return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)?id:null;}
function requestOrigin(req:IncomingMessage){return publicUrl.protocol+'//'+req.headers.host;}
async function internal(base:string,route:string,body:any){const response=await fetch(base+route,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error('Preview access denied');return await response.json() as any;}
async function target(grant:Grant){const valid=await internal(control,'/internal/preview/validate',{workspaceId:grant.workspaceId,sessionId:grant.sessionId});if(!valid.valid)throw new Error('Preview access expired');const endpoint=await internal(manager,`/workspaces/${grant.workspaceId}/preview-target`,{port:grant.port,target:grant.target});if(!/^10\.203\.\d{1,3}\.\d{1,3}$/.test(endpoint.host)||endpoint.port!==3000)throw new Error('Invalid preview destination');return `http://${endpoint.host}:3000`;}
function sanitize(req:IncomingMessage){(req as any).previewOrigin=requestOrigin(req);delete req.headers.cookie;delete req.headers.authorization;delete req.headers['proxy-authorization'];delete req.headers['x-forwarded-for'];delete req.headers['x-real-ip'];req.headers.host='localhost:3000';}
const proxy=httpProxy.createProxyServer({ws:true,changeOrigin:false,xfwd:false,proxyTimeout:60000,timeout:60000,followRedirects:false});
proxy.on('error',(_error,_req,res:any)=>{if(res?.writeHead&&!res.headersSent){res.writeHead(502,{'content-type':'text/plain;charset=utf-8','cache-control':'no-store'});res.end('Preview server is not listening on port 3000. Start it with host 0.0.0.0.');}else res?.destroy();});
proxy.on('proxyRes',(response,req)=>{
  delete response.headers['set-cookie'];
  for(const header of Object.keys(response.headers))if(header.startsWith('access-control-'))delete response.headers[header];
  delete response.headers['x-frame-options'];
  response.headers['content-security-policy']=`frame-ancestors ${appUrl.origin}`;
  response.headers['referrer-policy']='no-referrer';
  response.headers['x-content-type-options']='nosniff';
  response.headers['cache-control']='no-store';
  response.headers['cross-origin-resource-policy']='same-origin';
  response.headers['cross-origin-opener-policy']='same-origin';
  const location=response.headers.location;
  if(location?.startsWith('http://localhost:3000'))response.headers.location=location.replace('http://localhost:3000',(req as any).previewOrigin);
});
const server=createServer((req,res)=>{void(async()=>{
  const url=new URL(req.url||'/',publicUrl);
  if(url.pathname==='/healthz'){res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');return;}
  const hostId=hostWorkspace(req);if(!hostId){res.writeHead(421);res.end('Invalid preview host');return;}
  const bootstrap=url.pathname.match(/^\/p\/([0-9a-f-]{36})\/?$/i);
  if(bootstrap&&url.searchParams.has('ticket')){
    if(req.method!=='GET')throw new Error('Invalid method');
    const workspaceId=bootstrap[1],ticket=url.searchParams.get('ticket');if(workspaceId!==hostId)throw new Error('Workspace origin mismatch');
    if(!ticket||ticket.length>512)throw new Error('Invalid ticket');
    const validation=await internal(control,'/internal/preview/validate',{ticket,workspaceId});
    if(!validation.valid||typeof validation.sessionId!=='string')throw new Error('Expired preview ticket');
    const grant:Grant={workspaceId,sessionId:validation.sessionId,port:validation.port||3000,target:validation.target==='agent'?'agent':'shell',expires:Date.now()+8*60*60*1000};
    await target(grant);
    res.writeHead(303,{location:'/', 'set-cookie':`${cookieName}=${seal(grant)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${publicUrl.protocol==='https:'?'; Secure':''}`,'cache-control':'no-store','referrer-policy':'no-referrer'});res.end();return;
  }
  const grant=unseal(req);if(!grant||grant.workspaceId!==hostId)throw new Error('Open this preview from the authenticated workspace.');
  if(req.headers.origin&&req.headers.origin!==requestOrigin(req))throw new Error('Cross-workspace preview request denied');
  const upstream=await target(grant);sanitize(req);proxy.web(req,res,{target:upstream});
})().catch(()=>{if(!res.headersSent){res.writeHead(403,{'content-type':'text/plain;charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer'});res.end('Private preview: open it from your workspace while signed in.');}});});
server.on('upgrade',(req,socket,head)=>{void(async()=>{const hostId=hostWorkspace(req);if(!hostId||req.headers.origin!==requestOrigin(req))throw new Error('Wrong preview origin');const grant=unseal(req);if(!grant||grant.workspaceId!==hostId)throw new Error('Unauthenticated');const upstream=await target(grant);sanitize(req);proxy.ws(req,socket,head,{target:upstream});const timer=setInterval(()=>{void internal(control,'/internal/preview/validate',{workspaceId:grant.workspaceId,sessionId:grant.sessionId}).then(result=>{if(!result.valid)socket.destroy();}).catch(()=>socket.destroy());},30000);socket.on('close',()=>clearInterval(timer));})().catch(()=>{socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');socket.destroy();});});
server.listen(Number(process.env.PORT||3003),'0.0.0.0');
process.on('SIGTERM',()=>{proxy.close();server.close(()=>process.exit(0));});

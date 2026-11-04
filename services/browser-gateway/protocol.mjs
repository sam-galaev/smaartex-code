import {createHmac, timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';

export const BROWSER_JOB_LIMITS=Object.freeze({
  waitMs:30_000,scrollSteps:10,clickLinks:3,clickTextBytes:80,
  responses:40,bodyBytes:2*1024*1024,totalBodyBytes:8*1024*1024,
  artifactBytes:10*1024*1024,artifactTtlMs:24*60*60*1000,
  artifactWorkspaceBytes:100*1024*1024,artifactGlobalBytes:1024*1024*1024,
  workerTimeoutMs:60_000,globalConcurrency:1,globalQueue:8,queuedPerWorkspace:1,
});

export class BrowserGatewayError extends Error{
  constructor(code,status=400){super(code);this.name='BrowserGatewayError';this.code=code;this.status=status;}
}

function safeHostname(host){
  const normalized=String(host||'').toLowerCase().replace(/\.$/,'');
  if(!normalized||normalized==='localhost'||normalized.endsWith('.localhost')||normalized.endsWith('.local')||normalized.endsWith('.internal')||!normalized.includes('.')||isIP(normalized))return false;
  return normalized.split('.').every(label=>label.length>0&&label.length<=63&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

export function validateBrowserRequest(value){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new BrowserGatewayError('InvalidRequest');
  const allowed=new Set(['url','wait_ms','scroll_steps','click_links']);
  if(Object.keys(value).some(key=>!allowed.has(key)))throw new BrowserGatewayError('InvalidRequest');
  if(typeof value.url!=='string'||Buffer.byteLength(value.url)>4096)throw new BrowserGatewayError('InvalidUrl');
  let url;try{url=new URL(value.url);}catch{throw new BrowserGatewayError('InvalidUrl');}
  if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443'||url.hash||!safeHostname(url.hostname))throw new BrowserGatewayError('InvalidUrl');
  // Query strings can carry auth/session material and are not needed for page
  // navigation through this read-only helper.
  for(const key of url.searchParams.keys())if(/token|secret|auth|session|cookie|password|signature|signed/i.test(key))throw new BrowserGatewayError('InvalidUrl');
  const waitMs=value.wait_ms??3000,scrollSteps=value.scroll_steps??0,clickLinks=value.click_links??[];
  if(!Number.isSafeInteger(waitMs)||waitMs<0||waitMs>BROWSER_JOB_LIMITS.waitMs||!Number.isSafeInteger(scrollSteps)||scrollSteps<0||scrollSteps>BROWSER_JOB_LIMITS.scrollSteps||!Array.isArray(clickLinks)||clickLinks.length>BROWSER_JOB_LIMITS.clickLinks)throw new BrowserGatewayError('InvalidActionLimit');
  const normalizedLinks=[];
  for(const raw of clickLinks){
    if(typeof raw!=='string'||!raw.trim()||Buffer.byteLength(raw)>BROWSER_JOB_LIMITS.clickTextBytes||/[\r\n\0]/.test(raw))throw new BrowserGatewayError('InvalidAction');
    if(/(?:^|[^\p{L}\p{N}])(login|log\s+in|sign\s+in|subscribe|purchase|buy|publish|delete|submit|comment|отправить|опубликовать|удалить|купить|войти)(?:$|[^\p{L}\p{N}])/iu.test(raw))throw new BrowserGatewayError('UnsafeClick');
    normalizedLinks.push(raw.trim());
  }
  url.hash='';
  return Object.freeze({url:url.toString(),hostname:url.hostname.toLowerCase(),waitMs,scrollSteps,clickLinks:normalizedLinks});
}

export function normalizeAddress(value){
  let address=String(value||'').trim().toLowerCase();
  if(address.startsWith('[')&&address.includes(']'))address=address.slice(1,address.indexOf(']'));
  if(address.startsWith('::ffff:'))address=address.slice(7);
  return address.toLowerCase();
}

function constantTimeTextEqual(actual,expected){
  if(typeof actual!=='string'||typeof expected!=='string'||!actual||!expected)return false;
  const a=Buffer.from(actual),b=Buffer.from(expected);
  return a.length===b.length&&timingSafeEqual(a,b);
}

export function authorizeRelayRequest({authorization,remoteAddress,localAddress,expectedClientIp,expectedGatewayIp,token}){
  const supplied=typeof authorization==='string'&&authorization.startsWith('Bearer ')?authorization.slice(7):'';
  if(!constantTimeTextEqual(supplied,token))throw new BrowserGatewayError('Unauthorized',401);
  if(normalizeAddress(remoteAddress)!==normalizeAddress(expectedClientIp)||normalizeAddress(localAddress)!==normalizeAddress(expectedGatewayIp))throw new BrowserGatewayError('Unauthorized',401);
  return true;
}

export function deriveWorkspaceRoleToken(masterKey,workspaceId,role,purpose='client'){
  if(typeof masterKey!=='string'||masterKey.length<32||!/^[0-9a-f-]{36}$/i.test(workspaceId)||!['shell','agent'].includes(role)||!['client','relay'].includes(purpose))throw new BrowserGatewayError('InvalidIdentity');
  return createHmac('sha256',masterKey).update(`${purpose}\0${workspaceId.toLowerCase()}\0${role}`).digest('hex');
}

function ipv4Number(address){
  if(isIP(address)!==4)return null;
  return address.split('.').reduce((value,part)=>((value<<8)|Number(part))>>>0,0)>>>0;
}

function addressInSubnet(address,cidr){
  const [network,prefixText]=String(cidr).split('/');const ip=ipv4Number(address),base=ipv4Number(network),prefix=Number(prefixText);
  if(ip===null||base===null||prefix!==28)return false;
  const mask=(0xffffffff<<(32-prefix))>>>0;
  return (ip&mask)===(base&mask);
}

export function validateWorkspaceEndpoint({workspaceId,role,container,network,workspaceRoot='/srv/smaartex-code/workspaces'}){
  if(!/^[0-9a-f-]{36}$/i.test(workspaceId)||!['shell','agent'].includes(role)||!container||!network)throw new BrowserGatewayError('WorkspaceUnavailable',404);
  const labels=container.Config?.Labels||{};
  if(labels['smaartex.managed']!=='true'||labels['smaartex.workspace']!==workspaceId||labels['smaartex.role']!==role||container.State?.Running!==true)throw new BrowserGatewayError('WorkspaceUnavailable',404);
  const networkName=`smaartex-ws-${workspaceId}-${role}`;
  if(network.Name!==networkName||network.Internal!==true||network.EnableIPv6===true)throw new BrowserGatewayError('WorkspaceNetworkInvalid',409);
  const endpoint=container.NetworkSettings?.Networks?.[networkName];
  if(!endpoint||!isIP(endpoint.IPAddress))throw new BrowserGatewayError('WorkspaceNetworkInvalid',409);
  const expectedHome=`${workspaceRoot.replace(/\/$/,'')}/${workspaceId}/${role}-home`;
  const mount=(container.Mounts||[]).find(item=>item.Destination==='/home/dev');
  if(!mount||mount.Type!=='bind'||mount.Source!==expectedHome||mount.RW!==true)throw new BrowserGatewayError('WorkspaceHomeInvalid',409);
  const subnet=network.IPAM?.Config?.[0]?.Subnet;
  if(typeof subnet!=='string'||!addressInSubnet(endpoint.IPAddress,subnet))throw new BrowserGatewayError('WorkspaceNetworkInvalid',409);
  return Object.freeze({workspaceId,role,containerId:container.Id,clientIp:normalizeAddress(endpoint.IPAddress),networkName,networkSubnet:subnet,homeSource:mount.Source});
}

export function safeJobPublicUrl(value){
  try{const url=new URL(value);url.search='';url.hash='';return `${url.hostname.toLowerCase()}${url.pathname.slice(0,256)}`;}catch{return null;}
}

const redactedKey=/token|secret|password|authorization|cookie|email|phone|session|license|drm|signed|credential/i;
export function redactPublicJson(value,depth=0,state={nodes:0}){
  state.nodes+=1;if(state.nodes>20_000||depth>12)return '[TRUNCATED]';
  if(Array.isArray(value))return value.slice(0,1000).map(item=>redactPublicJson(item,depth+1,state));
  if(value&&typeof value==='object'){
    const result={};for(const [key,child]of Object.entries(value).slice(0,1000))result[key]=redactedKey.test(key)?'[REDACTED]':redactPublicJson(child,depth+1,state);return result;
  }
  if(typeof value==='string'&&/^https?:\/\//i.test(value)){
    try{const url=new URL(value);url.search='';url.hash='';return `${url.protocol}//${url.host}${url.pathname}`;}catch{return '[REDACTED_URL]';}
  }
  return value;
}

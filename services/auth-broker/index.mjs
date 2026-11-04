import {AgentNamespaceSseAdapter,ResponsePolicyError,responsePolicyFailureSse} from './agent-compat.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes, randomUUID, createHash, createPublicKey, verify, timingSafeEqual} from 'node:crypto';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Vault} from './vault.mjs';
import {validateResponseRequest, WirePolicyError} from './policy.mjs';
import {classifyInferenceLimit,InferenceLimitState,QuotaSseObserver} from './quota.mjs';

const DIR = process.env.SECRET_DIR || '/data';
const ADMIN_PORT = Number(process.env.BROKER_ADMIN_PORT || 8082);
const INFERENCE_PORT = Number(process.env.BROKER_INFERENCE_PORT || 8083);
const CALLBACK_PORT = Number(process.env.BROKER_CALLBACK_PORT || 1455);
const CALLBACK = 'http://127.0.0.1:1455/auth/callback';
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const TOKEN_ENDPOINT = `${ISSUER}/api/accounts/oauth/token`;
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const APP_NAME = 'smaartex-code';
const adminKey = (await fs.readFile(process.env.BROKER_KEY_FILE || '/run/secrets/broker_key','utf8')).trim();
if(adminKey.length < 32) throw new Error('Broker admin key too short');
const vault = new Vault(DIR, process.env.VAULT_KEY_FILE || '/run/secrets/vault_key');
await vault.init();
let record = await vault.load(), pending = null, device = null, refreshPromise = null, authGeneration = 0;
let registration = null, refreshFailures = 0, nextRefreshAttempt = 0;
const inferenceLimits=new InferenceLimitState();
try {registration=JSON.parse(await fs.readFile(path.join(DIR,'registration.json'),'utf8'));} catch(err) {if(err.code!=='ENOENT')throw err;}
let state = record ? 'connected' : 'disconnected', lastError = null, lastAudit = null, privacyAuditHistory=[];
let deviceCompatibility = 'Native Codex Device Code grants are not assumed compatible with SIWC direct inference. Official PKCE is available.';
let hostId;
try {hostId=(await fs.readFile(path.join(DIR,'host-id'),'utf8')).trim();}
catch(e) {if(e.code!=='ENOENT')throw e;hostId=`urn:uuid:${randomUUID()}`;await vault.atomic('host-id',hostId);}

function json(res, code, value) {res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));}
async function body(req, limit=32*1024*1024) {let size=0, chunks=[];for await(const c of req){size+=c.length;if(size>limit)throw new Error('Request too large');chunks.push(c);}return chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};}
function recordPrivacyAudit(entry){lastAudit=entry;privacyAuditHistory.push(entry);if(privacyAuditHistory.length>16)privacyAuditHistory.shift();}
function safeStatus() {const limit=record&&state!=='reconnect_required'?inferenceLimits.snapshot():null;return {catalogIdentity:record?createHash('sha256').update(record.subject+':'+record.client_id).digest('hex'):null,status:limit?.status||state,credentialStatus:state,connected:!!record&&state!=='reconnect_required',mode:record?'siwc':null,email:record?.email??registration?.email??null,plan:record?.plan??null,lastRefresh:record?.last_refresh??null,lastRefreshProof:record?.refresh_proof??null,expiresAt:record?.expires_at??null,earliestRefreshAt:record?.earliest_refresh_at?new Date(record.earliest_refresh_at).toISOString():null,nextRefresh:record?.expires_at?new Date(Math.max(Date.parse(record.expires_at)-120000,record.earliest_refresh_at||0,nextRefreshAttempt)).toISOString():null,retryAt:limit?.retryAt||null,error:limit?.error||lastError,deviceCompatibility,pendingMode:pending?'siwc':device?'device':null,privacyAudit:lastAudit,privacyAuditHistory};}
function authorize(req) {const a=Buffer.from(req.headers.authorization||''), b=Buffer.from(`Bearer ${adminKey}`);return a.length===b.length&&timingSafeEqual(a,b);}
function safeError(code,message) {const e=new Error(message);e.safeCode=code;return e;}
async function fetchJson(url, options={}) {const response=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(30000)});let data;try{data=await response.json();}catch{data={};}if(!response.ok)throw safeError(data.error === 'invalid_grant'?'invalid_grant':`upstream_${response.status}`,'OpenAI authorization request failed');return data;}
let jwksCache;
async function verifyJwt(token, audience, nonce) {
  const parts=String(token).split('.');if(parts.length!==3)throw safeError('invalid_token','Invalid OAuth token');
  let header,claims;try{header=JSON.parse(Buffer.from(parts[0],'base64url'));claims=JSON.parse(Buffer.from(parts[1],'base64url'));}catch{throw safeError('invalid_token','Invalid OAuth token');}
  if(header.alg!=='RS256')throw safeError('invalid_token','Unsupported OAuth signature algorithm');
  if(!jwksCache||jwksCache.expires<Date.now()){const discovery=await fetchJson(`${ISSUER}/.well-known/openid-configuration`);const u=new URL(discovery.jwks_uri);if(u.origin!==ISSUER)throw safeError('invalid_discovery','Unexpected JWKS origin');jwksCache={keys:(await fetchJson(u)).keys,expires:Date.now()+3600000,revocation:discovery.revocation_endpoint};}
  const key=jwksCache.keys.find(k=>k.kid===header.kid&&k.kty==='RSA');
  if(!key||!verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),createPublicKey({key,format:'jwk'}),Buffer.from(parts[2],'base64url')))throw safeError('invalid_token','OAuth signature validation failed');
  if(claims.iss!==ISSUER||!(Array.isArray(claims.aud)?claims.aud.includes(audience):claims.aud===audience)||!Number.isFinite(claims.exp)||claims.exp*1000<Date.now()-30000||claims.nbf*1000>Date.now()+30000||!claims.sub||(nonce!==undefined&&claims.nonce!==nonce))throw safeError('invalid_token','OAuth claim validation failed');
  return claims;
}
function earliest(value){if(typeof value==='number')return value<1e12?value*1000:value;const d=Date.parse(value);return Number.isFinite(d)?d:0;}
async function validateTokens(tokens, clientId, nonce, previous) {
  if(!clientId||clientId==='dynamic_agent_client')throw safeError('invalid_client','An issued client ID is required');
  const access=await verifyJwt(tokens.access_token,RESOURCE);
  const scopes=String(tokens.scope??access.scope??'').split(/\s+/);
  const accessScopes=String(access.scope??'').split(/\s+/);
  if(!['chatgpt.tokens.use.direct','resource.invoke'].every(scope=>scopes.includes(scope)&&accessScopes.includes(scope)))throw safeError('incompatible_scope','This grant does not authorize ChatGPT-plan Responses API');
  const identity=tokens.id_token?await verifyJwt(tokens.id_token,clientId,nonce):previous&&nonce===undefined?{sub:previous.subject,email:previous.email}:await verifyJwt(null,clientId,nonce);
  // Identity comes from the validated OIDC ID token. Access-token subject
  // representation is resource-specific; the documented issued client binds it.
  if(access.client_id!==clientId||(previous&&previous.subject!==identity.sub))throw safeError('identity_changed','OAuth account identity mismatch');
  if(!tokens.refresh_token)throw safeError('missing_refresh','Renewable authorization was not granted');
  const now=Date.now(),expires=Math.min(now+Number(tokens.expires_in||3600)*1000,access.exp*1000);
  return {...previous,issuer:ISSUER,subject:identity.sub,email:identity.email||null,client_id:clientId,ext_agent_host_id:hostId,id_token:tokens.id_token||previous?.id_token,access_token:tokens.access_token,refresh_token:tokens.refresh_token,scopes,token_type:'Bearer',saved_at:new Date(now).toISOString(),expires_at:new Date(expires).toISOString(),earliest_refresh_at:earliest(tokens.earliest_refresh_at)};
}
async function saveRegistration(next) {
  registration={client_id:next.client_id,subject:next.subject,email:next.email};
  await vault.atomic('registration.json',JSON.stringify(registration));
}
async function refresh(force=false) {
  if(refreshPromise)return refreshPromise;
  refreshPromise=vault.withLock(async()=>{
    record=await vault.load();if(!record)throw safeError('disconnected','Connect ChatGPT in administration');
    const due=Date.parse(record.expires_at)-120000;
    if(!force&&Date.now()<due)return record;
    if(!force&&nextRefreshAttempt>Date.now()) {
      if(Date.parse(record.expires_at)>Date.now()+15000)return record;
      throw safeError('refresh_backoff','Credential refresh is retrying');
    }
    if(record.earliest_refresh_at>Date.now()&&Date.parse(record.expires_at)>Date.now())return record;
    state='refreshing';
    try {const t=await fetchJson(TOKEN_ENDPOINT,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:record.client_id,refresh_token:record.refresh_token,resource:RESOURCE})});const next=await validateTokens(t,record.client_id,undefined,record);next.last_refresh=new Date().toISOString();next.refresh_proof={at:next.last_refresh,accessTokenRotated:next.access_token!==record.access_token,refreshTokenRotated:next.refresh_token!==record.refresh_token};await vault.save(next);record=next;state='connected';lastError=null;refreshFailures=0;nextRefreshAttempt=0;return record;}
    catch(err){state=err.safeCode==='invalid_grant'?'reconnect_required':'connected';lastError=err.safeCode||'refresh_network_error';nextRefreshAttempt=Date.now()+Math.min(300000,1000*2**Math.min(++refreshFailures,9));throw err;}
  }).finally(()=>{refreshPromise=null;});
  return refreshPromise;
}
async function cancel() {authGeneration++;pending=null;if(device){const d=device;device=null;await d.rpc('account/login/cancel',{loginId:d.loginId}).catch(()=>{});d.process.kill('SIGTERM');}await fs.rm(path.join(DIR,'device-code.json'),{force:true});}
async function startDevice() {
  await cancel();const home=path.join(DIR,'bootstrap-codex-home');await fs.mkdir(home,{recursive:true,mode:0o700});
  // The bootstrap profile is purpose-built and never copied into a workspace.
  await fs.writeFile(path.join(home,'config.toml'),'web_search = "disabled"\nproject_doc_max_bytes = 0\n[features]\napps=false\nplugins=false\nremote_plugin=false\nhooks=false\nmemories=false\nbrowser_use=false\ncomputer_use=false\nmulti_agent=false\ngoals=false\nskip_host_skill_discovery=true\n[memories]\nuse_memories=false\ngenerate_memories=false\n',{mode:0o600});
  const child=spawn(process.env.CODEX_BINARY||'/app/vendor/codex',['app-server','--listen','stdio://'],{cwd:home,env:{PATH:'/usr/bin:/bin',HOME:home,CODEX_HOME:home},stdio:['pipe','pipe','ignore']});
  let sequence=0;const calls=new Map();
  const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{calls.delete(id);reject(safeError('device_timeout','Device authorization timed out'));},35000);calls.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({id,method,params})+'\n');});
  child.on('error',()=>{for(const c of calls.values()){clearTimeout(c.timer);c.reject(safeError('device_process_failed','Unable to start clean Codex auth helper'));}calls.clear();});
  createInterface({input:child.stdout}).on('line',async line=>{let m;try{m=JSON.parse(line);}catch{return;}if(m.id&&calls.has(m.id)){const c=calls.get(m.id);clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(safeError('device_rejected','Native device authorization request failed')):c.resolve(m.result);}
    if(m.method==='account/login/completed'&&device?.process===child){
      if(m.params?.success){try{const native=JSON.parse(await fs.readFile(path.join(home,'auth.json'),'utf8'));const token=native.tokens?.access_token;const claims=JSON.parse(Buffer.from(String(token).split('.')[1]||'','base64url'));const scope=String(claims.scope||'').split(/\s+/);deviceCompatibility=scope.includes('chatgpt.tokens.use.direct')?'Native grant has direct scope; issued client registration validation remains required. Use official SIWC PKCE.':'BLOCKED: native Codex grant lacks chatgpt.tokens.use.direct; use official SIWC PKCE.';lastError='native_device_incompatible';}catch{lastError='native_device_validation_failed';}}
      else lastError='device_login_not_completed';
      await rpc('account/logout',{}).catch(()=>{});
      await fs.rm(path.join(home,'auth.json'),{force:true});
      await cancel();
    }
  });
  await rpc('initialize',{clientInfo:{name:APP_NAME,title:'Smaartex Code',version:'1.0.0'}});child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');
  try{const r=await rpc('account/login/start',{type:'chatgptDeviceCode'});device={process:child,rpc,loginId:r.loginId};await vault.atomic('device-code.json',JSON.stringify(r));setTimeout(()=>{if(device?.process===child)cancel().catch(()=>{});},15*60000).unref();return {mode:'device',...r,notice:deviceCompatibility};}
  catch(err){child.kill();throw err;}
}
async function startSiwc() {
  await cancel();const verifier=randomBytes(48).toString('base64url');
  pending={state:randomBytes(32).toString('base64url'),nonce:randomBytes(32).toString('base64url'),verifier,clientId:record?.client_id||registration?.client_id||null,subject:record?.subject||registration?.subject||null,expires:Date.now()+15*60000,generation:authGeneration};
  const q=new URLSearchParams({client_id:pending.clientId||'dynamic_agent_client',ext_agent_host_id:hostId,response_type:'code',redirect_uri:CALLBACK,scope:SCOPES,resource:RESOURCE,state:pending.state,nonce:pending.nonce,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
  if(!pending.clientId)q.set('agent_name_hint',APP_NAME);
  return {mode:'siwc',authorizationUrl:`${ISSUER}/api/accounts/authorize?${q}`,callbackUrl:CALLBACK,instructions:'Keep SSH forwarding -L 1455:127.0.0.1:1455 active. Open authorizationUrl in your local browser; complete ChatGPT consent.'};
}
async function disconnect() {
  await cancel();if(refreshPromise)await refreshPromise.catch(()=>{});
  let revoked=!record;
  await vault.withLock(async()=>{record=await vault.load();if(record){try{const d=await fetchJson(`${ISSUER}/.well-known/openid-configuration`);const u=new URL(d.revocation_endpoint);if(u.origin!==ISSUER)throw new Error('Invalid revocation origin');const r=await fetch(u,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:record.refresh_token,token_type_hint:'refresh_token',client_id:record.client_id})});revoked=r.status===200;}catch{revoked=false;}}
    await vault.clear();record=null;state='disconnected';inferenceLimits.clear();lastError=revoked?null:'remote_revocation_not_confirmed';});return {status:state,remoteRevocationConfirmed:revoked};
}

http.createServer(async(req,res)=>{
  if(!authorize(req))return json(res,401,{error:'Unauthorized'});
  try{
    if(req.method==='GET'&&req.url==='/status')return json(res,200,safeStatus());
    if(req.method==='GET'&&req.url==='/health')return json(res,200,{ok:true});
    if(req.method==='POST'&&req.url==='/connect'){const b=await body(req,4096);return json(res,200,b.mode==='device'?await startDevice():await startSiwc());}
    if(req.method==='POST'&&req.url==='/cancel'){await cancel();return json(res,200,{ok:true});}
    if(req.method==='POST'&&req.url==='/disconnect')return json(res,200,await disconnect());
    if(req.method==='POST'&&req.url==='/refresh'){await refresh(true);return json(res,200,safeStatus());}
    if(req.method==='POST'&&req.url==='/import'){
      const importFile=path.join(DIR,'import.json');const stat=await fs.lstat(importFile);if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077))throw safeError('unsafe_import','Import must be a regular owner-only file');
      const data=JSON.parse(await fs.readFile(importFile,'utf8'));if(data.ext_agent_host_id!==hostId)throw safeError('host_mismatch','Import must use this VPS host ID');
      const next=await validateTokens({...data,scope:Array.isArray(data.scopes)?data.scopes.join(' '):data.scope},data.client_id,undefined,record);await vault.withLock(async()=>{await vault.save(next);await saveRegistration(next);});record=next;state='connected';lastError=null;await fs.rm(importFile);return json(res,200,safeStatus());
    }
    return json(res,404,{error:'Not found'});
  }catch(err){lastError=err.safeCode||'broker_operation_failed';return json(res,400,{error:lastError,message:err.safeCode?err.message:'The operation failed; no credentials were exposed.'});}
}).listen(ADMIN_PORT,'0.0.0.0');

http.createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,'http://127.0.0.1');
    if(req.method!=='GET'||u.pathname!=='/auth/callback')return json(res,404,{error:'Not found'});
    const p=pending;if(!p||p.expires<Date.now()||u.searchParams.get('state')!==p.state)throw safeError('invalid_state','Authorization expired or state mismatch');
    pending=null;if(u.searchParams.has('error'))throw safeError('consent_denied','ChatGPT authorization was not approved');
    const clientId=u.searchParams.get('client_id')||p.clientId;
    if(!clientId||(p.clientId&&p.clientId!==clientId)||!u.searchParams.get('code'))throw safeError('invalid_callback','Missing or mismatched issued client ID');
    const tokens=await fetchJson(TOKEN_ENDPOINT,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,code:u.searchParams.get('code'),code_verifier:p.verifier,redirect_uri:CALLBACK,resource:RESOURCE})});
    const next=await validateTokens(tokens,clientId,p.nonce,record);if(p.subject&&next.subject!==p.subject)throw safeError('identity_changed','Reauthorization returned a different account');await vault.withLock(async()=>{if(p.generation!==authGeneration)throw safeError('authorization_canceled','Authorization was canceled');await vault.save(next);await saveRegistration(next);record=next;state='connected';lastError=null;});
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'"});res.end('<!doctype html><title>ChatGPT connected</title><h1>ChatGPT connected</h1><p>You can close this window and return to Smaartex Code.</p>');
  }catch(err){lastError=err.safeCode||'oauth_callback_failed';json(res,400,{error:lastError,message:'ChatGPT authorization did not complete. Return to administration and try again.'});}
}).listen(CALLBACK_PORT,'0.0.0.0');

http.createServer(async(req,res)=>{
  // Admin routes never exist on this listener. Incoming Authorization is ignored.
  const pathOnly=req.url;
  if(!((req.method==='GET'&&pathOnly==='/v1/models')||(req.method==='POST'&&pathOnly==='/v1/responses')))return json(res,403,{error:{message:'Endpoint not permitted',type:'access_denied'}});
  if(state==='reconnect_required'||!record)return json(res,503,{error:{message:'Connect ChatGPT in Smaartex administration',type:'chatgpt_disconnected'}});
  const limited=req.method==='POST'?inferenceLimits.snapshot():null;
  if(limited){res.setHeader('Retry-After',String(Math.max(1,Math.ceil((Date.parse(limited.retryAt)-Date.now())/1000))));return json(res,429,{error:{message:limited.status==='usage_limit'?'ChatGPT plan usage limit reached; retry after the cooldown.':'ChatGPT rate limit reached; retry after the cooldown.',type:limited.status,code:limited.error},retryAt:limited.retryAt});}
  const abort=new AbortController();let upstreamStream;res.on('close',()=>{abort.abort();upstreamStream?.destroy();});
  let responseGate,requestAudit;
  try{
    let outgoing;
    if(req.method==='POST'){
      if(req.headers['content-encoding']&&req.headers['content-encoding']!=='identity')return json(res,415,{error:{message:'Compressed requests are disabled by privacy policy'}});
      const checked=validateResponseRequest(await body(req),{requireFixedModel:true});outgoing=JSON.stringify(checked.body);requestAudit={checkedAt:new Date().toISOString(),toolNames:checked.toolNames,model:checked.body.model,passed:true};lastAudit=requestAudit;
    }
    const requestRevision=inferenceLimits.revision,requestGeneration=authGeneration;
    const current=await refresh();
    const headers={'Authorization':`Bearer ${current.access_token}`,'Accept':req.method==='POST'?'text/event-stream':'application/json','Content-Type':'application/json','User-Agent':'smaartex-code/1.0.0','originator':APP_NAME};
    const upstream=await fetch(RESOURCE+pathOnly.slice(3),{method:req.method,headers,body:outgoing,redirect:'error',signal:abort.signal});
    if(requestAudit&&!upstream.ok)recordPrivacyAudit({...requestAudit,passed:false,httpStatus:upstream.status});
    if(upstream.status===401&&requestGeneration===authGeneration&&record){state='reconnect_required';lastError='upstream_unauthorized';}
    else if(upstream.status===429&&requestGeneration===authGeneration&&record)inferenceLimits.note(classifyInferenceLimit({code:'rate_limit_exceeded'},{retryAfter:upstream.headers.get('retry-after')}));
    // HTTP 2xx alone cannot establish inference success: SSE may still carry
    // an explicit provider error. It also must not overwrite credential state.
    const responseHeaders={'Content-Type':req.method==='POST'&&upstream.ok?'text/event-stream; charset=utf-8':upstream.headers.get('content-type')||'application/json','Cache-Control':'no-store','X-Accel-Buffering':'no'};
    for(const name of ['x-request-id','retry-after','x-ratelimit-remaining-requests','x-ratelimit-reset-requests'])if(upstream.headers.has(name))responseHeaders[name]=upstream.headers.get(name);
    res.writeHead(upstream.status,responseHeaders);
    if(upstream.body){
      // SIWC can label a successful stream application/json. Every accepted
      // POST here requested stream:true; observe SSE independently of that label.
      if(req.method==='POST'&&upstream.ok){
        const observer=new QuotaSseObserver({onLimit:limit=>{if(requestGeneration===authGeneration&&record)inferenceLimits.note(limit);},onCompleted:()=>{if(requestGeneration===authGeneration&&record)inferenceLimits.completed(requestRevision);}});
        responseGate=new AgentNamespaceSseAdapter(JSON.parse(outgoing).model);
        // Keep the HTTP response outside pipeline's destruction set. Policy
        // failures after headers become a terminal response.failed SSE frame.
        observer.pipe(res);
        upstreamStream=Readable.fromWeb(upstream.body);
        await pipeline(upstreamStream,responseGate,observer);
        if(requestAudit)recordPrivacyAudit({...requestAudit,responseShape:responseGate.auditSummary()});
      }else await pipeline(Readable.fromWeb(upstream.body),res);
    }else res.end();
  }catch(err){const aborted=abort.signal.aborted;const policy=err instanceof WirePolicyError;if(policy)recordPrivacyAudit({checkedAt:new Date().toISOString(),passed:false,reason:err.message});else if(responseGate?.completionValidated&&requestAudit)recordPrivacyAudit({...requestAudit,responseShape:responseGate.auditSummary()});else if(responseGate&&requestAudit){const details=new Set(['Coordinator attempted a project tool; blocked before runtime','Coordinator may spawn only an isolated Luna medium worker','Luna worker cannot spawn additional agents','Luna worker attempted an unsupported tool','Response model is not permitted','Tool call in a failed or incomplete response blocked before runtime','Incomplete model response blocked before runtime','Tool response completed before every call item finished','Final response tool calls do not match streamed calls','Terminal response omitted streamed calls without a completed empty output','Duplicate streamed tool call ID','Final response has missing or duplicate tool IDs','Final response changed a completed tool call','Final tool identity differs from streamed events','Final tool arguments differ from streamed deltas','Final tool arguments differ from argument-done event','Completed tool call differs from its streamed identity','Completed tool arguments differ from the streamed deltas','Completed tool arguments differ from argument-done event','Completed tool argument representations disagree','Oversized buffered model response','Oversized SSE event']);const message=typeof err?.message==='string'?err.message:'';recordPrivacyAudit({...requestAudit,passed:false,streamError:details.has(message)?message:aborted?'client_aborted':'response_stream_interrupted',responseShape:responseGate.auditSummary()});}if(aborted)return;if(res.headersSent){if(err instanceof ResponsePolicyError&&responseGate&&!res.destroyed&&!res.writableEnded){res.write(responsePolicyFailureSse(err,requestAudit?.model||'gpt-6-astra',responseGate.lastSequenceNumber+1,{responseId:responseGate.responseId,createdAt:responseGate.responseCreatedAt}));res.end();return;}res.destroy();return;}json(res,policy?403:503,{error:{message:policy?err.message:'ChatGPT inference unavailable; check administrator connection status',type:policy?'privacy_policy_violation':err.safeCode||'broker_unavailable'}});}
}).listen(INFERENCE_PORT,'0.0.0.0');

setInterval(()=>{if(record&&state!=='reconnect_required')refresh().catch(()=>{});},60000).unref();
process.on('SIGTERM',async()=>{await cancel();process.exit(0);});
console.log(JSON.stringify({event:'broker_started',adminPort:ADMIN_PORT,inferencePort:INFERENCE_PORT,callbackPort:CALLBACK_PORT,credentialStatus:state}));

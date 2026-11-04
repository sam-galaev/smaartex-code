// TEST ONLY: simulated OAuth transport, never imported by a deployed service.
// It provides no model answer; SSE carries test.fixture markers only.
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),kid:'fixture-key',alg:'RS256',use:'sig'};
const nativeFetch=globalThis.fetch;let refreshCount=0,revocations=0,canceledStreams=0,currentRefresh='',client='oaiapp_fixture',nonce;
const token=(claims)=>{const h=Buffer.from(JSON.stringify({typ:'JWT',alg:'RS256',kid:jwk.kid})).toString('base64url'),b=Buffer.from(JSON.stringify(claims)).toString('base64url');return `${h}.${b}.${sign('RSA-SHA256',Buffer.from(`${h}.${b}`),privateKey).toString('base64url')}`;};
const response=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'Content-Type':'application/json'}});
function tokens(initial=false){const now=Math.floor(Date.now()/1000),exp=now+(initial?90:3600),base={iss:'https://auth.openai.com',sub:'fixture-owner',iat:now,nbf:now,exp};currentRefresh='fixture-refresh-'+randomUUID();return {access_token:token({...base,aud:'https://api.openai.com/v1',client_id:client,scope:'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'}),refresh_token:currentRefresh,id_token:token({...base,exp:now+3600,aud:client,nonce,email:'fixture@example.test'}),expires_in:initial?90:3600,scope:'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',earliest_refresh_at:now};}
globalThis.fetch=async(input,options={})=>{
 const url=String(input);
 if(url==='https://auth.openai.com/.well-known/openid-configuration')return response({issuer:'https://auth.openai.com',jwks_uri:'https://auth.openai.com/.well-known/jwks.json',revocation_endpoint:'https://auth.openai.com/api/accounts/oauth/revoke'});
 if(url==='https://auth.openai.com/.well-known/jwks.json')return response({keys:[jwk]});
 if(url==='https://auth.openai.com/api/accounts/oauth/token'){
  const q=new URLSearchParams(options.body);
  if(q.get('resource')!=='https://api.openai.com/v1')return response({error:'invalid_resource'},400);
  if(q.get('grant_type')==='authorization_code'){const code=JSON.parse(Buffer.from(q.get('code'),'base64url'));if(code.delay)await new Promise(r=>setTimeout(r,Math.min(code.delay,200)));nonce=code.nonce;client=q.get('client_id');if(!q.get('code_verifier'))return response({error:'invalid_grant'},400);return response(tokens(true));}
  if(q.get('grant_type')==='refresh_token'){
   const old=q.get('refresh_token');await new Promise(r=>setTimeout(r,100));if(old!==currentRefresh)return response({error:'invalid_grant'},400);refreshCount++;return response(tokens());
  }
 }
 if(url==='https://auth.openai.com/api/accounts/oauth/revoke'){const q=new URLSearchParams(options.body);if(q.get('token')===currentRefresh){revocations++;currentRefresh='revoked';}return new Response(null,{status:200});}
 if(url==='https://api.openai.com/v1/models')return response({object:'list',data:[],fixture:{refreshCount,revocations,canceledStreams,authorizationPresent:!!options.headers.Authorization}});
 if(url==='https://api.openai.com/v1/responses'){
  const body=JSON.parse(options.body),model=body.model,prompt=JSON.stringify(body.input||[]);
  if(model!=='gpt-6-astra'&&model!=='gpt-6-luna')throw new Error('Fixture accepts only fixed runtime model names');
  if(prompt.includes('test-fixture:alias')){
   const item={id:'fixture-child-call',type:'function_call',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"message":"text task","model":"gpt-6-luna","reasoning_effort":"medium","fork_turns":"none"}'};
   const events=[{type:'response.output_item.added',item:{...item,arguments:''}},{type:'response.output_item.done',item},{type:'response.completed',response:{output:[item]}}];
   return new Response(events.map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join(''),{status:200,headers:{'Content-Type':'application/json'}});
  }
  if(prompt.includes('test-fixture:additional-tools-description')){
   const namespace=body.input?.[0]?.tools?.[1];
   if(namespace?.type!=='namespace'||namespace.name!=='workspace_agents'||namespace.description!=='Workspace collaboration namespace')throw new Error('Fixture expected a described workspace_agents namespace at input[0].tools[1]');
   const event={type:'response.completed',sequence_number:1,response:{id:'resp-fixture-description',status:'completed',output:[]}};
   return new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`,{status:200,headers:{'Content-Type':'text/event-stream'}});
  }
  if(prompt.includes('test-fixture:policy-bad-spawn')){
   const item={id:'fixture-blocked-spawn',type:'function_call',namespace:'workspace_agents',name:'spawn_agent',arguments:'{"model":"gpt-6-luna","reasoning_effort":"low","fork_turns":"all","task":"fixture-only"}'};
   const events=[{type:'response.created',sequence_number:0,response:{id:'resp-fixture-policy',object:'response',created_at:1700000000,status:'in_progress',model}},{type:'response.output_item.added',sequence_number:1,item:{...item,arguments:''}},{type:'response.output_item.done',sequence_number:2,item},{type:'response.completed',sequence_number:3,response:{id:'resp-fixture-policy',status:'completed',output:[item]}}];
   return new Response(events.map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join(''),{status:200,headers:{'Content-Type':'application/json'}});
  }
  if(prompt.includes('test-fixture:rate-limit'))return new Response(JSON.stringify({error:{message:'Test fixture quota cooldown',type:'usage_limit'}}),{status:429,headers:{'Content-Type':'application/json','Retry-After':'1'}});
  if(prompt.includes('fixture-stream-quota')||prompt.includes('fixture-stream-rate')){
   const type=prompt.includes('fixture-stream-quota')?'usage_limit_exceeded':'rate_limit_exceeded';
   const event={type:'response.failed',response:{status:'failed',error:{code:type,message:'Fixture private error text must never enter safe status.',retry_after:1}}};
   const bytes=new TextEncoder().encode(`event: response.failed\r\ndata: ${JSON.stringify(event)}\r\n\r\n`);
   return new Response(new ReadableStream({start(controller){for(let i=0;i<bytes.length;i+=7)controller.enqueue(bytes.slice(i,i+7));controller.close();}}),{status:200,headers:{'Content-Type':'text/event-stream'}});
  }
  const encoder=new TextEncoder();let canceled=false;
  const stream=new ReadableStream({async start(controller){for(let i=0;i<3;i++){await new Promise(r=>setTimeout(r,25));if(canceled)return;controller.enqueue(encoder.encode(`event: test.fixture\ndata: {"sequence":${i}}\n\n`));}if(!canceled)controller.close();},cancel(){canceled=true;canceledStreams++;}});
  return new Response(stream,{status:200,headers:{'Content-Type':'text/event-stream','x-request-id':'test-request-id'}});
 }
 if(url.startsWith('https://auth.openai.com/')||url.startsWith('https://api.openai.com/'))throw new Error('Unexpected official endpoint in fixture');
 return nativeFetch(input,options);
};

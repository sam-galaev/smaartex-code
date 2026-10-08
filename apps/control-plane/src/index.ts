import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import argon2 from 'argon2';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import {validTimezone} from '../../../packages/shared/update-window.ts';
import WebSocket from 'ws';
import {z} from 'zod';
import {pool,migrate} from '../../../packages/db/index.ts';
import {uuid,username,password,hash,equal,fault} from './security.ts';

const app=Fastify({logger:false,bodyLimit:2*1024*1024,requestTimeout:120000});
const manager=process.env.MANAGER_URL||'http://workspace-manager:3002';
const broker=process.env.BROKER_URL||'http://auth-broker:8082';
const managerKey=readFileSync('/run/secrets/manager_key','utf8').trim();
const brokerKey=readFileSync('/run/secrets/broker_key','utf8').trim();
const origin=process.env.APP_PUBLIC_URL||'http://app.smaartex.localhost:8080';
const previewOrigin=process.env.PREVIEW_PUBLIC_URL||'http://smaartex.localhost:8081';
const secure=origin.startsWith('https:');
const cookieName=secure?'__Host-smaartex':'smaartex_session';
const cookieOpts={path:'/',httpOnly:true,secure,sameSite:'strict' as const,maxAge:43200};
const sockets=new Map<string,Set<WebSocket>>();
const modeSchema=z.enum(['discuss','plan','execute']);
const reviewDraftSchema=z.object({id:z.string().min(1).max(100),path:z.string().min(1).max(4096),side:z.enum(['old','new']),line:z.number().int().positive(),revision:z.string().min(1).max(256),text:z.string().max(10000)});
const dummyHash=await argon2.hash(randomBytes(32),{type:argon2.argon2id,memoryCost:65536,timeCost:3});
await app.register(cookie);await app.register(websocket,{options:{maxPayload:1024*1024}});await app.register(rateLimit,{global:false});
async function audit(actor:string|null,event:string,workspace:string|null=null,metadata:object={}){
 await pool.query('INSERT INTO audit_log(id,actor_user_id,event,workspace_id,safe_metadata) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actor,event,workspace,metadata]);
}
async function upstream(base:string,key:string,path:string,method='GET',body?:unknown){
 let res:Response;try{res=await fetch(base+path,{method,headers:{authorization:`Bearer ${key}`,...(body!==undefined?{'content-type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(120000)});}catch{fault(503,'Сервис временно недоступен');}
 const data=await res!.json().catch(()=>({error:'Некорректный ответ сервиса'}));
 if(!res!.ok)fault(res!.status,typeof data.error==='string'?data.error:typeof data.message==='string'?data.message:'Операция не выполнена');return data;
}
const m=async(path:string,method='GET',body?:unknown)=>{const result=await upstream(manager,managerKey,path,method,body);const active=path.match(/^\/workspaces\/([0-9a-f-]{36})\/(?:start|files?|git|policy|codex|preview-target)(?:[/?]|$)/);if(active)await pool.query("UPDATE workspaces SET status='running',last_active_at=now() WHERE id=$1 AND deleted_at IS NULL",[active[1]]);return result;};
const b=(path:string,method='GET',body?:unknown)=>upstream(broker,brokerKey,path,method,body);
async function session(req:any){
 const token=req.cookies[cookieName];if(typeof token!=='string'||token.length>128)fault(401,'Требуется вход');
 const {rows}=await pool.query('SELECT s.id AS session_id,s.csrf_token,u.id,u.username,u.role,u.timezone FROM user_sessions s JOIN users u ON s.user_id=u.id WHERE s.id=$1 AND s.expires_at>now() AND NOT u.disabled',[hash(token)]);
 if(!rows.length)fault(401,'Сессия истекла');return rows[0];
}
function originCheck(req:any){if(req.headers.origin!==origin)fault(403,'Недопустимый источник запроса');}
async function auth(req:any){req.user=await session(req);if(!['GET','HEAD','OPTIONS'].includes(req.method)){originCheck(req);if(!equal(req.headers['x-csrf-token'],req.user.csrf_token))fault(403,'CSRF validation failed');}}
function admin(req:any){if(req.user.role!=='admin')fault(403,'Требуются права администратора');}
async function owned(req:any,deleted=false){
 const id=uuid.parse(req.params.id);const {rows}=await pool.query(`SELECT * FROM workspaces WHERE id=$1 AND owner_user_id=$2 ${deleted?'':'AND deleted_at IS NULL'}`,[id,req.user.id]);
 if(!rows.length)fault(404,'Workspace не найден');return rows[0];
}
async function touch(id:string){await pool.query('UPDATE workspaces SET last_active_at=now() WHERE id=$1',[id]);}
async function thread(req:any){const w=await owned(req);const id=uuid.parse(req.params.threadId);const {rows}=await pool.query('SELECT * FROM codex_threads WHERE id=$1 AND workspace_id=$2 AND NOT archived',[id,w.id]);if(!rows.length)fault(404,'Сессия Codex не найдена');return {w,t:rows[0]};}
function publicUser(u:any){return {id:u.id,username:u.username,role:u.role,timezone:u.timezone||null};}
app.addHook('onSend',async(req,reply,payload)=>{reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff');return payload;});
app.setErrorHandler((e:any,req,reply)=>{const status=e instanceof z.ZodError?400:(e.statusCode||500);reply.code(status).send({error:status===500?'Внутренняя ошибка сервиса':e instanceof z.ZodError?'Некорректные параметры запроса':e.message});});
app.get('/healthz',async()=>{await pool.query('SELECT 1');return {status:'ok'};});
app.post('/api/auth/login',{config:{rateLimit:{max:60,timeWindow:'15 minutes'}}},async(req:any,reply)=>{
 originCheck(req);const input=z.object({username:username,password:z.string().max(256)}).parse(req.body);
 const {rows}=await pool.query('SELECT * FROM users WHERE username=$1',[input.username]);const u=rows[0];const valid=await argon2.verify(u?.password_hash||dummyHash,input.password);
 if(!valid||!u||u.disabled){await audit(null,'auth.login_failed');fault(401,'Неверный логин или пароль');}
 const token=randomBytes(32).toString('base64url'),csrf=randomBytes(32).toString('base64url');
 await pool.query("INSERT INTO user_sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '12 hours')",[hash(token),u.id,csrf]);
 reply.setCookie(cookieName,token,cookieOpts);await audit(u.id,'auth.login');return {user:publicUser(u),csrfToken:csrf};
});
app.register(async api=>{
 api.addHook('preHandler',auth);
 api.get('/api/me',async(req:any)=>({user:publicUser(req.user),csrfToken:req.user.csrf_token}));
 api.patch('/api/me',async(req:any)=>{
  const {timezone,onlyIfUnset}=z.object({timezone:z.string().max(100),onlyIfUnset:z.boolean().optional()}).parse(req.body);
  if(!validTimezone(timezone))fault(400,'Неизвестный часовой пояс IANA');
  const {rows}=await pool.query('UPDATE users SET timezone=CASE WHEN $3 AND timezone IS NOT NULL THEN timezone ELSE $1 END,updated_at=now() WHERE id=$2 RETURNING *',[timezone,req.user.id,!!onlyIfUnset]);
  await m('/runtime/update-timezones','PUT',{users:[{id:req.user.id,timezone:rows[0].timezone}]});
  return {user:publicUser(rows[0])};
 });
 api.post('/api/auth/logout',async(req:any,reply)=>{await pool.query('DELETE FROM user_sessions WHERE id=$1',[req.user.session_id]);for(const ws of sockets.get(req.user.session_id)||[])ws.close(1008,'Logged out');reply.clearCookie(cookieName,{path:'/',secure});return {ok:true};});
 api.put('/api/me/password',async(req:any)=>{const input=z.object({currentPassword:z.string(),password}).parse(req.body);const {rows}=await pool.query('SELECT password_hash FROM users WHERE id=$1',[req.user.id]);if(!await argon2.verify(rows[0].password_hash,input.currentPassword))fault(403,'Неверный текущий пароль');await pool.query('UPDATE users SET password_hash=$1,updated_at=now() WHERE id=$2',[await argon2.hash(input.password,{type:argon2.argon2id,memoryCost:65536,timeCost:3}),req.user.id]);await pool.query('DELETE FROM user_sessions WHERE user_id=$1 AND id<>$2',[req.user.id,req.user.session_id]);await audit(req.user.id,'auth.password_changed');return {ok:true};});
 api.get('/api/workspaces',async(req:any)=>{const {rows}=await pool.query('SELECT * FROM workspaces WHERE owner_user_id=$1 ORDER BY created_at DESC',[req.user.id]);return {workspaces:rows};});
 api.post('/api/workspaces',async(req:any,reply)=>{
 const {name}=z.object({name:z.string().trim().min(1).max(80)}).parse(req.body);const c=await pool.connect();const id=randomUUID();
 try{await c.query('BEGIN');await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.user.id]);const {rows}=await c.query('SELECT count(*)::int AS n FROM workspaces WHERE owner_user_id=$1 AND deleted_at IS NULL',[req.user.id]);if(rows[0].n>=50)fault(409,'Достигнут лимит 50 workspace');await c.query('INSERT INTO workspaces(id,owner_user_id,name,slug,status) VALUES($1,$2,$3,$4,$5)',[id,req.user.id,name,id,'creating']);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 try{await m(`/workspaces/${id}/create`,'POST',{ownerId:req.user.id});await pool.query("UPDATE workspaces SET status='stopped' WHERE id=$1",[id]);}catch(e){await pool.query("UPDATE workspaces SET status='failed' WHERE id=$1",[id]);throw e;}
 await audit(req.user.id,'workspace.created',id);const {rows}=await pool.query('SELECT * FROM workspaces WHERE id=$1',[id]);reply.code(201);return {workspace:rows[0]};
 });
 api.get('/api/workspaces/:id',async(req:any)=>{const w=await owned(req);let runtime:any;try{runtime=await m(`/workspaces/${w.id}/status`);}catch{}return {workspace:{...w,...(runtime?.status?{status:runtime.status}:{})},runtime};});
 for(const action of ['start','stop']as const)api.post(`/api/workspaces/:id/${action}`,async(req:any)=>{const w=await owned(req);const result=await m(`/workspaces/${w.id}/${action}`,'POST',{});await pool.query('UPDATE workspaces SET status=$1,last_active_at=now(),updated_at=now() WHERE id=$2',[action==='start'?'running':'stopped',w.id]);await audit(req.user.id,`workspace.${action}`,w.id);return result;});
 api.patch('/api/workspaces/:id',async(req:any)=>{const w=await owned(req);const v=z.object({name:z.string().trim().min(1).max(80).optional(),idleSleep:z.boolean().optional(),previewPort:z.literal(3000).optional(),previewTarget:z.enum(['shell','agent']).optional()}).parse(req.body);await pool.query('UPDATE workspaces SET name=$1,idle_sleep=$2,preview_port=$3,preview_target=$4,updated_at=now() WHERE id=$5',[v.name??w.name,v.idleSleep??w.idle_sleep,v.previewPort??w.preview_port,v.previewTarget??w.preview_target,w.id]);return {ok:true};});
 api.delete('/api/workspaces/:id',async(req:any)=>{const w=await owned(req);if(req.body?.confirm!==w.name)fault(400,'Введите имя workspace для подтверждения');await m(`/workspaces/${w.id}`,'DELETE');await pool.query("UPDATE workspaces SET deleted_at=now(),status='stopped' WHERE id=$1",[w.id]);await audit(req.user.id,'workspace.quarantined',w.id);return {ok:true};});
 api.post('/api/workspaces/:id/restore',async(req:any)=>{const w=await owned(req,true);await m(`/workspaces/${w.id}/restore`,'POST',{});await pool.query('UPDATE workspaces SET deleted_at=NULL WHERE id=$1',[w.id]);await audit(req.user.id,'workspace.restored',w.id);return {ok:true};});
 api.get('/api/workspaces/:id/files',async(req:any)=>{const w=await owned(req);const q=z.object({path:z.string().max(4096).default(''),type:z.enum(['read','list']).optional()}).parse(req.query);await touch(w.id);return m(`/workspaces/${w.id}/${q.type==='read'?'file':'files'}?path=${encodeURIComponent(q.path)}`);});
 api.put('/api/workspaces/:id/files',async(req:any)=>{const w=await owned(req);const {content}=z.object({content:z.string().max(1024*1024)}).parse(req.body);const path=z.string().max(4096).parse(req.query.path);await touch(w.id);return m(`/workspaces/${w.id}/file`,'PUT',{path,content});});
 api.post('/api/workspaces/:id/files',async(req:any)=>{const w=await owned(req);const v=z.object({path:z.string().max(4096),type:z.enum(['file','directory']),content:z.string().max(1024*1024).optional()}).parse(req.body);await touch(w.id);return m(`/workspaces/${w.id}/files`,'POST',v);});
 api.patch('/api/workspaces/:id/files',async(req:any)=>{const w=await owned(req);const v=z.object({from:z.string().max(4096),to:z.string().max(4096)}).parse(req.body);return m(`/workspaces/${w.id}/rename`,'POST',{path:v.from,newPath:v.to});});
 api.delete('/api/workspaces/:id/files',async(req:any)=>{const w=await owned(req);return m(`/workspaces/${w.id}/files?path=${encodeURIComponent(z.string().max(4096).parse(req.query.path))}`,'DELETE');});
 api.get('/api/workspaces/:id/git',async(req:any)=>{const w=await owned(req);const g=await m(`/workspaces/${w.id}/git`);return {...g,authorName:g.name,authorEmail:g.email,github:{connected:g.connected,username:g.username}};});
 api.put('/api/workspaces/:id/git',async(req:any)=>{const w=await owned(req);const input=z.object({name:z.string().min(1).max(100),email:z.email().max(254)}).parse(req.body);return m(`/workspaces/${w.id}/git`,'PUT',input);});
 api.get('/api/workspaces/:id/changes',async(req:any)=>{const w=await owned(req);return m(`/workspaces/${w.id}/changes`);});
 api.get('/api/workspaces/:id/diff',async(req:any)=>{const w=await owned(req);const {path,scope}=z.object({path:z.string().min(1).max(4096),scope:z.enum(['all','staged','working']).optional()}).parse(req.query);return m(`/workspaces/${w.id}/diff?path=${encodeURIComponent(path)}${scope?`&scope=${scope}`:''}`);});
 api.post('/api/workspaces/:id/git/action',async(req:any)=>{const w=await owned(req);return m(`/workspaces/${w.id}/git/action`,'POST',req.body);});
 api.get('/api/workspaces/:id/preview',async(req:any)=>{const w=await owned(req);return m(`/workspaces/${w.id}/preview?defaultTarget=${w.preview_target||'shell'}`);});
 api.put('/api/workspaces/:id/preview',async(req:any)=>{const w=await owned(req);const v=z.object({command:z.string().trim().max(4000).refine(value=>!value.includes('\0')),target:z.enum(['shell','agent']).default('shell')}).strict().parse(req.body);const result=await m(`/workspaces/${w.id}/preview`,'PUT',v);await pool.query('UPDATE workspaces SET preview_target=$1,updated_at=now() WHERE id=$2',[v.target,w.id]);return result;});
 for(const action of ['start','stop'] as const)api.post(`/api/workspaces/:id/preview/${action}`,async(req:any)=>{const w=await owned(req);return m(`/workspaces/${w.id}/preview/${action}`,'POST',{});});
 api.get('/api/workspaces/:id/policy',async(req:any)=>{const w=await owned(req);return m(`/workspaces/${w.id}/policy`);});
 api.post('/api/workspaces/:id/policy',async(req:any)=>{const w=await owned(req);const {digest}=z.object({digest:z.string().min(1).max(128)}).parse(req.body);const r=await m(`/workspaces/${w.id}/policy/approve`,'POST',{digest});await audit(req.user.id,'workspace.instructions_reviewed',w.id,{digest});return r;});
 api.post('/api/workspaces/:id/codex/respond',async(req:any)=>{const v=z.object({threadId:uuid,requestId:z.union([z.string().max(100),z.number().int()]),answers:z.record(z.string().max(100),z.object({answers:z.array(z.string().max(10000)).max(10)}))}).parse(req.body);const {w,t}=await thread({...req,params:{...req.params,threadId:v.threadId}});return m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'runtime/respond',params:{...v,threadId:t.codex_thread_id}});});
 api.get('/api/workspaces/:id/codex/models',async(req:any)=>{const w=await owned(req);const account=await b('/status');const r=await m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'model/list',params:{}});return {models:r.data||[],catalogIdentity:account.catalogIdentity,codexVersion:r.codexVersion,updatedAt:r.updatedAt,stale:!!r.stale};});
 api.get('/api/workspaces/:id/codex/threads',async(req:any)=>{const w=await owned(req);const {rows}=await pool.query('SELECT * FROM codex_threads WHERE workspace_id=$1 AND NOT archived ORDER BY last_used_at DESC',[w.id]);return {threads:rows};});
 api.post('/api/workspaces/:id/codex/threads',async(req:any)=>{const w=await owned(req);const input=z.object({title:z.string().trim().min(1).max(100).default('Новая сессия'),model:z.string().max(100).optional(),mode:modeSchema.default('discuss')}).parse(req.body);const r=await m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'thread/start',params:{mode:input.mode,...(input.model?{model:input.model}:{})}});const t=r.thread||r.result?.thread;if(!t?.id)fault(502,'Codex не вернул сессию');const id=randomUUID();const {rows}=await pool.query('INSERT INTO codex_threads(id,workspace_id,codex_thread_id,title,model,mode) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[id,w.id,t.id,input.title,r.model||input.model||null,input.mode]);await touch(w.id);return {thread:rows[0]};});
 api.get('/api/workspaces/:id/codex/threads/:threadId',async(req:any)=>{const {w,t}=await thread(req);const r=await m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'thread/read',params:{threadId:t.codex_thread_id,includeTurns:true}});return {thread:{...t,...(r.thread||r.result?.thread||{}),id:t.id,codex_thread_id:t.codex_thread_id}};});
 api.patch('/api/workspaces/:id/codex/threads/:threadId',async(req:any)=>{
  const {t}=await thread(req);const v=z.object({title:z.string().trim().min(1).max(100).optional(),mode:modeSchema.optional(),draft:z.string().max(100000).optional(),reviewDrafts:z.array(reviewDraftSchema).max(100).optional()}).strict().parse(req.body);
  const {rows}=await pool.query('UPDATE codex_threads SET title=COALESCE($2,title),mode=COALESCE($3,mode),draft=COALESCE($4,draft),review_drafts=COALESCE($5::jsonb,review_drafts) WHERE id=$1 RETURNING *',[t.id,v.title??null,v.mode??null,v.draft??null,v.reviewDrafts===undefined?null:JSON.stringify(v.reviewDrafts)]);return {thread:rows[0]};
 });
 api.delete('/api/workspaces/:id/codex/threads/:threadId',async(req:any)=>{const {w,t}=await thread(req);await m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'thread/archive',params:{threadId:t.codex_thread_id}});await pool.query('UPDATE codex_threads SET archived=true WHERE id=$1',[t.id]);return {ok:true};});
 api.post('/api/workspaces/:id/codex/threads/:threadId/turn',async(req:any)=>{
 const {w,t}=await thread(req);const v=z.object({text:z.string().trim().min(1).max(100000),requestId:uuid,mode:modeSchema.optional(),model:z.string().max(100).optional(),effort:z.enum(['low','medium','high','xhigh','max','ultra']).optional()}).parse(req.body);const selectedMode=v.mode??t.mode;const st=await b('/status');if(st.status!=='connected'){const messages:Record<string,string>={rate_limited:'Достигнут лимит частоты ChatGPT. Повторите позже; данные сохранены.',usage_limit:'Исчерпан общий лимит плана ChatGPT. Дождитесь его восстановления.',refreshing:'ChatGPT обновляет авторизацию. Повторите через несколько секунд.',reconnect_required:'Сессия ChatGPT отозвана или истекла. Администратору нужно повторно подключить аккаунт.',disconnected:'ChatGPT не подключён: откройте Администрирование → ChatGPT'};fault(st.status==='rate_limited'||st.status==='usage_limit'?429:409,messages[st.status]||st.message||'ChatGPT пока недоступен');}
 const result=await pool.query("INSERT INTO turn_requests(workspace_id,request_id,thread_id,status) VALUES($1,$2,$3,'starting') ON CONFLICT DO NOTHING RETURNING *",[w.id,v.requestId,t.id]);
 if(!result.rows.length){const {rows}=await pool.query('SELECT * FROM turn_requests WHERE workspace_id=$1 AND request_id=$2',[w.id,v.requestId]);if(rows[0].thread_id!==t.id)fault(409,'Request ID уже использован');if(rows[0].response)return rows[0].response;fault(409,'Запрос уже принят. Обновите историю сессии.');}
 try{const resumed=await m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'thread/resume',params:{threadId:t.codex_thread_id,mode:selectedMode}});const nativeId=resumed.thread?.id||t.codex_thread_id;if(nativeId!==t.codex_thread_id)await pool.query('UPDATE codex_threads SET codex_thread_id=$2 WHERE id=$1',[t.id,nativeId]);const r=await m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'turn/start',params:{threadId:nativeId,mode:selectedMode,input:[{type:'text',text:v.text,text_elements:[]}],...(v.model?{model:v.model}:{}),...(v.effort?{effort:v.effort}:{})}});r.codex_thread_id=nativeId;await pool.query("UPDATE turn_requests SET status='accepted',response=$1 WHERE workspace_id=$2 AND request_id=$3",[r,w.id,v.requestId]);await touch(w.id);await pool.query("UPDATE codex_threads SET last_used_at=now(),model=COALESCE($2,model),mode=$3,draft=CASE WHEN btrim(draft)=$4 THEN '' ELSE draft END WHERE id=$1",[t.id,r.model||null,selectedMode,v.text]);return r;}catch(e){await pool.query("UPDATE turn_requests SET status='failed' WHERE workspace_id=$1 AND request_id=$2",[w.id,v.requestId]);throw e;}
 });
 api.post('/api/workspaces/:id/codex/threads/:threadId/interrupt',async(req:any)=>{const {w,t}=await thread(req);const {turnId}=z.object({turnId:z.string().max(100)}).parse(req.body);return m(`/workspaces/${w.id}/codex/rpc`,'POST',{method:'turn/interrupt',params:{threadId:t.codex_thread_id,turnId}});});
 api.post('/api/workspaces/:id/preview-ticket',async(req:any)=>{const w=await owned(req);await m(`/workspaces/${w.id}/preview-target`,'POST',{port:w.preview_port,target:w.preview_target});const ticket=randomBytes(32).toString('base64url');await pool.query("INSERT INTO preview_tickets(token_hash,workspace_id,user_id,session_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '60 seconds')",[hash(ticket),w.id,req.user.id,req.user.session_id]);const previewUrl=new URL(previewOrigin);previewUrl.hostname=`${w.id}.${previewUrl.hostname}`;return {url:`${previewUrl.origin}/p/${w.id}/?ticket=${encodeURIComponent(ticket)}`};});
 api.get('/api/admin/users',async(req:any)=>{admin(req);const {rows}=await pool.query('SELECT id,username,role,disabled,created_at FROM users ORDER BY created_at');return {users:rows};});
 api.post('/api/admin/users',async(req:any)=>{admin(req);const v=z.object({username,password,role:z.enum(['admin','user']).default('user')}).parse(req.body);const id=randomUUID();try{await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',[id,v.username,await argon2.hash(v.password,{type:argon2.argon2id,memoryCost:65536,timeCost:3}),v.role]);}catch(e:any){if(e.code==='23505')fault(409,'Имя уже используется');throw e;}await audit(req.user.id,'user.created',null,{userId:id,role:v.role});return {user:{id,username:v.username,role:v.role}};});
 api.patch('/api/admin/users/:userId',async(req:any)=>{admin(req);const id=uuid.parse(req.params.userId);const v=z.object({disabled:z.boolean().optional(),password:password.optional()}).parse(req.body);if(id===req.user.id&&v.disabled)fault(400,'Нельзя отключить собственный профиль');if(v.disabled!==undefined)await pool.query('UPDATE users SET disabled=$1,updated_at=now() WHERE id=$2',[v.disabled,id]);if(v.password)await pool.query('UPDATE users SET password_hash=$1,updated_at=now() WHERE id=$2',[await argon2.hash(v.password,{type:argon2.argon2id,memoryCost:65536,timeCost:3}),id]);const sessions=await pool.query('DELETE FROM user_sessions WHERE user_id=$1 RETURNING id',[id]);for(const s of sessions.rows)for(const ws of sockets.get(s.id)||[])ws.close(1008,'Session revoked');await audit(req.user.id,'user.updated',null,{userId:id});return {ok:true};});
 api.get('/api/admin/openai/status',async(req:any)=>{admin(req);return b('/status');});
 for(const action of ['connect','cancel','disconnect','connect-siwc']as const)api.post(`/api/admin/openai/${action}`,async(req:any)=>{admin(req);const input=action==='connect'?z.object({mode:z.enum(['device','siwc']).optional()}).parse(req.body||{}):{};const r=await b(action==='connect-siwc'?'/connect':`/${action}`,'POST',action==='connect-siwc'?{mode:'siwc'}:input);await audit(req.user.id,`openai.${action}`);return r;});
 api.get('/api/admin/system/health',async(req:any)=>{admin(req);const values=await Promise.allSettled([m('/health'),b('/status')]);return {services:{database:'ok',manager:values[0].status==='fulfilled'?values[0].value:{status:'unavailable'},chatgpt:values[1].status==='fulfilled'?values[1].value:{status:'unavailable'}},resources:{load:os.loadavg(),totalMemory:os.totalmem(),freeMemory:os.freemem(),uptime:os.uptime()},limits:{maxRunningWorkspaces:Number(process.env.MAX_RUNNING_WORKSPACES||2),idleMinutes:Number(process.env.WORKSPACE_IDLE_MINUTES||30)},access:{origin,previewOrigin,secure}};});
 api.get('/api/admin/system/logs',async(req:any)=>{admin(req);const {rows}=await pool.query('SELECT a.*,u.username FROM audit_log a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY created_at DESC LIMIT 200');return {events:rows};});
});
app.get('/internal/codex-update-schedule',async(req:any)=>{
 if(!equal(req.headers.authorization,`Bearer ${managerKey}`))fault(403,'Forbidden');
 const {rows}=await pool.query('SELECT id,timezone FROM users WHERE NOT disabled');
 return {users:rows};
});
app.post('/internal/preview/validate',async(req:any)=>{
 if(!equal(req.headers.authorization,`Bearer ${managerKey}`))fault(403,'Forbidden');
 const v=z.object({ticket:z.string().max(128).optional(),sessionId:z.string().max(128).optional(),workspaceId:uuid}).parse(req.body);
 let sessionId=v.sessionId;
 if(v.ticket){const {rows}=await pool.query('DELETE FROM preview_tickets WHERE token_hash=$1 AND workspace_id=$2 AND expires_at>now() RETURNING *',[hash(v.ticket),v.workspaceId]);if(!rows.length)fault(403,'Invalid ticket');sessionId=rows[0].session_id;}
 if(!sessionId)fault(403,'Invalid preview session');
 const r=await pool.query('SELECT w.* FROM workspaces w JOIN users u ON u.id=w.owner_user_id JOIN user_sessions s ON s.user_id=u.id WHERE w.id=$1 AND s.id=$2 AND s.expires_at>now() AND w.deleted_at IS NULL AND NOT u.disabled',[v.workspaceId,sessionId]);
 if(!r.rows.length)fault(403,'Forbidden');return {valid:true,sessionId,port:r.rows[0].preview_port,target:r.rows[0].preview_target};
});
for(const channel of ['terminal','codex'])app.get(`/ws/workspaces/:id/${channel}`,{websocket:true,preValidation:async(req:any)=>{originCheck(req);req.user=await session(req);await owned(req);}},(client,req:any)=>{
 const set=sockets.get(req.user.session_id)||new Set<WebSocket>();set.add(client);sockets.set(req.user.session_id,set);
 let remote:WebSocket|undefined;let pending:Buffer[]=[];let alive=true;let runtimeSeen=false;
 const ping=setInterval(async()=>{try{await session(req);if(!alive){client.terminate();return;}alive=false;client.ping();await touch(req.params.id);}catch{client.close(1008,'Session expired');}},30000);
 client.on('pong',()=>{alive=true;});client.on('error',()=>{});
 client.on('message',(data,isBinary)=>{if(isBinary)return;if(channel==='codex'){try{const v=JSON.parse(data.toString());if(v.type!=='replay'||!Number.isSafeInteger(v.after))return;}catch{return;}}if(remote?.readyState===WebSocket.OPEN)remote.send(data);else if(pending.reduce((a,x)=>a+x.length,0)+Buffer.byteLength(data as any)<65536)pending.push(Buffer.from(data as any));});
 client.on('close',()=>{clearInterval(ping);remote?.close();set.delete(client);if(!set.size)sockets.delete(req.user.session_id);});
 void(async()=>{try{await touch(req.params.id);remote=new WebSocket(manager.replace(/^http/,'ws')+`/ws/workspaces/${req.params.id}/${channel}`,{headers:{authorization:`Bearer ${managerKey}`},maxPayload:4*1024*1024});remote.on('open',()=>{for(const p of pending)remote!.send(p);pending=[];if(client.readyState!==WebSocket.OPEN)remote!.close();});remote.on('message',(data,binary)=>{if(!runtimeSeen){runtimeSeen=true;void pool.query("UPDATE workspaces SET status='running',last_active_at=now() WHERE id=$1 AND deleted_at IS NULL",[req.params.id]).catch(()=>{});}if(client.readyState===WebSocket.OPEN)client.send(data,{binary});});remote.on('close',(code)=>{client.close(code===1008?1008:code===1000?1000:1012,code===1008?'Workspace stopped':'Runtime disconnected');});remote.on('error',()=>{client.close(1011,'Runtime unavailable');});}catch{client.close(1011,'Runtime unavailable');}})();
});
let idleRunning=false;
setInterval(async()=>{if(idleRunning)return;idleRunning=true;try{const {rows}=await pool.query("SELECT * FROM workspaces WHERE deleted_at IS NULL AND idle_sleep AND status='running' AND last_active_at < now()-($1::int * interval '1 minute')",[Number(process.env.WORKSPACE_IDLE_MINUTES||30)]);for(const w of rows){try{const s=await m(`/workspaces/${w.id}/status`);if(s.busy||s.activeTerminals||s.activeTurns||s.hasProcesses)continue;const stopped=await m(`/workspaces/${w.id}/stop`,'POST',{reason:'idle'});if(stopped.status!=='stopped')continue;await pool.query("UPDATE workspaces SET status='stopped' WHERE id=$1",[w.id]);await audit(null,'workspace.idle_stopped',w.id);}catch{}}await pool.query('DELETE FROM user_sessions WHERE expires_at<now()');await pool.query('DELETE FROM preview_tickets WHERE expires_at<now()');}catch{}finally{idleRunning=false;}},60000).unref();
await migrate();
await app.listen({host:'0.0.0.0',port:3001});
console.log(JSON.stringify({event:'control-plane.ready',port:3001}));
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{void(async()=>{await app.close();await pool.end();process.exit(0);})();});

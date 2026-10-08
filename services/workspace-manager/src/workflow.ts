import type {FastifyInstance} from 'fastify';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
const gitScript=await readFile(new URL('./git-workflow.py',import.meta.url),'utf8');
const previewScript=await readFile(new URL('./preview-process.py',import.meta.url),'utf8');
const locked=new Set<string>();
export const isWorkflowBusy=(id:string)=>locked.has(id);
type Workspace={id:string};
type Deps<R extends Workspace>={root:string;record:(id:unknown)=>R;ensureRunning:(r:R)=>Promise<unknown>;command:(r:R,args:string[],input?:string,target?:'shell'|'agent',timeout?:number)=>Promise<{stdout:string;stderr:string;code:number}>;busy:(id:string)=>boolean;transitioning?:(id:string)=>boolean;readonly?:(id:string)=>boolean};
const refuse=(message:string,statusCode=400):never=>{throw Object.assign(new Error(message),{statusCode});};
const previewSchema=z.object({command:z.string().trim().max(4000).refine(v=>!v.includes('\0')),target:z.enum(['shell','agent']).default('shell')});
export function registerWorkflowRoutes<R extends Workspace>(app:FastifyInstance,d:Deps<R>){
 async function python(r:R,script:string,input:unknown,target:'shell'|'agent'='shell'){
  const result=await d.command(r,['python3','-c',script],JSON.stringify(input),target,120000);
  let answer:any;try{answer=JSON.parse(result.stdout);}catch{refuse('Операция рабочей среды не завершена. Обновите состояние перед повтором.',502);}
  if(!answer.ok)refuse(answer.error,answer.status||400);return answer.result;
 }
 async function mutate<T>(r:R,fn:()=>Promise<T>,checkAgent=true){
  if(d.transitioning?.(r.id))refuse('Меняется режим доступа агента. Повторите после завершения переключения.',409);
  if(locked.has(r.id)||(checkAgent&&d.busy(r.id)))refuse('Дождитесь завершения работы агента или текущей операции.',409);
  locked.add(r.id);try{await d.ensureRunning(r);if(d.transitioning?.(r.id))refuse('Меняется режим доступа агента. Повторите после завершения переключения.',409);if(checkAgent&&d.busy(r.id))refuse('Агент работает с файлами проекта.',409);return await fn();}finally{locked.delete(r.id);}
 }
 const settingsFile=(r:R)=>path.join(d.root,'manager','preview',r.id+'.json');
 async function settings(r:R,defaultTarget:'shell'|'agent'='shell'){try{return previewSchema.parse(JSON.parse(await readFile(settingsFile(r),'utf8')));}catch(e:any){if(e.code==='ENOENT')return {command:'',target:defaultTarget};throw e;}}
 async function preview(r:R,defaultTarget:'shell'|'agent'='shell'){
  const config=await settings(r,defaultTarget);const process=await python(r,previewScript,{operation:'status'},config.target);
  let suggestedCommand='';if(!config.command){try{const p=await d.command(r,['python3','-c','import json,pathlib; p=pathlib.Path("package.json"); print(json.dumps(json.loads(p.read_text()).get("scripts",{})) if p.exists() else "{}")']);const scripts=JSON.parse(p.stdout);if(typeof scripts.dev==='string')suggestedCommand=/\bnext\b/.test(scripts.dev)?'npm run dev -- --hostname 0.0.0.0 --port 3000':/\bvite\b/.test(scripts.dev)?'npm run dev -- --host 0.0.0.0 --port 3000':'npm run dev';else if(typeof scripts.start==='string')suggestedCommand='npm start';}catch{}}
  return {...config,...process,port:3000,suggestedCommand};
 }
 app.get('/workspaces/:id/changes',async(req:any)=>{const r=d.record(req.params.id);await d.ensureRunning(r);return {...await python(r,gitScript,{operation:'changes'}),busy:d.busy(r.id)||locked.has(r.id)};});
 app.get('/workspaces/:id/diff',async(req:any)=>{const r=d.record(req.params.id);await d.ensureRunning(r);return python(r,gitScript,{operation:'diff',path:z.string().min(1).max(4096).parse(req.query.path),scope:z.enum(['all','staged','working']).default('all').parse(req.query.scope)});});
 app.post('/workspaces/:id/git/action',async(req:any)=>{
  const r=d.record(req.params.id);const body=z.object({action:z.enum(['init','branch','stage','unstage','commit','push','pr']),paths:z.array(z.string().max(4096)).max(500).optional(),name:z.string().max(151).optional(),message:z.string().max(10000).optional(),title:z.string().max(250).optional(),body:z.string().max(20000).optional(),base:z.string().max(151).optional(),expectedRevision:z.string().max(100).optional()}).parse(req.body);
  return mutate(r,()=>python(r,gitScript,{...body,operation:'action'}));
 });
 app.get('/workspaces/:id/preview',async(req:any)=>{const r=d.record(req.params.id),defaultTarget=z.enum(['shell','agent']).default('shell').parse(req.query.defaultTarget);await d.ensureRunning(r);return preview(r,defaultTarget);});
 app.put('/workspaces/:id/preview',async(req:any)=>{
  const r=d.record(req.params.id),config=previewSchema.parse(req.body);
  return mutate(r,async()=>{const current=await preview(r);if(current.managed)refuse('Остановите превью перед изменением команды или среды.',409);const dest=settingsFile(r);await mkdir(path.dirname(dest),{recursive:true,mode:0o700});await writeFile(dest+'.tmp',JSON.stringify(config),{mode:0o600});await rename(dest+'.tmp',dest);return preview(r);},false);
 });
 app.post('/workspaces/:id/preview/start',async(req:any)=>{const r=d.record(req.params.id);return mutate(r,async()=>{const config=await settings(r);if(config.target==='agent'&&d.readonly?.(r.id))refuse('Среда Agent сейчас доступна только для чтения. Выберите Shell для запуска превью.',409);await python(r,previewScript,{operation:'start',command:config.command},config.target);return preview(r);},false);});
 app.post('/workspaces/:id/preview/stop',async(req:any)=>{const r=d.record(req.params.id);return mutate(r,async()=>{const config=await settings(r);await python(r,previewScript,{operation:'stop'},config.target);return preview(r);},false);});
}

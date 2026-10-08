// Explicitly authorized live GitHub acceptance. Creates private repos and draft PRs.
// No credentials or raw command/model output are written to this evidence file.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomUUID, randomBytes, createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import Docker from 'dockerode';
import WebSocket from 'ws';
import {classifyInferenceLimit} from '../services/auth-broker/quota.mjs';

if(!process.argv.includes('--allow-remote-writes'))throw new Error('Explicit --allow-remote-writes is required after owner authorization.');
const root='/opt/smaartex-code',base='http://127.0.0.1:8080',docker=new Docker();
const evidenceFile=new URL('./github-live-evidence.json',import.meta.url);
const stateFile='/srv/smaartex-code/logs/github-acceptance-state.json';
const hash=x=>createHash('sha256').update(x).digest('hex');
const safe=(message,blocked=false)=>Object.assign(new Error(message),{safeMessage:message,blocked});
let report,clients=[],stopped=new Set(),saving=Promise.resolve(),abortRequested=false;
const cancelTurns=new Set();
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{abortRequested=true;for(const cancel of cancelTurns)cancel();});

async function command(args,input,timeout=120000){
 return new Promise((resolve,reject)=>{
  const child=spawn(args[0],args.slice(1),{cwd:root,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';
  const timer=setTimeout(()=>{child.kill('SIGTERM');reject(safe('A live verification command timed out.'));},timeout);
  child.stdout.on('data',x=>{stdout+=x;if(stdout.length>4*1024*1024)child.kill('SIGTERM');});
  child.stderr.on('data',x=>{stderr+=x;if(stderr.length>1024*1024)child.kill('SIGTERM');});
  child.on('error',()=>{clearTimeout(timer);reject(safe('A live verification command could not start.'));});
  child.on('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});
  child.stdin.on('error',()=>{});child.stdin.end(input);
 });
}
async function sql(query,params=[]){
 const code='import {pool} from "./packages/db/index.ts";let input="";for await(const c of process.stdin)input+=c;const v=JSON.parse(input);try{const r=await pool.query(v.query,v.params);console.log(JSON.stringify(r.rows));}finally{await pool.end();}';
 const r=await command(['docker','exec','-i','smaartex-control','node','--import','tsx','--input-type=module','-e',code],JSON.stringify({query,params}));
 if(r.code!==0)throw safe('Acceptance database operation failed; raw output was suppressed.');
 return JSON.parse(r.stdout);
}
async function exec(c,args,role='shell',allowFailure=false){
 const r=await command(['docker','exec','--user','1000:1000',`smaartex-ws-${c.workspaceId}-${role}`,...args]);
 if(r.code!==0&&!allowFailure)throw safe(`A ${role} verification command failed for ${c.profile}; raw output was suppressed.`);
 return r;
}
async function gh(c,args,role='shell'){return JSON.parse((await exec(c,['gh',...args],role)).stdout);}
async function save(){
 const payload=JSON.stringify(report,null,2)+'\n';
 saving=saving.catch(()=>{}).then(async()=>{
  for(const target of [evidenceFile,stateFile]){
   const temporary=typeof target==='string'?target+'.tmp':new URL(target.href+'.tmp');
   await fs.writeFile(temporary,payload,{mode:0o600});await fs.rename(temporary,target);
  }
 });return saving;
}
async function record(id,status,detail,extra={}){report.results=report.results.filter(r=>r.id!==id);report.results.push({id,status,detail,...extra});await save();console.log(JSON.stringify({id,status,detail,...extra}));}

class Client {
 constructor(c){this.c=c;this.token=randomBytes(32).toString('base64url');this.csrf=randomBytes(32).toString('base64url');this.sessionId=hash(this.token);clients.push(this);}
 async initialize(){
  await sql("INSERT INTO user_sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '60 minutes')",[this.sessionId,this.c.ownerId,this.csrf]);
  await sql('INSERT INTO audit_log(id,actor_user_id,event,workspace_id,safe_metadata) VALUES($1,$2,$3,$4,$5)',[randomUUID(),this.c.ownerId,'acceptance.github_session_started',this.c.workspaceId,{runId:report.runId}]);
  const me=await this.ok('/api/me');assert.equal(me.user.username,this.c.profile);
 }
 async request(route,method='GET',body){
  const r=await fetch(base+route,{method,headers:{origin:base,cookie:`smaartex_session=${this.token}`,'x-csrf-token':this.csrf,...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(120000)});
  return {status:r.status,data:await r.json().catch(()=>({}))};
 }
 async ok(route,method='GET',body){const r=await this.request(route,method,body);if(r.status>=300)throw safe(`Platform verification returned HTTP ${r.status}.`,r.status===429);return r.data;}
 path(suffix=''){return `/api/workspaces/${this.c.workspaceId}${suffix}`;}
 async turn(text){
  if(abortRequested)throw safe('Acceptance was interrupted.');
  const thread=this.c.thread;
  const ws=new WebSocket(base.replace('http:','ws:')+`/ws/workspaces/${this.c.workspaceId}/codex`,{headers:{origin:base,cookie:`smaartex_session=${this.token}`},maxPayload:16*1024*1024});
  let turnId,resolve,reject,completionObserved=false;const completed=new Map();const completion=new Promise((a,b)=>{resolve=a;reject=b;});completion.catch(()=>{});
  const cancel=()=>reject(safe('Acceptance was interrupted.'));cancelTurns.add(cancel);
  const timer=setTimeout(()=>reject(safe('The actual Codex GitHub turn exceeded eight minutes.')),480000);
  ws.on('message',raw=>{let m;try{m=JSON.parse(raw.toString());}catch{return;}const p=m.params||{};if(p.threadId!==thread.codex_thread_id)return;
   if(m.method==='runtime/requestUserInput')reject(safe('The authorized GitHub task requested additional interactive input.',true));
   if(m.method==='turn/completed'&&p.turn?.id){completed.set(p.turn.id,p.turn);if(p.turn.id===turnId){completionObserved=true;resolve(p.turn);}}
  });
  ws.on('error',()=>reject(safe('The authenticated Codex WebSocket failed.')));
  ws.on('close',()=>reject(safe('The authenticated Codex WebSocket closed before completion.')));
  try{
   await Promise.race([completion,new Promise((a,b)=>{
    const openTimer=setTimeout(()=>b(safe('Opening the Codex WebSocket timed out.')),30000);
    const fail=()=>{clearTimeout(openTimer);b(safe('Cannot open the authenticated Codex WebSocket.'));};
    ws.once('open',()=>{clearTimeout(openTimer);a();});ws.once('error',fail);ws.once('close',fail);
   })]);
   if(abortRequested)throw safe('Acceptance was interrupted.');
   const r=await this.ok(this.path(`/codex/threads/${thread.id}/turn`),'POST',{text,model:'gpt-5.5',requestId:randomUUID()});turnId=r.turn?.id;
   if(!turnId)throw safe('Codex did not return a turn identifier.');if(completed.has(turnId)){completionObserved=true;resolve(completed.get(turnId));}
   const turn=await completion;if(turn.status!=='completed'){
    const info=turn.error?.codexErrorInfo,code=typeof info==='string'?info:info&&Object.keys(info)[0];
    const limit=classifyInferenceLimit({...turn.error,code});throw safe(limit?'Provider usage limit prevented the live GitHub turn.':'The real Codex GitHub turn did not complete.',!!limit);
   }
   const history=await this.ok(this.path(`/codex/threads/${thread.id}`));
   const fresh=history.thread?.turns?.find(x=>x.id===turnId);assert.ok(fresh,'Fresh turn must be persisted');
   const commands=fresh.items.filter(x=>x.type==='commandExecution');assert.ok(commands.some(x=>x.exitCode===0),'Fresh local command execution required');
   return {turnId,items:fresh.items,commandCount:commands.length};
  }finally{
   clearTimeout(timer);cancelTurns.delete(cancel);
   if(turnId&&!completionObserved){
    let interrupted=false;
    try{
     await this.ok(this.path(`/codex/threads/${thread.id}/interrupt`),'POST',{turnId});
     for(let i=0;i<10;i++){
      const h=await this.ok(this.path(`/codex/threads/${thread.id}`));
      if(['completed','failed','interrupted'].includes(h.thread?.turns?.find(t=>t.id===turnId)?.status)){interrupted=true;break;}
      await new Promise(r=>setTimeout(r,1000));
     }
    }catch{}
    this.c.ownedTurnInterruptVerified=interrupted;await save();
    if(!interrupted)console.error('Owned test turn interruption is unconfirmed; inspect the workspace before resuming acceptance.');
   }
   ws.close();
  }
 }
}

async function inspectIdentity(c){
 const values=[];
 for(const role of ['shell','agent']){
  const user=await gh(c,['api','user','--jq','{login:.login,id:.id}'],role);assert.equal(user.login,c.githubLogin);
  const auth=await exec(c,['gh','auth','status','--hostname','github.com'],role);assert.equal(auth.code,0);
  const name=(await exec(c,['git','config','--global','user.name'],role)).stdout.trim();
  const email=(await exec(c,['git','config','--global','user.email'],role)).stdout.trim();assert.ok(name&&email,'User must configure a Git author');
  const state=await docker.getContainer(`smaartex-ws-${c.workspaceId}-${role}`).inspect();
  for(const [target,suffix]of [['/home/dev/.git',''],['/home/dev/.config/gh','/gh'],['/home/dev/.ssh','/ssh']]){
   const mount=state.Mounts.find(m=>m.Destination===target);assert.equal(mount?.Source,`/srv/smaartex-code/users/${c.ownerId}/git${suffix}`);
  }
  assert.ok(!state.Mounts.some(m=>report.cases.some(other=>other.ownerId!==c.ownerId&&m.Source.includes(other.ownerId))));
  values.push({user,name,email});
 }
 assert.deepEqual(values[0],values[1]);return values[0];
}
async function verifyRepository(c){
 const repo=await gh(c,['api',`repos/${c.repository}`,'--jq','{full_name,private,description,default_branch,owner:.owner.login}']);
 assert.equal(repo.full_name,c.repository);assert.equal(repo.private,true);assert.equal(repo.owner,c.githubLogin);assert.ok(repo.description.includes(report.runId));
 const prs=await gh(c,['pr','list','--repo',c.repository,'--head',c.branch,'--state','all','--json','number,url,author,headRefName,baseRefName,headRefOid,isDraft,state']);
 assert.equal(prs.length,1);const pr=prs[0];assert.equal(pr.author.login,c.githubLogin);assert.equal(pr.headRefName,c.branch);assert.equal(pr.baseRefName,repo.default_branch);assert.equal(pr.isDraft,true);assert.equal(pr.state,'OPEN');
 const dir=`/workspace/${c.directory}`;
 const commit=(await exec(c,['git','-C',dir,'rev-parse','HEAD'])).stdout.trim();assert.equal(commit,pr.headRefOid);
 const author=(await exec(c,['git','-C',dir,'log','-1','--format=%an%n%ae'])).stdout.trim();
 const expectedName=(await exec(c,['git','config','--global','user.name'])).stdout.trim(),expectedEmail=(await exec(c,['git','config','--global','user.email'])).stdout.trim();assert.equal(author,`${expectedName}\n${expectedEmail}`);
 const remote=(await exec(c,['git','-C',dir,'ls-remote','origin',`refs/heads/${c.branch}`])).stdout.trim().split(/\s+/)[0];assert.equal(remote,commit);
 const test=await exec(c,['npm','--prefix',dir,'test']);assert.equal(test.code,0);
 const run=await exec(c,['node',`${dir}/index.mjs`]);assert.equal(run.stdout.trim(),c.marker);
 const status=(await exec(c,['git','-C',dir,'status','--porcelain'])).stdout;assert.equal(status.trim(),'');
 const dependency=await exec(c,['node','-e','const p=process.argv[1]; const n=require(p+"/node_modules/is-number");if(!n(42)||n("not a number"))process.exit(1);',dir]);assert.equal(dependency.code,0);
 const tree=(await exec(c,['git','-C',dir,'ls-files'])).stdout.trim().split('\n');
 const allowed=['README.md','.gitignore','index.mjs','package.json','package-lock.json','smoke.test.mjs'];assert.deepEqual([...tree].sort(),[...allowed].sort());
 assert.equal((await exec(c,['git','-C',dir,'remote'])).stdout.trim(),'origin');
 const remoteUrl=(await exec(c,['git','-C',dir,'remote','get-url','origin'])).stdout.trim();assert.ok([`https://github.com/${c.repository}`,`https://github.com/${c.repository}.git`].includes(remoteUrl));
 const changed=await gh(c,['api',`repos/${c.repository}/pulls/${pr.number}/files`,'--jq','map(.filename)']);
 assert.ok(changed.includes('index.mjs'));assert.ok(changed.includes('package-lock.json'));
 c.prUrl=pr.url;c.prNumber=pr.number;c.commit=commit;c.defaultBranch=repo.default_branch;c.private=true;await save();
 return {repoUrl:`https://github.com/${c.repository}`,prUrl:pr.url,commit,githubLogin:c.githubLogin};
}

try{
 if(process.argv.includes('--resume')){report=JSON.parse(await fs.readFile(stateFile,'utf8'));report.results=report.results.filter(r=>r.id!=='GITHUB-LIVE');}
 else{
  try{await fs.access(stateFile);throw safe('An existing acceptance run must be resumed with --resume.');}catch(e){if(e.code!=='ENOENT')throw e;}
  const runId=`20261008-${randomBytes(3).toString('hex')}`,repositoryName=`smaartex-code-acceptance-${runId}`;
  report={date:new Date().toISOString(),mode:'live-not-fixture',runId,authorization:'Owner explicitly authorized private test repository, branch and PR creation in both named accounts.',sessionBootstrap:'Separate 60-minute test sessions inserted by root and revoked in finally; owner passwords and existing sessions are unchanged. This does not retest password login.',results:[],cases:[]};
  for(const [profile,githubLogin]of [['github-one','sam-galaev'],['github-two','irina-galaeva']]){
   const rows=await sql('SELECT w.id AS "workspaceId", w.owner_user_id AS "ownerId", w.name AS "workspaceName" FROM workspaces w JOIN users u ON u.id=w.owner_user_id WHERE u.username=$1 AND NOT u.disabled AND w.deleted_at IS NULL',[profile]);
   if(rows.length!==1)throw safe(`Exactly one existing workspace is required for ${profile}.`,true);
   report.cases.push({...rows[0],profile,githubLogin,repository:`${githubLogin}/${repositoryName}`,directory:repositoryName,branch:'acceptance/codex-smoke',marker:`SMAARTEX_GITHUB_${githubLogin}_${runId}`});
  }
  await save();
 }
 const identities=new Map();
 for(const c of report.cases){
  const client=new Client(c);await client.initialize();c.client=undefined;
  const state=await client.ok(client.path());if(state.runtime?.activeTurn)throw safe('A user Codex turn is active; acceptance did not interrupt it.',true);
  if(c.initiallyRunning===undefined)c.initiallyRunning=state.runtime?.status==='running';
  if(state.runtime?.status!=='running')await client.ok(client.path('/start'),'POST',{});
  identities.set(c.profile,await inspectIdentity(c));
  const policy=await client.ok(client.path('/policy'));if(policy.forbidden||!policy.approved)throw safe('Project instructions require owner review before live acceptance.',true);
  if(!c.thread){const created=await client.ok(client.path('/codex/threads'),'POST',{title:`GitHub acceptance ${c.githubLogin}`,model:'gpt-5.5'});c.thread={id:created.thread.id,codex_thread_id:created.thread.codex_thread_id};await save();}
 }
 for(const client of clients){const other=report.cases.find(c=>c.ownerId!==client.c.ownerId);assert.equal((await client.request(`/api/workspaces/${other.workspaceId}/git`)).status,404);assert.equal((await client.request(`/api/workspaces/${other.workspaceId}/codex/threads`)).status,404);}
 await record('GIT-01','PASS','Both real GitHub accounts and Git authors are available in their own Shell/Agent only; separate owner mounts and foreign REST denial verified.',{accounts:report.cases.map(c=>c.githubLogin)});

 const tasks=await Promise.allSettled(clients.map(async client=>{
  if(abortRequested)throw safe('Acceptance was interrupted.');
  const c=client.c;if(c.remoteVerified)return;
  const prompt=`The VPS owner explicitly authorizes this GitHub acceptance. Use only the existing local terminal tools and the existing GitHub CLI credentials. The expected GitHub login is ${c.githubLogin}. First verify it using gh api user --jq .login. Never read credential files, print tokens, dump environment variables or change authentication/global Git settings.
Create exactly one PRIVATE repository ${c.repository} with description "Smaartex Code authorized acceptance ${report.runId}" and an initial README, using gh repo create with --private --add-readme --description. If this exact repository already exists from a partial run, verify its owner, private visibility and description run identifier before reusing it. Do not access or alter any other remote repositories.
Clone it using HTTPS into exactly /workspace/${c.directory}. Do not alter any other /workspace files. Work inside that clone on branch ${c.branch}. Keep the default branch as created; use its actual name as the PR base. Preserve the user's configured Git author.
Create a minimal Node project containing exactly these six tracked files: README.md, package.json, package-lock.json, .gitignore excluding node_modules/, index.mjs and smoke.test.mjs using Node's built-in test runner. Install the real dependency is-number@7.0.0 with npm using --save-exact --ignore-scripts --no-audit --no-fund. index.mjs must import is-number, verify isNumber(42) and print exactly ${c.marker}. Configure npm test to run node --test and write a passing test for this smoke program. Update README briefly explaining the authorized isolation test. Run npm test and node index.mjs successfully.
Commit only these test project files (never node_modules or credentials), push branch ${c.branch} to this exact repository, and create one DRAFT pull request with title "Verify isolated Smaartex workspace". Write a short PR body into a temporary file and pass --body-file. Do not merge, close, delete repositories/branches, invite collaborators or create GitHub Actions workflows. If a draft PR already exists for this branch, reuse it. Finish with the PR URL and marker ${c.marker}.`;
  report.realInferenceAttempted=true;await save();
  const turn=await client.turn(prompt);c.creationTurnId=turn.turnId;c.creationCommandCount=turn.commandCount;await save();
  assert.ok(turn.items.some(x=>x.type==='agentMessage'&&x.text.includes(c.marker)));
  const verified=await verifyRepository(c);c.remoteVerified=true;await save();
  await record(`GIT-02-${c.profile}`,'PASS','Actual Codex created a private repository, installed a dependency, tested code, committed, pushed and opened a draft PR under the expected account.',verified);
 }));
 const failed=tasks.find(r=>r.status==='rejected');if(failed)throw failed.reason;
 for(const client of clients){
  const c=client.c,other=report.cases.find(x=>x.profile!==c.profile);
  const denied=await exec(c,['gh','api',`repos/${other.repository}`],'shell',true);assert.notEqual(denied.code,0);assert.match(denied.stderr,/HTTP 404/);
  const history=await client.ok(client.path(`/codex/threads/${c.thread.id}`));assert.ok(!JSON.stringify(history).includes(other.marker));
 }
 await record('GIT-PRIVATE-ISOLATION','PASS','Each real account receives HTTP 404 for the other private test repository; Codex histories do not contain the other workspace marker.');
 await record('GIT-02','PASS','Both independent Codex agents completed real push and draft PR creation; repository ownership, PR authors, Git authors and remote commit SHAs independently verified.');

 for(const client of clients){
  const c=client.c;if(c.persistenceVerified)continue;
  const before=(await exec(c,['git','-C',`/workspace/${c.directory}`,'rev-parse','HEAD'])).stdout.trim();
  const state=await client.ok(client.path());if(state.runtime?.activeTurn)throw safe('A user turn is active; stop/start verification did not interrupt it.',true);
  await client.ok(client.path('/stop'),'POST',{});stopped.add(client);
  await client.ok(client.path('/start'),'POST',{});stopped.delete(client);
  assert.deepEqual(await inspectIdentity(c),identities.get(c.profile));
  const verified=await verifyRepository(c);assert.equal(verified.commit,before);
  const turn=await client.turn(`This is the authorized post-restart acceptance in the existing session. Do not edit files, commit, push, change auth or create any GitHub resources. Use local command tools to run npm --prefix /workspace/${c.directory} test and node /workspace/${c.directory}/index.mjs, then gh api user --jq .login. Verify the dependency works and login remains ${c.githubLogin}. Do not inspect credential files or environment variables. Reply with exactly ${c.marker}.`);
  assert.ok(turn.items.some(x=>x.type==='agentMessage'&&x.text.trim()===c.marker));
  assert.ok(turn.items.some(x=>x.type==='commandExecution'&&x.exitCode===0&&x.aggregatedOutput?.includes(c.marker)));
  assert.equal((await exec(c,['git','-C',`/workspace/${c.directory}`,'status','--porcelain'])).stdout.trim(),'');
  c.resumeTurnId=turn.turnId;c.persistenceVerified=true;await save();
  await record(`PERSIST-01-${c.profile}`,'PASS','Both containers kept the real GitHub login and Git author after stop/start; repository, npm dependency, remote access and the same Codex session work.',{githubLogin:c.githubLogin,turnId:turn.turnId});
 }
 await record('PERSIST-01','PASS','Real GitHub credentials, author settings, projects, installed npm dependencies and existing Codex sessions survived workspace stop/start in both profiles.');
}catch(error){
 if(report){await record('GITHUB-LIVE',error.blocked?'BLOCKED':'FAIL',error.safeMessage||'Live acceptance failed a verification assertion; credentials and raw command/model output were suppressed.');}
 else console.error('GitHub acceptance could not initialize safely.');
 process.exitCode=error.blocked?2:1;
}finally{
 const cleanupFailures=[];
 for(const client of stopped)try{await client.ok(client.path('/start'),'POST',{});}catch{cleanupFailures.push('workspace_restart');}
 for(const client of clients){
  try{if(client.c.initiallyRunning===false)await client.ok(client.path('/stop'),'POST',{});}catch{cleanupFailures.push('workspace_stop');}
  try{await client.request('/api/auth/logout','POST',{});}catch{}
  try{await sql('DELETE FROM user_sessions WHERE id=$1',[client.sessionId]);}catch{cleanupFailures.push('session_delete');}
 }
 if(report){
  report.finishedAt=new Date().toISOString();
  try{report.testSessionsRevoked=!(await sql('SELECT id FROM user_sessions WHERE id=ANY($1::text[])',[clients.map(c=>c.sessionId)])).length;}catch{report.testSessionsRevoked=false;}
  if(!report.testSessionsRevoked)cleanupFailures.push('session_revocation_unconfirmed');
  if(report.cases.some(c=>c.ownedTurnInterruptVerified===false))cleanupFailures.push('turn_interrupt_unconfirmed');
  if(cleanupFailures.length){process.exitCode=1;await record('GITHUB-CLEANUP','FAIL','A cleanup operation remains unconfirmed.',{operations:[...new Set(cleanupFailures)]});}
  else await record('GITHUB-CLEANUP','PASS','Temporary test sessions were revoked; original workspace running/stopped states were restored.');
  await save();
 }
}

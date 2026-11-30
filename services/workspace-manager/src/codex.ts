import type { ClientInfo } from '../../../packages/codex-protocol/generated/ClientInfo.ts';
import type { InitializeResponse } from '../../../packages/codex-protocol/generated/InitializeResponse.ts';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import type { WebSocket } from 'ws';
import {randomUUID} from 'node:crypto';
import type {SavedPlan} from '../../../packages/shared/workflow.ts';
import type {ThreadTokenUsageUpdatedNotification} from '../../../packages/codex-protocol/generated/ThreadTokenUsageUpdatedNotification.ts';
import {isContextUsage,measureContextUsage,type ContextUsage} from '../../../packages/shared/context-usage.ts';
import {SUBAGENT_DEVELOPER_INSTRUCTIONS} from '../../../packages/shared/workflow.ts';
import {managedCodexConfigBootstrap} from './runtime-codex-config.ts';
import {createRuntimeDiagnostics} from './runtime-diagnostics.ts';

const runtimeDiagnostics=createRuntimeDiagnostics();

const prohibited = ['apps','plugins','plugin_sharing','remote_plugin','memories','hooks','browser_use','browser_use_external','browser_use_full_cdp_access','in_app_browser','computer_use','goals','image_generation','skill_search','skill_mcp_dependency_install','tool_suggest','recommended_plugins','enable_mcp_apps','chronicle','external_agent_memory_import','workspace_dependencies','standalone_web_search','artifact','realtime_conversation'];

export class CodexBridge {
  docker: Docker;
  container: Docker.Container;
  onThread: (id:string)=>Promise<void>;
  onPlan: (id:string,plan:SavedPlan)=>Promise<void>;
  stream: any;
  sequence=0;
  nextId=1;
  busy=false;
  activeTurns=new Set<string>();
  activeChildren=new Set<string>();
  turnThreads=new Map<string,string>();
  // Native turn/start can acknowledge an ID before app-server accepts turn/interrupt.
  awaitingStart=new Map<string,{threadId:string;ready:Promise<boolean>;finish:(observed?:boolean)=>void}>();
  turnOutcomes=new Map<string,{threadId:string;status:'completed'|'interrupted'|'failed';error:any}>();
  childParents=new Map<string,string>();
  plans=new Map<string,SavedPlan>();
  contextUsage=new Map<string,ContextUsage>();
  onContextUsage: (id:string,usage:ContextUsage|null)=>Promise<void>;
  epoch=randomUUID();
  version="";
  workspaceId="";
  ready=false;
  closed=false;
  peers=new Set<WebSocket>();
  pending=new Map<number,{resolve:(x:any)=>void,reject:(e:Error)=>void,timer:NodeJS.Timeout}>();
  events: any[]=[];
  questions=new Map<string,any>();
  // Native thread/start has no rollout file until the first turn. Keep the actual
  // native response for that short interval; resuming it would incorrectly fail.
  freshThreads=new Map<string,any>();
  constructor(docker:Docker, container:Docker.Container,onThread:(id:string)=>Promise<void>,onPlan:(id:string,plan:SavedPlan)=>Promise<void>=async()=>{},savedPlans:{[id:string]:SavedPlan}={},context:{saved?:{[id:string]:ContextUsage};onUpdate?:(id:string,usage:ContextUsage|null)=>Promise<void>}={},workspaceId='') {
    this.docker=docker; this.container=container; this.onThread=onThread;this.onPlan=onPlan;this.workspaceId=workspaceId;
    this.plans=new Map(Object.entries(savedPlans));
    this.contextUsage=new Map(Object.entries(context.saved||{}).filter(([,usage])=>isContextUsage(usage)));
    this.onContextUsage=context.onUpdate|| (async()=>{});
  }
  async start(allowInstructions:boolean) {
    if(this.closed)throw new Error('Codex process disconnected');
    const args=['codex','app-server','--strict-config','--listen','stdio://'];
    if(allowInstructions) args.push('-c','project_doc_max_bytes=32768');
    // Image configs stay authoritative for the pinned Codex version and all
    // other policy. Add only the fixed runtime proxy variables for commands.
    const bootstrap=managedCodexConfigBootstrap();
    const exec=await this.container.exec({Cmd:['sh','-ec','node -e "$1"; shift; exec "$@"','smaartex-runtime-config',bootstrap,...args],AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:false,User:'1000:1000',WorkingDir:'/workspace',Env:['PATH=/home/dev/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin']});
    if(this.closed)throw new Error('Codex process disconnected');
    this.stream=await exec.start({hijack:true,stdin:true});
    if(this.closed){this.stream.destroy();throw new Error('Codex process disconnected');}
    const out=new PassThrough(), err=new PassThrough();
    out.setEncoding('utf8');
    this.docker.modem.demuxStream(this.stream,out,err);
    // stderr can include private input/config: discard; diagnostics are structured RPC only.
    err.resume();
    let buffer='';
    out.on('data',(chunk)=>{
      buffer+=chunk;
      if(buffer.length>16*1024*1024) {this.close();return;}
      let at;
      while((at=buffer.indexOf('\n'))>=0) {
        const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
        try{this.receive(JSON.parse(line));}catch{this.close();}
      }
    });
    this.stream.on('error',()=>this.close());
    this.stream.on('end',()=>this.close());
    this.stream.on('close',()=>this.close());
    const clientInfo:ClientInfo={name:'smaartex-code',title:'Smaartex Code',version:'1.0.0'};
    const initialized:InitializeResponse=await this.call('initialize',{clientInfo,capabilities:{experimentalApi:true}});
    if(initialized.codexHome!=='/home/dev/.codex'||initialized.platformOs!=='linux')throw new Error('Privacy policy violation: unexpected Codex home or platform');
    this.stream.write(JSON.stringify({method:'initialized'})+'\n');
    await this.audit();
    if(this.closed)throw new Error('Codex process disconnected');
    this.ready=true;
  }
  receive(message:any) {
    if(this.closed)return;
    if(message.id!==undefined && !message.method) {
      const waiter=this.pending.get(message.id);
      if(waiter){clearTimeout(waiter.timer);this.pending.delete(message.id);message.error?waiter.reject(new Error(message.error.message||'Codex request failed')):waiter.resolve(message.result);}
      return;
    }
    if(message.id!==undefined) {
      if(message.method==='item/tool/requestUserInput') {
        if(typeof message.params?.threadId!=='string'||typeof message.params?.turnId!=='string'){
          this.stream.write(JSON.stringify({id:message.id,error:{code:-32602,message:'Question has no session context'}})+'\n');return;
        }
        const requestId=`${this.epoch}:${message.id}`;
        this.questions.set(requestId,message);
        const event={sequence:++this.sequence,method:'runtime/requestUserInput',params:{...message.params,requestId,rootThreadId:this.rootThread(message.params.threadId)}};
        this.events.push(event);if(this.events.length>1000)this.events.shift();
        for(const peer of this.peers)if(peer.readyState===1)peer.send(JSON.stringify(event));
        return;
      }
      // Account login, dynamic tools, elicitation and approvals are never browser-delegated.
      this.stream.write(JSON.stringify({id:message.id,error:{code:-32601,message:'Server requests prohibited by runtime policy'}})+'\n');
      return;
    }
    if(message.method==='turn/started'||message.method==='turn/completed'){
      const turnId=message.params?.turn?.id;
      const receipt=this.awaitingStart.get(turnId);
      if(receipt&&receipt.threadId===message.params?.threadId)receipt.finish();
    }
    if(message.method==='turn/started') {const id=message.params?.turn?.id||message.params?.threadId;this.activeTurns.add(id);if(message.params?.threadId)this.turnThreads.set(id,message.params.threadId);this.busy=true;if(message.params?.threadId)this.freshThreads.delete(message.params.threadId);}
    if(message.method==='turn/completed') {
      const id=message.params?.turn?.id||message.params?.threadId;this.activeTurns.delete(id);this.turnThreads.delete(id);this.busy=this.activeTurns.size>0||this.activeChildren.size>0;
      const turn=message.params?.turn;
      if(turn?.id&&message.params?.threadId&&['completed','interrupted','failed'].includes(turn.status)){
        this.turnOutcomes.set(turn.id,{threadId:message.params.threadId,status:turn.status,error:turn.error??null});
        if(this.turnOutcomes.size>200)this.turnOutcomes.delete(this.turnOutcomes.keys().next().value!);
      }
      for(const [requestId,question] of this.questions)if(question.params.threadId===message.params?.threadId&&question.params.turnId===id)this.questions.delete(requestId);
      this.events=this.events.filter(x=>x.method!=='runtime/requestUserInput'||this.questions.has(x.params.requestId));
    }
    const item=message.params?.item;
    if((message.method==='item/started'||message.method==='item/completed')&&item?.type==='subAgentActivity'){
      if(item.kind==='started'){this.activeChildren.add(item.agentThreadId);if(message.params?.threadId)this.childParents.set(item.agentThreadId,message.params.threadId);}
      if(item.kind==='completed'||item.kind==='interrupted'){
        this.activeChildren.delete(item.agentThreadId);
        for(const [id,question] of this.questions)if(question.params.threadId===item.agentThreadId)this.questions.delete(id);
        this.events=this.events.filter(event=>event.method!=='runtime/requestUserInput'||this.questions.has(event.params.requestId));
      }
      this.busy=this.activeTurns.size>0||this.activeChildren.size>0;
    }
    if(message.method==='thread/started' && message.params?.thread?.id) void this.onThread(message.params.thread.id).catch(()=>this.close());
    const threadId=message.params?.threadId;
    if(message.method==='thread/tokenUsage/updated'){
      const params=message.params as ThreadTokenUsageUpdatedNotification;
      if(typeof params?.threadId!=='string'||!params.threadId)return;
      const usage=measureContextUsage(params.tokenUsage,params.turnId,this.contextUsage.get(params.threadId));
      if(!usage)return;
      this.contextUsage.set(params.threadId,usage);
      void this.onContextUsage(params.threadId,usage).catch(()=>this.close());
      const event={sequence:++this.sequence,method:'runtime/contextUsageUpdated',params:{threadId:params.threadId,rootThreadId:this.rootThread(params.threadId),contextUsage:usage}};
      this.events.push(event);if(this.events.length>1000)this.events.shift();
      for(const peer of this.peers)if(peer.readyState===1)peer.send(JSON.stringify(event));
      return;
    }
    const proposedPlan=item?.type==='agentMessage'&&typeof item.text==='string'?item.text.match(/<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>/)?.[1]:undefined;
    if(threadId&&(message.method==='turn/plan/updated'||message.method==='item/completed'&&(item?.type==='plan'||proposedPlan!==undefined))){
      const current=this.plans.get(threadId)||{last_plan:null,plan:[],plan_explanation:null};
      const next=message.method==='turn/plan/updated'
        ?{...current,plan:(message.params.plan||[]).slice(0,100),plan_explanation:message.params.explanation||null}
        :{...current,last_plan:String(proposedPlan??item.text??'').slice(0,100000)};
      this.plans.set(threadId,next);void this.onPlan(threadId,next).catch(()=>this.close());
    }
    // Account/config/analytics notifications are not a browser-facing channel.
    if(!/^(thread\/|turn\/|item\/|error$)/.test(message.method||''))return;
    const event={sequence:++this.sequence,method:message.method,params:threadId?{...message.params,rootThreadId:this.rootThread(threadId)}:message.params};
    this.events.push(event);if(this.events.length>1000)this.events.shift();
    const json=JSON.stringify(event);
    for(const peer of this.peers)if(peer.readyState===1)peer.send(json);
    if(message.method==='turn/started'||message.method==='turn/completed'||item?.type==='subAgentActivity'){
      const activity={sequence:++this.sequence,method:'runtime/activity',params:{busy:this.busy,threadId:threadId?this.rootThread(threadId):undefined}};
      this.events.push(activity);if(this.events.length>1000)this.events.shift();
      for(const peer of this.peers)if(peer.readyState===1)peer.send(JSON.stringify(activity));
    }
  }
  async call(method:string,params:any):Promise<any> {
    if(this.closed) return Promise.reject(new Error('Codex process disconnected'));
    if(method==='turn/interrupt'){
      const receipt=this.awaitingStart.get(params.turnId);
      if(receipt&&receipt.threadId===params.threadId){
        const observed=await receipt.ready;
        if(!observed)throw new Error('Codex turn start notification timeout');
        if(this.closed)throw new Error('Codex process disconnected');
      }
    }
    if(method==='thread/resume') {
      let cursor: string|undefined;
      do {
        const loaded=await this.call('thread/loaded/list',{limit:100,...(cursor?{cursor}:{})});
        if(loaded.data?.includes(params.threadId))return this.freshThreads.get(params.threadId)||await this.call('thread/read',{threadId:params.threadId,includeTurns:true});
        cursor=loaded.nextCursor||undefined;
      }while(cursor);
    }
    if(method==='thread/read'&&this.freshThreads.has(params.threadId))return {thread:this.freshThreads.get(params.threadId).thread};
    const id=this.nextId++;
    const rpcStartedAt=Date.now();runtimeDiagnostics.emit(this.workspaceId,method,'codex_rpc','phase_started');
    let result:any;
    try{result=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('Codex RPC timeout'));},60000);
      this.pending.set(id,{resolve,reject,timer});
      try { this.stream.write(JSON.stringify({id,method,params})+'\n'); }
      catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    }).catch(async(error:any)=>{
      // A never-used native thread has no rollout. Recreate only a recorded
      // empty thread after a mode/container change, retaining its public ID in
      // control-plane metadata. Never replace a session with real history.
      if(method==='thread/resume'&&this.freshThreads.has(params.threadId)&&/no rollout found|rollout.*not found|thread not loaded:|thread not found:|thread [0-9a-f-]{36} not found/i.test(error.message||'')){
        const {threadId,...options}=params;const replacement=await this.call('thread/start',options);this.freshThreads.delete(threadId);await this.forgetContextUsage(threadId);return {...replacement,replacedThreadId:threadId};
      }
      throw error;
    });
    runtimeDiagnostics.emit(this.workspaceId,method,'codex_rpc','phase_finished',{durationMs:Date.now()-rpcStartedAt});
    }catch(error){runtimeDiagnostics.emit(this.workspaceId,method,'codex_rpc','phase_failed',{durationMs:Date.now()-rpcStartedAt,errorCategory:error instanceof Error?error.name:'Error'});throw error;}
    if(method==='thread/start'&&result.thread?.id)this.freshThreads.set(result.thread.id,result);
    if(method==='turn/start'){
      this.freshThreads.delete(params.threadId);
      const turnId=result.turn?.id;
      if(!this.closed&&turnId&&!this.activeTurns.has(turnId)&&!this.turnOutcomes.has(turnId)&&!this.awaitingStart.has(turnId)){
        let release!:(observed:boolean)=>void;
        const ready=new Promise<boolean>(resolve=>{release=resolve;});
        const finish=(observed=true)=>{
          clearTimeout(timer);
          this.awaitingStart.delete(turnId);
          release(observed);
        };
        // A lost start event must not hold the workspace RPC queue indefinitely.
        const timer=setTimeout(()=>finish(false),60000);
        timer.unref();
        this.awaitingStart.set(turnId,{threadId:params.threadId,ready,finish});
      }
    }
    if(method==='thread/archive'){this.freshThreads.delete(params.threadId);await this.forgetContextUsage(params.threadId);}
    return result;
  }
  async audit() {
    const effective=await this.call('config/read',{cwd:'/workspace',includeLayers:false});
    const config=effective.config;
    if(config?.model_context_window!==500000||config?.model_auto_compact_token_limit!==400000)throw new Error('Privacy policy violation: context limits differ from managed policy');
    if(!config || !['live','cached'].includes(config.web_search) || config.memories?.use_memories!==false || config.memories?.generate_memories!==false)throw new Error('Privacy policy violation: effective memory/search configuration');
    // Model metadata can enable V2 agents even with both multi-agent features off.
    // app-server's HostSkillProvider also bypasses skip_host_skill_discovery.
    if(config.agents?.enabled!==true || config.agents?.max_concurrent_threads_per_session!==4 || config.agents?.max_depth!==1 || config.skills?.include_instructions!==false || config.skills?.bundled?.enabled!==false)throw new Error('Privacy policy violation: effective agent/skill configuration');
    for(const name of prohibited)if(config.features?.[name]!==false)throw new Error('Privacy policy violation: unsupported feature '+name);
    if(config.features?.skip_host_skill_discovery!==true)throw new Error('Privacy policy violation: host skills');
    if(Object.keys(config.mcp_servers||{}).length)throw new Error('Privacy policy violation: MCP configuration');
    const mcp=await this.call('mcpServerStatus/list',{});
    if(!Array.isArray(mcp.data)||mcp.data.length)throw new Error('Privacy policy violation: active or unknown MCP server');
    const skills=await this.call('skills/list',{cwds:['/workspace'],forceReload:true});
    if(!Array.isArray(skills.data)||skills.data.length!==1||skills.data.some((entry:any)=>entry.cwd!=='/workspace'||!Array.isArray(entry.skills)||!Array.isArray(entry.errors)||entry.errors.length||entry.skills.some((skill:any)=>skill.enabled!==false)))throw new Error('Privacy policy violation: active or unknown skill registration');
    const requirements=await this.call('configRequirements/read',{});
    if(!requirements.requirements)throw new Error('Privacy policy violation: missing enforced requirements');
    const enforced=requirements.requirements;
    if(enforced.allowBrowserAndComputerUse!==false||enforced.allowAppshots!==false||enforced.allowRemoteControl!==false||enforced.modelProvider!=='smaartex_chatgpt'||!enforced.allowedWebSearchModes?.includes('live'))throw new Error('Privacy policy violation: enforced capabilities');
    const effectiveFeatures=await this.call('experimentalFeature/list',{limit:300});
    for(const name of prohibited){if(enforced.featureRequirements?.[name]!==false)throw new Error('Privacy policy violation: unmanaged feature '+name);const observed=effectiveFeatures.data?.find((x:any)=>x.name===name);if(!observed||observed.enabled!==false)throw new Error('Privacy policy violation: active or unknown feature '+name);}
    if(config.features?.multi_agent!==true||enforced.featureRequirements?.multi_agent!==true||effectiveFeatures.data?.find((x:any)=>x.name==='multi_agent')?.enabled!==true)throw new Error('Runtime capability unavailable: multi_agent');
    const agentV2=config.features?.multi_agent_v2;
    if(agentV2?.enabled!==true||agentV2?.max_concurrent_threads_per_session!==4||agentV2?.wait_agent_enabled!==true||agentV2?.expose_spawn_agent_model_overrides!==true||agentV2?.subagent_developer_instructions!==SUBAGENT_DEVELOPER_INSTRUCTIONS||enforced.featureRequirements?.multi_agent_v2!==true||effectiveFeatures.data?.find((x:any)=>x.name==='multi_agent_v2')?.enabled!==true)throw new Error('Runtime capability unavailable: fixed Luna child instructions');
    for(const name of ['code_mode','code_mode_host','code_mode_only'])if(config.features?.[name]!==true||enforced.featureRequirements?.[name]!==true||effectiveFeatures.data?.find((x:any)=>x.name===name)?.enabled!==true)throw new Error('Runtime capability unavailable: '+name);
    if(config.features?.default_mode_request_user_input!==true||enforced.featureRequirements?.default_mode_request_user_input!==true||effectiveFeatures.data?.find((x:any)=>x.name==='default_mode_request_user_input')?.enabled!==true)throw new Error('Runtime capability unavailable: question tools');
    if(effectiveFeatures.data?.find((x:any)=>x.name==='skip_host_skill_discovery')?.enabled!==true)throw new Error('Privacy policy violation: skill discovery active');
    return {verified:true,forbiddenFeatures:prohibited.length,mcpServers:0,enabledSkills:0};
  }
  rootThread(threadId:string) {
    const seen=new Set<string>();let current=threadId;
    while(this.childParents.has(current)&&!seen.has(current)){seen.add(current);current=this.childParents.get(current)!;}
    return current;
  }
  snapshot(threadId:string) {
    const plan=this.plans.get(threadId)||{last_plan:null,plan:[],plan_explanation:null};
    const pendingQuestions=[...this.questions.entries()].filter(([,q])=>this.rootThread(q.params.threadId)===threadId).map(([requestId,q])=>({requestId,...q.params,rootThreadId:threadId}));
    const activeTurn=[...this.turnThreads.entries()].find(([,id])=>id===threadId)?.[0]||null;
    return {...plan,activeTurn,pendingQuestions,contextUsage:this.contextUsage.get(threadId)||null};
  }
  async forgetContextUsage(threadId:string) {
    this.contextUsage.delete(threadId);
    this.events=this.events.filter(event=>!(event.method==='runtime/contextUsageUpdated'&&event.params.threadId===threadId));
    await this.onContextUsage(threadId,null);
  }
  reconcileTurns(threadId:string,turns:any[]) {
    // Native thread/read hydrates persisted rollout history. Its tail can still
    // look interrupted while the live turn runs or its completion is flushing.
    // Override only status/error witnessed in this runtime, never infer success.
    return turns.map(turn=>{
      if(this.turnThreads.get(turn.id)===threadId)return {...turn,status:'inProgress',error:null};
      const outcome=this.turnOutcomes.get(turn.id);
      return outcome?.threadId===threadId?{...turn,status:outcome.status,error:outcome.error}:turn;
    });
  }
  respond(threadId:string,requestId:string,answers:any) {
    const request=this.questions.get(requestId);
    if(!request||this.rootThread(request.params.threadId)!==threadId)throw Object.assign(new Error('Pending question not found in this session'),{statusCode:404});
    const safe:any={};
    for(const question of request.params.questions||[]){const answer=answers?.[question.id]?.answers;if(!Array.isArray(answer)||answer.length>10||answer.some((x:any)=>typeof x!=='string'||x.length>10000))throw new Error('Invalid question answer');safe[question.id]={answers:answer};}
    this.questions.delete(requestId);this.events=this.events.filter(x=>!(x.method==='runtime/requestUserInput'&&x.params.requestId===requestId));this.stream.write(JSON.stringify({id:request.id,result:{answers:safe}})+'\n');
    const event={sequence:++this.sequence,method:'runtime/questionResolved',params:{threadId,requestId}};
    this.events.push(event);if(this.events.length>1000)this.events.shift();
    for(const peer of this.peers)if(peer.readyState===1)peer.send(JSON.stringify(event));
    return {answered:true};
  }
  attach(peer:WebSocket,after=0) {
    this.peers.add(peer);
    const ids=new Set([...this.plans.keys(),...this.contextUsage.keys(),...this.turnThreads.values(),...[...this.questions.values()].map(q=>this.rootThread(q.params.threadId))]);
    const threads=Object.fromEntries([...ids].map(id=>[id,this.snapshot(id)]));
    peer.send(JSON.stringify({sequence:this.sequence,method:'runtime/connected',params:{busy:this.busy,epoch:this.epoch,threads}}));
    if(after>this.sequence)after=0;
    for(const event of this.events)if(event.sequence>after)peer.send(JSON.stringify(event));
    peer.on('close',()=>this.peers.delete(peer));
    peer.on('message',(raw)=>{try{const x=JSON.parse(raw.toString());if(x.type==='replay'&&Number.isSafeInteger(x.after))for(const e of this.events)if(e.sequence>x.after)peer.send(JSON.stringify(e));}catch{peer.close(1008);}});
  }
  close(code=1012,reason='Codex process restarted') {
    if(this.closed)return;this.closed=true;this.ready=false;this.busy=false;this.activeTurns.clear();this.activeChildren.clear();this.turnThreads.clear();this.turnOutcomes.clear();this.questions.clear();
    for(const receipt of this.awaitingStart.values())receipt.finish();
    this.stream?.destroy();
    for(const waiter of this.pending.values()){clearTimeout(waiter.timer);waiter.reject(new Error('Codex process disconnected'));}this.pending.clear();
    for(const peer of this.peers)peer.close(code,reason);this.peers.clear();
  }
}

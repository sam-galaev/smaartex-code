import {randomUUID} from 'node:crypto';
import {BROWSER_JOB_LIMITS,BrowserGatewayError,validateBrowserRequest,safeJobPublicUrl} from './protocol.mjs';

const safeCode=value=>typeof value==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(value)?value:'BrowserJobFailed';

/** One global browser worker, bounded FIFO, and at most one waiting job per workspace. */
export class BrowserJobQueue{
  #run;#saveArtifact;#readArtifact;#persist;#now;#maxConcurrency;#maxQueue;#maxQueuedPerWorkspace;
  #pending=[];#jobs=new Map();#active=0;#draining=false;#closed=false;#activeRuns=new Set();#controllers=new Map();
  constructor({run,saveArtifact,readArtifact,persist=async()=>{},initialJobs=[],now=()=>Date.now(),maxConcurrency=BROWSER_JOB_LIMITS.globalConcurrency,maxQueue=BROWSER_JOB_LIMITS.globalQueue,maxQueuedPerWorkspace=BROWSER_JOB_LIMITS.queuedPerWorkspace}){
    if(typeof run!=='function'||typeof saveArtifact!=='function'||typeof readArtifact!=='function')throw new TypeError('BrowserJobQueue requires runner and artifact-store functions');
    this.#run=run;this.#saveArtifact=saveArtifact;this.#readArtifact=readArtifact;this.#persist=persist;this.#now=now;
    this.#maxConcurrency=maxConcurrency;this.#maxQueue=maxQueue;this.#maxQueuedPerWorkspace=maxQueuedPerWorkspace;
    for(const saved of initialJobs){
      const expiresAt=Date.parse(saved.expiresAt);
      if(!saved||!Number.isFinite(expiresAt)||expiresAt<=this.#now()||!/^([0-9a-f-]{36})$/i.test(saved.id)||!/^([0-9a-f-]{36})$/i.test(saved.workspaceId)||!['shell','agent'].includes(saved.role))continue;
      this.#jobs.set(saved.id,{...saved,expiresAt,request:null});
    }
  }
  async enqueue({workspaceId,role,request}){
    if(this.#closed)throw new BrowserGatewayError('BrowserServiceUnavailable',503);
    this.#prune();
    if(!/^[0-9a-f-]{36}$/i.test(workspaceId)||!['shell','agent'].includes(role))throw new BrowserGatewayError('InvalidIdentity');
    const normalized=validateBrowserRequest(request);
    if(this.#pending.filter(job=>job.workspaceId===workspaceId).length>=this.#maxQueuedPerWorkspace)throw new BrowserGatewayError('WorkspaceQueueFull',429);
    if(this.#pending.length>=this.#maxQueue)throw new BrowserGatewayError('BrowserQueueFull',429);
    const now=this.#now(),job={id:randomUUID(),workspaceId,role,status:'queued',createdAt:new Date(now).toISOString(),updatedAt:new Date(now).toISOString(),expiresAt:now+BROWSER_JOB_LIMITS.artifactTtlMs,request:normalized,sourceHostname:normalized.hostname,summary:null,errorCode:null,artifactAvailable:false};
    // Reserve the FIFO slot synchronously. Other admissions may finish their
    // writes first, but the worker can only consume a durably admitted head.
    this.#pending.push(job);
    job.admission = Promise.resolve().then(() => this.#persist(this.#public(job)));
    try {
      await job.admission;
    } catch (error) {
      const index = this.#pending.indexOf(job);
      if (index >= 0) this.#pending.splice(index, 1);
      throw error;
    } finally {
      delete job.admission;
      this.#schedule();
    }
    if (this.#closed) throw new BrowserGatewayError('BrowserServiceUnavailable', 503);
    this.#jobs.set(job.id, job);
    return this.#public(job);
  }
  #public(job){return {id:job.id,workspaceId:job.workspaceId,role:job.role,status:job.status,createdAt:job.createdAt,updatedAt:job.updatedAt,expiresAt:new Date(job.expiresAt).toISOString(),sourceHostname:job.sourceHostname,summary:job.summary,errorCode:job.errorCode,artifactAvailable:job.artifactAvailable};}
  #prune(){for(const [id,job] of this.#jobs)if(job.expiresAt<=this.#now())this.#jobs.delete(id);}
  #schedule(){if(this.#draining)return;this.#draining=true;queueMicrotask(()=>void this.#drain());}
  async #set(job,patch){Object.assign(job,patch,{updatedAt:new Date(this.#now()).toISOString()});await this.#persist(this.#public(job));}
  async #drain(){
    try{
      while(!this.#closed&&this.#active<this.#maxConcurrency&&this.#pending.length&&!this.#pending[0].admission){
        const job=this.#pending.shift();this.#active+=1;
        const run=this.#execute(job).finally(()=>{this.#active-=1;this.#activeRuns.delete(run);this.#schedule();});
        this.#activeRuns.add(run);
      }
    }finally{this.#draining=false;if(!this.#closed&&this.#active<this.#maxConcurrency&&this.#pending.length&&!this.#pending[0].admission)this.#schedule();}
  }
  async #execute(job){
    const controller=new AbortController();this.#controllers.set(job.id,controller);
    try{
      await this.#set(job,{status:'running'});
      controller.signal.throwIfAborted();
      const result=await this.#run({workspaceId:job.workspaceId,role:job.role,jobId:job.id,request:job.request,signal:controller.signal});
      controller.signal.throwIfAborted();
      if(!result||!result.artifact||typeof result.artifact!=='object')throw new BrowserGatewayError('InvalidWorkerOutput',502);
      const artifactBytes=Buffer.byteLength(JSON.stringify(result.artifact));
      if(artifactBytes>BROWSER_JOB_LIMITS.artifactBytes)throw new BrowserGatewayError('ArtifactTooLarge',502);
      await this.#saveArtifact(job.workspaceId,job.id,result.artifact,job.expiresAt);
      const completed = {...job, status:'completed', updatedAt:new Date(this.#now()).toISOString(), summary:result.summary||null, artifactAvailable:true};
      await this.#persist(this.#public(completed));
      Object.assign(job, completed);
    }catch(error){
      await this.#set(job,{status:'failed',errorCode:safeCode(error?.code)}).catch(()=>{});
    }finally{job.request=null;this.#controllers.delete(job.id);}
  }
  get(workspaceId,jobId,role){const job=this.#jobs.get(jobId);if(!job||job.workspaceId!==workspaceId||(role&&job.role!==role)||job.expiresAt<=this.#now())throw new BrowserGatewayError('BrowserJobNotFound',404);return this.#public(job);}
  async artifact(workspaceId,jobId,role){const job=this.#jobs.get(jobId);if(!job||job.workspaceId!==workspaceId||(role&&job.role!==role)||job.expiresAt<=this.#now()||job.status!=='completed')throw new BrowserGatewayError('BrowserArtifactNotFound',404);return this.#readArtifact(workspaceId,jobId);}
  list(workspaceId,role){this.#prune();return [...this.#jobs.values()].filter(job=>job.workspaceId===workspaceId&&(!role||job.role===role)).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(job=>this.#public(job));}
  async close(){
    this.#closed=true;
    const pending=this.#pending.splice(0);
    for(const controller of this.#controllers.values())controller.abort(new BrowserGatewayError('BrowserServiceRestarted',503));
    await Promise.allSettled(pending.map(async job => {
      await job.admission;
      job.request = null;
      await this.#set(job,{status:'failed',errorCode:'BrowserServiceRestarted'});
    }));
    await Promise.allSettled([...this.#activeRuns]);
  }
  get activeCount(){return this.#active;}
  get queuedCount(){return this.#pending.length;}
}

export function jobRequestMetadata(request){return {source:safeJobPublicUrl(request.url),waitMs:request.waitMs,scrollSteps:request.scrollSteps,clickCount:request.clickLinks.length};}

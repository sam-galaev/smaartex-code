import {Transform} from 'node:stream';

const usageCodes=new Set(['usage_limit','usage_limit_exceeded','usage_limit_reached','insufficient_quota','organization_usage_limit_exceeded','workspace_member_usage_limit_reached','usagelimitexceeded']);
const rateCodes=new Set(['rate_limit','rate_limit_exceeded','rate_limit_reached','ratelimitexceeded']);
const maxCooldown=24*60*60*1000;
function timestamp(value){
  if(typeof value==='number'||typeof value==='string'&&/^\d+(?:\.\d+)?$/.test(value)){
    const n=Number(value);return Number.isFinite(n)&&n>0?(n<1e12?n*1000:n):NaN;
  }
  return typeof value==='string'?Date.parse(value):NaN;
}

// Call only with an explicit provider error envelope, never assistant text.
// The returned object contains no upstream message, payload or credentials.
export function classifyInferenceLimit(error,{now=Date.now(),retryAfter}={}){
  if(!error||typeof error!=='object'||Array.isArray(error))return null;
  const codes=[error.code,error.type].filter(x=>typeof x==='string').map(x=>x.toLowerCase());
  const message=typeof error.message==='string'?error.message.slice(0,65536):'';
  let status;
  if(codes.some(x=>usageCodes.has(x)))status='usage_limit';
  else if(codes.some(x=>rateCodes.has(x)))status='rate_limited';
  else if(/\b(?:usage[\s_-]+limit|insufficient[\s_-]+quota|quota[\s_-]+(?:exceeded|exhausted|reached|depleted)|(?:exceeded|exhausted)[\s_-]+(?:your[\s_-]+)?(?:current[\s_-]+)?quota)\b/i.test(message))status='usage_limit';
  else if(/\brate[\s_-]+limit(?:ed|ing)?\b/i.test(message))status='rate_limited';
  if(!status)return null;
  const deadlines=['reset_at','resets_at','reset_time'].map(key=>timestamp(error[key])).filter(Number.isFinite);
  for(const retry of [retryAfter,error.retry_after,error.retry_after_seconds]){
    if(retry===undefined||retry===null||retry==='')continue;
    const numeric=typeof retry==='number'||typeof retry==='string'&&/^\d+(?:\.\d+)?$/.test(retry);
    const value=numeric?now+Number(retry)*1000:typeof retry==='string'?Date.parse(retry):NaN;
    if(Number.isFinite(value))deadlines.push(value);
  }
  const deadline=deadlines.length?Math.max(...deadlines):now+(status==='usage_limit'?300000:60000);
  return {status,error:status==='usage_limit'?'chatgpt_usage_limit':'chatgpt_rate_limit',retryAt:new Date(now+Math.max(1000,Math.min(maxCooldown,deadline-now))).toISOString()};
}

// Credential health and inference capacity have independent lifetimes. A
// refresh or models request must never clear this state. Revision matching
// prevents a slow successful request from erasing a newer concurrent limit.
export class InferenceLimitState {
  constructor({now=Date.now}={}){this.now=now;this.active=null;this.revision=0;}
  snapshot(){if(this.active&&Date.parse(this.active.retryAt)<=this.now())this.clear();return this.active?{...this.active}:null;}
  note(limit){
    if(!limit)return;
    const old=this.snapshot();this.revision++;
    const preferred=old?.status==='usage_limit'&&limit.status==='rate_limited'?old:limit;
    this.active={...preferred,retryAt:new Date(Math.max(Date.parse(old?.retryAt)||0,Date.parse(limit.retryAt))).toISOString()};
  }
  completed(startRevision){if(this.revision===startRevision)this.clear();}
  clear(){this.active=null;this.revision++;}
}

// Observe bounded SSE frames while forwarding the original Buffer unchanged.
// Oversized frames are discarded by the observer until the next blank line;
// bytes are still delivered and a following normal-size event is inspected.
export class QuotaSseObserver extends Transform {
  constructor({onLimit=()=>{},onCompleted=()=>{},now=Date.now,maxEventBytes=65536}={}){
    super();this.onLimit=onLimit;this.onCompleted=onCompleted;this.now=now;
    this.maxEventBytes=Math.max(1,Math.min(1024*1024,maxEventBytes));this.resetEvent();
  }
  resetEvent(){this.eventName='';this.data=[];this.eventBytes=0;this.dropped=false;this.lineParts=[];this.lineLength=0;this.lineLastByte=0;}
  inspect(chunk){
    let offset=0;
    while(offset<chunk.length){
      const newline=chunk.indexOf(10,offset),end=newline<0?chunk.length:newline;
      const part=chunk.subarray(offset,end);this.lineLength+=part.length;if(part.length)this.lineLastByte=part[part.length-1];
      this.eventBytes+=part.length+(newline>=0?1:0);
      if(this.eventBytes>this.maxEventBytes){this.dropped=true;this.lineParts=[];this.data=[];}
      if(!this.dropped&&part.length)this.lineParts.push(Buffer.from(part));
      if(newline<0)return;
      const blank=this.lineLength===0||this.lineLength===1&&this.lineLastByte===13;
      if(blank){if(!this.dropped)this.dispatch();this.resetEvent();}
      else{
        if(!this.dropped){
          const line=Buffer.concat(this.lineParts).toString('utf8').replace(/\r$/,'');
          const colon=line.indexOf(':'),field=colon<0?line:line.slice(0,colon),value=colon<0?'':line.slice(colon+1).replace(/^ /,'');
          if(field==='event')this.eventName=value;
          if(field==='data')this.data.push(value);
        }
        this.lineParts=[];this.lineLength=0;this.lineLastByte=0;
      }
      offset=end+1;
    }
  }
  dispatch(){
    if(!this.data.length)return;
    let payload;try{payload=JSON.parse(this.data.join('\n'));}catch{return;}
    if(!payload||typeof payload!=='object'||Array.isArray(payload))return;
    const kind=typeof payload.type==='string'?payload.type:this.eventName;
    if(['error','response.failed','response.completed'].includes(this.eventName)&&kind.startsWith('response.')&&kind!==this.eventName)return;
    if(kind==='error'||this.eventName==='error'){
      const limit=classifyInferenceLimit(payload.error||payload,{now:this.now()});if(limit)this.onLimit(limit);
    }else if(kind==='response.failed'||this.eventName==='response.failed'){
      const limit=classifyInferenceLimit(payload.response?.error||payload.error,{now:this.now()});if(limit)this.onLimit(limit);
    }else if((kind==='response.completed'||this.eventName==='response.completed')&&payload.response?.status==='completed'&&!payload.response.error&&!payload.error)this.onCompleted();
  }
  _transform(chunk,encoding,callback){this.push(chunk);try{this.inspect(chunk);}catch{/* Observation must not alter streaming or expose raw upstream data. */}callback();}
  _destroy(error,callback){this.resetEvent();callback(error);}
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';
import {measureContextUsage,isContextUsage,latestContextUsage,contextUsageDisplay} from '../packages/shared/context-usage.ts';

const nativeUsage = (used, limit = 1000) => ({last:{totalTokens:used,inputTokens:used-10,cachedInputTokens:100,outputTokens:10,reasoningOutputTokens:5},total:{totalTokens:999999},modelContextWindow:limit});
function notify(bridge, id, used, limit = 1000) {
  bridge.receive({method:'thread/tokenUsage/updated',params:{threadId:id,turnId:`turn-${id}`,tokenUsage:nativeUsage(used,limit)}});
}
function peer() {
  const socket=new EventEmitter(),sent=[];
  socket.readyState=1;socket.send=line=>sent.push(JSON.parse(line));socket.close=()=>{};
  return {socket,sent};
}
function bridge(context = {}) {
  const instance=new CodexBridge({}, {}, async()=>{},async()=>{},{},context);
  instance.stream={write:()=>{},destroy:()=>{}};
  return instance;
}

test('context uses only last total tokens, including cached and reasoning tokens once',()=>{
  const usage=measureContextUsage(nativeUsage(420),'turn');
  assert.equal(usage.usedTokens,420);
  assert.equal(usage.revision,1);
  assert.equal(isContextUsage(usage),true);
  assert.deepEqual(contextUsageDisplay(usage),{percent:42,width:42,level:'normal'});
  assert.equal(contextUsageDisplay(measureContextUsage(nativeUsage(0),'turn')).percent,0);
  assert.equal(contextUsageDisplay(null).percent,null);
  for(const [used,level] of [[799,'normal'],[800,'warning'],[949,'warning'],[950,'critical']]) {
    assert.equal(contextUsageDisplay(measureContextUsage(nativeUsage(used),'turn')).level,level);
  }
  assert.deepEqual(contextUsageDisplay(measureContextUsage(nativeUsage(1200),'turn')),{percent:120,width:100,level:'critical'});
});

test('unknown or nonpositive window keeps tokens without a percentage; malformed counts are rejected',()=>{
  for(const limit of [null,undefined,0,-100]) {
    const native=nativeUsage(123,limit);native.modelContextWindow=limit;
    const usage=measureContextUsage(native,'turn');
    assert.equal(usage.usedTokens,123);assert.equal(usage.contextWindow,null);
    assert.equal(contextUsageDisplay(usage).percent,null);
  }
  for(const used of [-1,1.5,NaN,Infinity,'100',Number.MAX_SAFE_INTEGER+1]) assert.equal(measureContextUsage(nativeUsage(used),'turn'),null);
  for(const limit of [NaN,Infinity,1.5,'1000']) assert.equal(measureContextUsage(nativeUsage(10,limit),'turn'),null);
  assert.equal(measureContextUsage({},'turn'),null);
  assert.equal(measureContextUsage(nativeUsage(10),''),null);
  const usage=measureContextUsage(nativeUsage(10),'turn');
  assert.equal(isContextUsage({...usage,revision:0}),false);
  assert.equal(isContextUsage({...usage,updatedAt:'bad'}),false);
});

test('HTTP snapshots and replay cannot overwrite newer measurements, including compaction',()=>{
  const older=measureContextUsage(nativeUsage(950),'turn');
  const newer=measureContextUsage(nativeUsage(120),'turn',older);
  assert.equal(newer.revision,2);
  assert.equal(latestContextUsage(older,newer),newer);
  assert.equal(latestContextUsage(newer,older),newer);
  assert.equal(latestContextUsage(newer,null),newer);
  assert.equal(latestContextUsage(newer,{...newer,usedTokens:800}),newer);
  assert.equal(latestContextUsage(newer,{...newer,revision:3,usedTokens:NaN}),newer);
});

test('bridge scopes normalized measurements to native sessions and children without changing the parent',()=>{
  const instance=bridge(),{socket,sent}=peer();instance.attach(socket);
  notify(instance,'root',420);
  instance.receive({method:'item/completed',params:{threadId:'root',item:{type:'subAgentActivity',kind:'started',agentThreadId:'child'}}});
  notify(instance,'child',950);notify(instance,'other',800);
  assert.equal(instance.snapshot('root').contextUsage.usedTokens,420);
  assert.equal(instance.snapshot('child').contextUsage.usedTokens,950);
  assert.equal(instance.snapshot('other').contextUsage.usedTokens,800);
  assert.equal(sent.filter(event=>event.method==='runtime/contextUsageUpdated').length,3);
  assert.equal(sent.find(event=>event.method==='runtime/contextUsageUpdated'&&event.params.threadId==='child').params.rootThreadId,'root');
  assert.equal(sent.some(event=>event.method==='thread/tokenUsage/updated'),false);
  notify(instance,'root',NaN);
  assert.equal(instance.snapshot('root').contextUsage.revision,1);
});

test('reconnect snapshots retain context after replay eviction and restart from saved metadata',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'smaartex-context-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'registry.json'),record={};let persistence=Promise.resolve();
  const instance=bridge({onUpdate:async(id,usage)=>{
    record[id]=usage;
    persistence=persistence.then(()=>writeFile(file,JSON.stringify(record)));
    await persistence;
  }});
  notify(instance,'root',420);notify(instance,'root',800);
  await persistence;
  for(let i=0;i<1005;i++)instance.receive({method:'item/agentMessage/delta',params:{threadId:'other',itemId:'item',delta:'x'}});
  assert.equal(instance.events.length,1000);
  assert.equal(instance.events.some(event=>event.method==='runtime/contextUsageUpdated'),false);
  const first=peer();instance.attach(first.socket,instance.sequence);
  assert.equal(first.sent[0].params.threads.root.contextUsage.usedTokens,800);
  instance.close();
  const restored=bridge({saved:JSON.parse(await readFile(file,'utf8'))});
  const second=peer();restored.attach(second.socket,999999);
  assert.equal(second.sent[0].params.threads.root.contextUsage.revision,2);
  notify(restored,'root',100);
  assert.equal(restored.snapshot('root').contextUsage.revision,3);
  assert.equal(restored.snapshot('root').contextUsage.usedTokens,100);
});

test('archiving removes context from saved metadata and reconnect replay',async()=>{
  const saved={},instance=bridge({onUpdate:async(id,usage)=>{if(usage)saved[id]=usage;else delete saved[id];}});
  notify(instance,'root',420);notify(instance,'other',800);
  instance.stream.write=line=>{const message=JSON.parse(line);instance.receive({id:message.id,result:{}});};
  await instance.call('thread/archive',{threadId:'root'});
  assert.equal(saved.root,undefined);assert.equal(instance.snapshot('root').contextUsage,null);
  const {socket,sent}=peer();instance.attach(socket);
  assert.equal(sent[0].params.threads.root,undefined);
  assert.equal(sent[0].params.threads.other.contextUsage.usedTokens,800);
  assert.equal(sent.some(event=>event.method==='runtime/contextUsageUpdated'&&event.params.threadId==='root'),false);
});

test('replacing an empty native thread never carries its context to the replacement',async()=>{
  const saved={},instance=bridge({onUpdate:async(id,usage)=>{if(usage)saved[id]=usage;else delete saved[id];}});
  notify(instance,'old',420);instance.freshThreads.set('old',{thread:{id:'old',turns:[]}});
  instance.stream.write=line=>{
    const message=JSON.parse(line);
    instance.receive(message.method==='thread/loaded/list'?{id:message.id,result:{data:[]}}:
      message.method==='thread/resume'?{id:message.id,error:{message:'no rollout found'}}:
      {id:message.id,result:{thread:{id:'new',turns:[]}}});
  };
  const result=await instance.call('thread/resume',{threadId:'old'});
  assert.equal(result.replacedThreadId,'old');assert.equal(result.thread.id,'new');
  assert.equal(saved.old,undefined);
  assert.equal(instance.snapshot('old').contextUsage,null);assert.equal(instance.snapshot('new').contextUsage,null);
});

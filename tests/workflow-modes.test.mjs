import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';
import {conversationMode,modeSettings,rejectLegacyMode,rejectModelOverrides,SUBAGENT_DEVELOPER_INSTRUCTIONS} from '../packages/shared/workflow.ts';
import {SessionLock} from '../services/workspace-manager/src/session-lock.ts';

function bridge() {
  const instance=new CodexBridge({}, {}, async()=>{});
  const messages=[];instance.stream={write:line=>messages.push(JSON.parse(line))};
  return {instance,messages};
}
function ask(instance,id,threadId,turnId) {
  instance.receive({id,method:'item/tool/requestUserInput',params:{threadId,turnId,itemId:`item-${id}`,questions:[{id:'choice',question:'Which?',options:[]}],isBlocking:true}});
  return `${instance.epoch}:${id}`;
}

test('planning is a preference; root role, fixed model, and permissions are explicit every turn',()=>{
  assert.equal(conversationMode(undefined),'discussion');
  assert.throws(()=>conversationMode('plan'),/mode больше не поддерживается/);
  for(const planning of [false,true]){
    const settings=modeSettings('discussion','gpt-6-astra','medium',planning);
    assert.deepEqual(settings.sandboxPolicy,{type:'externalSandbox',networkAccess:'enabled'});
    assert.equal(settings.approvalPolicy,'never');
    assert.equal(settings.collaborationMode.settings.model,'gpt-6-astra');
    assert.equal(settings.collaborationMode.settings.reasoning_effort,'medium');
    assert.match(settings.collaborationMode.settings.developer_instructions,/Never read project files/);
    if(planning){assert.match(settings.collaborationMode.settings.developer_instructions,/<proposed_plan>/);assert.match(settings.collaborationMode.settings.developer_instructions,/<archive_summary>/);}else assert.doesNotMatch(settings.collaborationMode.settings.developer_instructions,/<proposed_plan>/);
    assert.equal(settings.collaborationMode.mode,planning?'plan':'default');
  }
});

test('Luna keeps normal report format except for explicit read-only archive-summary preparation',()=>{
 assert.match(SUBAGENT_DEVELOPER_INSTRUCTIONS,/Do not spawn additional agents/);
 assert.match(SUBAGENT_DEVELOPER_INSTRUCTIONS,/internal archive-context preparation/);
 assert.match(SUBAGENT_DEVELOPER_INSTRUCTIONS,/read only the supplied archive artifacts/);
 assert.match(SUBAGENT_DEVELOPER_INSTRUCTIONS,/exactly one <archive_summary>/);
 assert.match(SUBAGENT_DEVELOPER_INSTRUCTIONS,/For all other tasks send the parent a concise report/);
 assert.match(modeSettings('discussion','gpt-6-astra','medium',true).collaborationMode.settings.developer_instructions,/internal task is archive-context preparation/);
});

test('browser/server policy rejects old mode and arbitrary model/effort fields',()=>{
  assert.doesNotThrow(()=>rejectLegacyMode({planning:true}));
  assert.doesNotThrow(()=>rejectModelOverrides({planning:false}));
  for(const mode of ['discuss','plan','execute'])assert.throws(()=>rejectLegacyMode({mode}),e=>e.statusCode===400&&/planning/.test(e.message));
  for(const field of [{model:'gpt-6-luna'},{effort:'max'},{model:'gpt-6-astra',effort:'low'}])assert.throws(()=>rejectModelOverrides(field),e=>e.statusCode===400&&/gpt-6-astra medium/.test(e.message));
});

test('questions are scoped to session and turn; parent completion preserves child questions',()=>{
  const {instance,messages}=bridge();
  instance.receive({method:'turn/started',params:{threadId:'root',turn:{id:'turn-root'}}});
  const rootQuestion=ask(instance,1,'root','turn-root');
  instance.receive({method:'item/completed',params:{threadId:'root',item:{type:'subAgentActivity',kind:'started',agentThreadId:'child'}}});
  const childQuestion=ask(instance,2,'child','turn-child');
  const otherQuestion=ask(instance,3,'other','turn-other');
  assert.throws(()=>instance.respond('other',childQuestion,{choice:{answers:['a']}}),/session/);
  assert.throws(()=>instance.respond('root','old-epoch:2',{choice:{answers:['a']}}),/session/);
  instance.receive({method:'turn/completed',params:{threadId:'root',turn:{id:'turn-root'}}});
  assert.equal(instance.questions.has(rootQuestion),false);
  assert.equal(instance.questions.has(childQuestion),true);
  assert.equal(instance.questions.has(otherQuestion),true);
  assert.equal(instance.snapshot('root').pendingQuestions[0].threadId,'child');
  instance.respond('root',childQuestion,{choice:{answers:['a']}});
  assert.equal(messages.at(-1).id,2);
  assert.deepEqual(messages.at(-1).result,{answers:{choice:{answers:['a']}}});
  assert.equal(instance.snapshot('root').pendingQuestions.length,0);
});

test('reconnection restores real plan, active turn and questions independent of replay cursor',()=>{
  const saved=[];const instance=new CodexBridge({}, {}, async()=>{},async(id,plan)=>saved.push({id,plan}));
  instance.stream={write:()=>{}};
  instance.receive({method:'turn/started',params:{threadId:'root',turn:{id:'turn-root'}}});
  instance.receive({method:'turn/plan/updated',params:{threadId:'root',turnId:'turn-root',explanation:'Working',plan:[{step:'Inspect',status:'inProgress'}]}});
  instance.receive({method:'item/completed',params:{threadId:'root',item:{type:'plan',text:'Implement the feature'}}});
  ask(instance,1,'root','turn-root');
  const socket=new EventEmitter(),sent=[];socket.readyState=1;socket.send=text=>sent.push(JSON.parse(text));
  instance.attach(socket,999999);
  const connected=sent[0];
  assert.equal(connected.params.epoch,instance.epoch);
  assert.equal(connected.params.threads.root.activeTurn,'turn-root');
  assert.equal(connected.params.threads.root.last_plan,'Implement the feature');
  assert.deepEqual(connected.params.threads.root.plan,[{step:'Inspect',status:'inProgress'}]);
  assert.equal(connected.params.threads.root.pendingQuestions.length,1);
  assert.ok(sent.some(event=>event.method==='runtime/requestUserInput'));
  assert.equal(saved.at(-1).plan.last_plan,'Implement the feature');
  const restarted=new CodexBridge({}, {}, async()=>{},async()=>{},{root:saved.at(-1).plan});
  assert.equal(restarted.snapshot('root').last_plan,'Implement the feature');
  assert.equal(restarted.snapshot('root').activeTurn,null);
  assert.equal(restarted.snapshot('root').pendingQuestions.length,0);
});

test('a websocket initialization waits for its workspace permission change; failures release the queue',async()=>{
  const lock=new SessionLock(),events=[];let finishTransition;
  const transition=lock.run('project-a',async()=>{events.push('changing');await new Promise(resolve=>finishTransition=resolve);events.push('changed');});
  const reconnect=lock.run('project-a',async()=>{events.push('connected');});
  await lock.run('project-b',async()=>{events.push('independent');});
  assert.deepEqual(events,['changing','independent']);
  finishTransition();await Promise.all([transition,reconnect]);
  assert.deepEqual(events,['changing','independent','changed','connected']);
  const failed=lock.run('project-a',async()=>{throw Error('create failed');});
  const retry=lock.run('project-a',async()=>42);
  await assert.rejects(failed,/create failed/);assert.equal(await retry,42);
});

test('a cancelled queued websocket skips initialization without releasing the active lock holder',async()=>{
  const lock=new SessionLock(),events=[];let releaseHolder;let cancelled=false;
  const holder=lock.run('project-a',async()=>{events.push('holder-started');await new Promise(resolve=>releaseHolder=resolve);events.push('holder-finished');});
  const queued=lock.runCancellable('project-a',()=>cancelled,()=>events.push('queued-acquired'),async()=>{events.push('websocket-initialized');return 'bridge';});
  const following=lock.run('project-a',async()=>{events.push('following-started');return 'done';});
  cancelled=true;
  await Promise.resolve();
  assert.deepEqual(events,['holder-started']);
  releaseHolder();
  await holder;
  assert.equal(await queued,undefined);
  assert.equal(await following,'done');
  assert.deepEqual(events,['holder-started','holder-finished','queued-acquired','following-started']);
});

test('live turn notifications override a stale interrupted rollout without inferring success',()=>{
  const {instance}=bridge();
  const persisted=[{id:'turn-root',status:'interrupted',error:null,items:[{id:'prompt',type:'userMessage'}]}];
  instance.receive({method:'turn/started',params:{threadId:'root',turn:{id:'turn-root',status:'inProgress'}}});
  const running=instance.reconcileTurns('root',persisted);
  assert.equal(running[0].status,'inProgress');assert.equal(persisted[0].status,'interrupted');assert.deepEqual(running[0].items,persisted[0].items);
  assert.equal(instance.reconcileTurns('unrelated',persisted)[0].status,'interrupted');
  instance.receive({method:'turn/completed',params:{threadId:'root',turn:{id:'turn-root',status:'completed',error:null}}});
  assert.equal(instance.reconcileTurns('root',persisted)[0].status,'completed');
  const error={message:'Tool failed'};
  instance.receive({method:'turn/completed',params:{threadId:'root',turn:{id:'turn-root',status:'failed',error}}});
  assert.deepEqual(instance.reconcileTurns('root',persisted)[0],{...persisted[0],status:'failed',error});
  assert.equal(instance.reconcileTurns('root',[{id:'unobserved',status:'interrupted',error:null}])[0].status,'interrupted');
});

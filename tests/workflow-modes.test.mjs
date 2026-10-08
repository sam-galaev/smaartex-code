import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {CodexBridge} from '../services/workspace-manager/src/codex.ts';
import {conversationMode,modeSettings} from '../packages/shared/workflow.ts';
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

test('mode transitions always replace sticky sandbox and collaboration settings',()=>{
  assert.equal(conversationMode(undefined),'execute');
  assert.equal(conversationMode(undefined,'discuss'),'discuss');
  assert.throws(()=>conversationMode('danger-full-access'),/Неизвестный/);
  for(const mode of ['discuss','plan']){
    const settings=modeSettings(mode,'model-a','high');
    assert.deepEqual(settings.sandboxPolicy,{type:'externalSandbox',networkAccess:'enabled'});
    assert.equal(settings.approvalPolicy,'never');
    assert.equal(settings.collaborationMode.settings.model,'model-a');
  }
  assert.equal(modeSettings('plan','model-a').collaborationMode.mode,'plan');
  const restored=modeSettings('execute','model-b','low');
  assert.deepEqual(restored.sandboxPolicy,{type:'externalSandbox',networkAccess:'enabled'});
  assert.equal(restored.collaborationMode.mode,'default');
  assert.equal(restored.collaborationMode.settings.developer_instructions,null);
  assert.equal(restored.collaborationMode.settings.reasoning_effort,'low');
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

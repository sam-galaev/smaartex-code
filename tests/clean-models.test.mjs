import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanModelCatalog,requireVerifiedThreadModel,selectCleanModel} from '../packages/shared/clean-models.ts';

const native=[
  {id:'gpt-6.1-sol',model:'gpt-6.1-sol',isDefault:true},
  {id:'gpt-5.4',model:'gpt-5.4',isDefault:false,displayName:'GPT-5.4'},
  {id:'gpt-5.5',model:'gpt-5.5',isDefault:false,displayName:'GPT-5.5'},
];

test('only audited models from the real catalog are exposed, with GPT-5.5 preferred',()=>{
  const copy=structuredClone(native),models=cleanModelCatalog(native);
  assert.deepEqual(models.map(x=>[x.model,x.isDefault]),[['gpt-5.5',true],['gpt-5.4',false]]);
  assert.equal(selectCleanModel(models),'gpt-5.5');
  assert.deepEqual(native,copy);
  assert.equal(selectCleanModel(cleanModelCatalog(native.filter(x=>x.model!=='gpt-5.5'))),'gpt-5.4');
});

test('unavailable, unknown and unverified selections fail with HTTP 409',()=>{
  const models=cleanModelCatalog(native);
  for(const value of ['gpt-6.1-sol','gpt-5.5-next','',null,5]){
    assert.throws(()=>selectCleanModel(models,value),{statusCode:409});
  }
  assert.throws(()=>selectCleanModel(cleanModelCatalog(native.slice(0,1))),{statusCode:409});
  assert.throws(()=>selectCleanModel(cleanModelCatalog(native.slice(1,2)),'gpt-5.5'),{statusCode:409});
});

test('legacy or unverified sessions require a new session and cannot inherit the new default',()=>{
  for(const value of [undefined,null,'gpt-6.1-sol','gpt-5.5-next']){
    assert.throws(()=>requireVerifiedThreadModel(value),error=>error.statusCode===409&&/Create a new Codex session/.test(error.message));
  }
  const previous=requireVerifiedThreadModel('gpt-5.4');
  assert.equal(selectCleanModel(cleanModelCatalog(native),previous),'gpt-5.4');
});

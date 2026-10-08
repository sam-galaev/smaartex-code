import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanModelCatalog,requireVerifiedThreadModel,selectCleanModel,selectEffort} from '../packages/shared/clean-models.ts';
const native=[{id:'new-runtime-id',model:'future-model',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'ultra'}],defaultReasoningEffort:'ultra'},{id:'old',model:'old'},{id:'hidden',model:'hidden',hidden:true}];
test('future models and native default are discovered without name lists',()=>{
 const copy=structuredClone(native),models=cleanModelCatalog([...native,native[0]]);
 assert.deepEqual(models.map(m=>m.model),['future-model','old']);assert.equal(selectCleanModel(models),'future-model');assert.equal(selectCleanModel(models,'new-runtime-id'),'future-model');assert.deepEqual(native,copy);
});
test('unavailable selections require explicit replacement, saved history keeps model',()=>{
 for(const x of ['',null,5,'missing'])assert.throws(()=>selectCleanModel(cleanModelCatalog(native),x),{statusCode:409});
 assert.equal(requireVerifiedThreadModel('retired-model'),'retired-model');assert.throws(()=>requireVerifiedThreadModel(undefined),{statusCode:409});
});
test('reasoning is validated against the model catalog including future supported options',()=>{
 assert.equal(selectEffort(native[0],undefined),'ultra');assert.equal(selectEffort(native[0],'ultra'),'ultra');assert.throws(()=>selectEffort(native[0],'high'),{statusCode:409});
});

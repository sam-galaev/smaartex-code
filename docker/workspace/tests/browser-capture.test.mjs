import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, lstat, symlink, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createResponseCapture, saveCaptureFile} from '../browser-capture.mjs';

function response(url, body, {contentType='application/json; charset=utf-8', status=200, contentLength, error}={}) {
  const headers={'content-type':contentType};
  if(contentLength !== undefined)headers['content-length']=String(contentLength);
  return {
    headers:()=>headers,
    request:()=>({url:()=>url,resourceType:()=> 'fetch'}),
    status:()=>status,
    body:async()=>{if(error)throw error;return Buffer.from(body);},
  };
}

test('captures parsed JSON with response hostname/path and omits the query string',async()=>{
  const capture=createResponseCapture();
  capture.observe(response('https://api.example.test/v1/items?token=private', '{"items":[1,2]}'));
  const result=await capture.finish();
  assert.deepEqual(result.responses,[{
    hostname:'api.example.test',path:'/v1/items',status:200,content_type:'application/json',body_bytes:15,classification:'unclassified_json',json:{items:[1,2]},
  }]);
  assert.equal(result.total_body_bytes,15);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('invalid JSON records a parse failure without inventing a payload',async()=>{
  const capture=createResponseCapture();
  capture.observe(response('https://api.example.test/data?key=secret', '{broken'));
  const result=await capture.finish();
  assert.equal(result.responses[0].parse_error,'SyntaxError');
  assert.equal(Object.hasOwn(result.responses[0],'json'),false);
  assert.ok(!JSON.stringify(result).includes('broken'));
});

test('does not capture JSON document responses outside fetch and xhr',async()=>{
  const capture=createResponseCapture();
  const documentResponse=response('https://site.example.test/data','{"ignored":true}');
  documentResponse.request=()=>({url:()=> 'https://site.example.test/data',resourceType:()=> 'document'});
  capture.observe(documentResponse);
  assert.deepEqual(await capture.finish(),{responses:[],observed:0,total_body_bytes:0});
});

test('body, total-byte and response-count caps stop payload capture',async()=>{
  const capture=createResponseCapture({responses:3,bodyBytes:4,totalBodyBytes:5});
  const tooLarge=response('https://api.example.test/large','large',{contentLength:5});
  tooLarge.body=async()=>{throw new Error('must skip a declared oversized body');};
  capture.observe(tooLarge);
  capture.observe(response('https://api.example.test/one','1234'));
  capture.observe(response('https://api.example.test/two','12'));
  capture.observe(response('https://api.example.test/ignored','{}'));
  const result=await capture.finish();
  assert.equal(result.responses.length,3);
  assert.equal(result.responses[0].capture_error,'BodyTooLarge');
  assert.deepEqual(result.responses[1].json,1234);
  assert.equal(result.responses[2].capture_error,'TotalBodyLimit');
  assert.equal(result.total_body_bytes,4);
  assert.equal(result.observed,3);
});

test('one global body deadline bounds stalled response bodies',async()=>{
  const capture=createResponseCapture({responses:5,bodyBytes:10,totalBodyBytes:20,bodyWaitMs:10});
  for(let i=0;i<5;i++){
    const stalled=response(`https://api.example.test/${i}`, '');
    stalled.body=()=>new Promise(()=>{});
    capture.observe(stalled);
  }
  const started=Date.now();
  const result=await capture.finish();
  assert.ok(Date.now()-started<100);
  assert.equal(result.responses.length,5);
  assert.ok(result.responses.every(item=>item.capture_error==='BodyTimeout'));
});

test('private capture file is atomically written below an existing workspace directory',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'browser-capture-'));
  try {
    await mkdir(path.join(root,'artifacts'));
    await saveCaptureFile('artifacts/capture.json','{"ok":true}\n',root);
    const file=path.join(root,'artifacts/capture.json');
    assert.equal(await readFile(file,'utf8'),'{"ok":true}\n');
    assert.equal((await lstat(file)).mode & 0o777,0o600);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('capture path traversal and symlink directories are rejected',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'browser-capture-'));
  const outside=await mkdtemp(path.join(os.tmpdir(),'browser-capture-outside-'));
  try {
    await symlink(outside,path.join(root,'linked'));
    await assert.rejects(()=>saveCaptureFile('../escape.json','{}',root));
    await assert.rejects(()=>saveCaptureFile('linked/escape.json','{}',root));
    assert.equal((await (await import('node:fs/promises')).readdir(outside)).length,0);
  } finally {
    await rm(root,{recursive:true,force:true});
    await rm(outside,{recursive:true,force:true});
  }
});

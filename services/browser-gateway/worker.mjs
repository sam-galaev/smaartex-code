#!/usr/bin/env node
import {constants as fsConstants} from 'node:fs';
import {mkdir,open} from 'node:fs/promises';
import {runBrowserCapture} from '/usr/local/lib/smaartex-browser/browser.mjs';
import {saveCaptureFile} from '/usr/local/lib/smaartex-browser/browser-capture.mjs';

const MAX_INPUT=64*1024;
const root='/job';
const hardDeadline=setTimeout(()=>process.exit(124),60_000);
let inputBytes=0,inputParsed=false,inputHasUrl=false;
try{
  const smoke=process.argv[2]==='--smoke'||process.argv[2]==='--smoke-request-file';
  const readRequest=!smoke||process.argv[2]==='--smoke-request-file';
  const requestPath=process.env.BROWSER_JOB_REQUEST_FILE||'/run/smaartex-browser-request.json';
  let request={url:'',waitMs:100,scrollSteps:0,clickLinks:[]};
  if(readRequest){
    if(!requestPath.startsWith('/'))throw new Error('InvalidRequest');
    const file=await open(requestPath,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC);
    let input;
    try{
      const info=await file.stat();if(!info.isFile()||info.uid!==0||(info.mode&0o222)!==0||info.size<2||info.size>MAX_INPUT)throw new Error('InvalidRequest');
      inputBytes=info.size;input=await file.readFile('utf8');
    }finally{await file.close();}
    try{request=JSON.parse(input);inputParsed=true;}catch{throw new Error('InvalidRequest');}
    inputHasUrl=typeof request?.url==='string'&&request.url.length>0;
    if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).some(key=>!['url','hostname','waitMs','scrollSteps','clickLinks'].includes(key))||!request.url||typeof request.hostname!=='string'||!Number.isSafeInteger(request.waitMs)||request.waitMs<0||request.waitMs>30_000||!Number.isSafeInteger(request.scrollSteps)||request.scrollSteps<0||request.scrollSteps>10||!Array.isArray(request.clickLinks)||request.clickLinks.length>3||request.clickLinks.some(label=>typeof label!=='string'||!label))throw new Error('InvalidRequest');
    const parsedUrl=new URL(request.url);if(parsedUrl.protocol!=='https:'||parsedUrl.username||parsedUrl.password||parsedUrl.port&&parsedUrl.port!=='443'||parsedUrl.hostname!==request.hostname)throw new Error('InvalidRequest');
    if(process.argv[2]==='--smoke-request-file'){
      let denied=false;try{const writable=await open(requestPath,fsConstants.O_WRONLY|fsConstants.O_NOFOLLOW|fsConstants.O_CLOEXEC);await writable.close();}catch(error){denied=['EACCES','EROFS'].includes(error.code);}
      if(!denied)throw new Error('RequestFileNotReadOnly');
    }
  }
  await mkdir(root,{recursive:false,mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  const result=await runBrowserCapture(request.url,{gateway:true,request,waitMs:request.waitMs,scrollSteps:request.scrollSteps,clickLinks:request.clickLinks},smoke);
  if(smoke&&!(result.status===200&&result.blockedRequestCount>=4&&result.capture.responses.length===1&&result.capture.responses[0].path==='/api/data'&&result.capture.responses[0].json?.ok===true))throw new Error('SmokeAssertionFailed');
  await saveCaptureFile('capture.json',JSON.stringify(result.capture)+'\n',root);
  const metadata={status:result.status,content_type:result.contentType,final_hostname:result.finalHostname,browser_version:result.browserVersion,response_count:result.capture.responses.length,parsed_count:result.capture.responses.filter(item=>Object.hasOwn(item,'json')).length,unclassified_json_count:result.capture.responses.filter(item=>item.classification==='unclassified_json').length,business_match_count:0,blocked_request_count:result.blockedRequestCount};
  process.stdout.write(`${JSON.stringify(metadata)}\n`);
}catch(error){
  const name=/^[A-Z][A-Za-z0-9]{0,63}$/.test(error?.name||'')?error.name:'BrowserError';
  if(process.env.BROWSER_E2E_DIAGNOSTICS==='1'){
    const message=String(error?.message||'').replace(/https?:\/\/\S+/gi,'[URL]').replace(/\b(authorization|cookie|token)\s*[:=]\s*\S+/gi,'$1=[REDACTED]').slice(0,180);
    process.stderr.write(`${JSON.stringify({name,message,input_bytes:inputBytes,input_parsed:inputParsed,input_has_url:inputHasUrl})}\n`);
  }else process.stderr.write(`${name}\n`);
  process.exitCode=1;
}finally{clearTimeout(hardDeadline);}

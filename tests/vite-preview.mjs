import { chromium } from '/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
const state=JSON.parse(fs.readFileSync('/srv/smaartex-code/secrets/app/acceptance-state.json'));
const origin='http://127.0.0.1:8080',base=`/api/workspaces/${state.a}`;
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1280,height:800}});
const page=await context.newPage();const errors=[];const socketFrames=[];let navigations=0;
page.on('pageerror',error=>errors.push(error.message));
page.on('framenavigated',frame=>{if(frame===page.mainFrame())navigations++;});
page.on('websocket',socket=>socket.on('framereceived',event=>{try{const data=JSON.parse(event.payload.toString());socketFrames.push({type:data.type,updates:data.updates?.map(x=>({type:x.type,path:x.path,acceptedPath:x.acceptedPath}))});}catch{}}));
let csrfToken;
async function api(route,method='POST',data={}){const r=await context.request.fetch(origin+route,{method,headers:{Origin:origin,'X-CSRF-Token':csrfToken||''},data});if(!r.ok())throw new Error(`API ${route}: ${r.status()}`);return r.json();}
try {
 const session=await api('/api/auth/login','POST',{username:'acceptance-a',password:state.password});csrfToken=session.csrfToken;
 await api(base+'/start');
 await api(base,'PATCH',{previewTarget:'shell',previewPort:3000});
 await api(base+'/files?path=vite-acceptance%2Fsrc%2Fmessage.js','PUT',{content:'export const message = "VITE_INITIAL_RENDER";\n'});
 execFileSync('docker',['exec','-d','-u','1000:1000','-w','/workspace/vite-acceptance',`smaartex-ws-${state.a}-shell`,'sh','-c','npm run dev > /tmp/vite-acceptance.log 2>&1']);
 for(let attempt=0;attempt<50;attempt++){try{execFileSync('docker',['exec','-u','1000:1000',`smaartex-ws-${state.a}-shell`,'curl','--fail','--silent','http://127.0.0.1:3000/'],{stdio:'ignore'});break;}catch{if(attempt===49)throw new Error('Vite server did not start');await new Promise(resolve=>setTimeout(resolve,200));}}
 const ticket=await api(base+'/preview-ticket');
 await page.goto(ticket.url,{waitUntil:'networkidle'});
 await page.getByRole('heading',{name:'VITE_INITIAL_RENDER',exact:true}).waitFor({timeout:30000});
 const before=await page.evaluate(()=>({boot:window.__viteAcceptanceBoot,updates:window.__viteAcceptanceUpdates}));
 assert.equal(typeof before.boot,'string');assert.equal(before.updates,0);assert.ok(socketFrames.some(x=>x.type==='connected'),'Vite WebSocket handshake absent');
 const initialNavigations=navigations;
 const marker='VITE_HMR_UPDATED_'+Date.now();
 await api(base+'/files?path=vite-acceptance%2Fsrc%2Fmessage.js','PUT',{content:`export const message = ${JSON.stringify(marker)};\n`});
 await page.getByRole('heading',{name:marker,exact:true}).waitFor({timeout:30000});
 const after=await page.evaluate(()=>({boot:window.__viteAcceptanceBoot,updates:window.__viteAcceptanceUpdates}));
 assert.equal(after.boot,before.boot,'Full-page reload lost window marker');assert.equal(after.updates,1);assert.equal(navigations,initialNavigations);
 assert.ok(socketFrames.some(x=>x.type==='update'&&x.updates?.some(u=>u.acceptedPath==='/src/message.js')),'Vite did not deliver real JS HMR update');
 assert.equal(errors.length,0,errors.join('\n'));assert.equal(await page.evaluate(()=>document.cookie),'');
 const previewCookies=await context.cookies(page.url());assert.ok(previewCookies.every(c=>c.httpOnly&&c.domain.endsWith('.localhost')));
 const lock=fs.readFileSync(`/srv/smaartex-code/workspaces/${state.a}/project/vite-acceptance/package-lock.json`);
 const evidence={test:'PREVIEW-01',status:'PASS',testedAt:new Date().toISOString(),viteVersion:'8.3.3',nodeVersion:'24.21.0',browserVersion:browser.version(),workspace:'Acceptance A',packageLockSha256:crypto.createHash('sha256').update(lock).digest('hex'),source:'https://vite.dev/config/server-options',checks:{realViteDevServer:true,realBrowserJavaScriptRendered:true,authenticatedSeparatePreviewOrigin:true,realViteWebSocketConnected:true,sourceChangedThroughAuthorizedFileApi:true,hotModuleReplacementApplied:true,windowMarkerPreserved:true,fullNavigationCountUnchanged:true,hmrUpdateCounter:after.updates,browserRuntimeErrors:errors.length,httpOnlyPreviewCookie:true},webSocketEvents:socketFrames};
 fs.writeFileSync('/opt/smaartex-code/tests/vite-preview-evidence.json',JSON.stringify(evidence,null,2)+'\n');
 await page.screenshot({path:'/tmp/smaartex-vite-hmr.png'});
 console.log('PASS PREVIEW-01: real Vite 8.3.3 JS rendered; authorized source edit triggered real WebSocket HMR; window marker and navigation count preserved.');
} finally {try{await page.close();if(csrfToken)await api(base+'/stop');}finally{await browser.close();}}

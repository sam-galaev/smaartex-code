// Local UI fixture: no inference, credentials, or live workspace changes.
import assert from 'node:assert/strict';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs');
const origin=process.env.WORKBENCH_TEST_URL||'http://localhost:3100';
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1500,height:980}});
const page=await context.newPage();page.setDefaultTimeout(15000);
const errors=[],sockets=new Set();let sequence=0,epoch='fixture-1',holdRead=null,readStarted,releaseRead;
page.on('pageerror',error=>errors.push(error.message));
const workspace={id:'test-project',name:'Context fixture',status:'running',idle_sleep:true};
const threads=[
  {id:'session-one',codex_thread_id:'native-one',title:'Первая сессия',mode:'discuss',draft:'',turns:[]},
  {id:'session-two',codex_thread_id:'native-two',title:'Вторая сессия',mode:'discuss',draft:'',turns:[]},
];
const usage=(usedTokens,revision,contextWindow=1000)=>({usedTokens,contextWindow,revision,turnId:'fixture-turn',updatedAt:'2026-10-09T12:00:00.000Z'});
function emit(threadId,measurement,rootThreadId=threadId) {
  const thread=threads.find(thread=>thread.codex_thread_id===threadId);
  if(thread)thread.contextUsage=measurement;
  const message=JSON.stringify({sequence:++sequence,method:'runtime/contextUsageUpdated',params:{threadId,rootThreadId,contextUsage:measurement}});
  for(const socket of sockets)socket.send(message);
}
await page.routeWebSocket('**/ws/workspaces/**/codex',socket=>{
  sockets.add(socket);
  setTimeout(()=>{
    if(sockets.has(socket))socket.send(JSON.stringify({sequence,method:'runtime/connected',params:{busy:false,epoch,threads:Object.fromEntries(threads.filter(thread=>thread.contextUsage).map(thread=>[thread.codex_thread_id,{contextUsage:thread.contextUsage}]))}}));
  },30);
  socket.onClose(()=>sockets.delete(socket));
});
await page.route('**/api/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname,method=request.method();
  const reply=data=>route.fulfill({contentType:'application/json',body:JSON.stringify(data)});
  if(path==='/api/me')return reply({user:{id:'fixture-user',username:'fixture',role:'admin'},csrfToken:'fixture'});
  if(path==='/api/workspaces')return reply({workspaces:[workspace]});
  const base=`/api/workspaces/${workspace.id}`;
  if(path===base)return reply({workspace});
  if(path===`${base}/policy`)return reply({files:[],approved:true});
  if(path===`${base}/codex/models`)return reply({catalogIdentity:'fixture',models:[{id:'fixture',model:'fixture',displayName:'Test model',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'}]});
  if(path===`${base}/codex/threads`)return reply({threads});
  const thread=threads.find(thread=>path===`${base}/codex/threads/${thread.id}`);
  if(thread){
    if(method==='PATCH')Object.assign(thread,request.postDataJSON());
    const body=JSON.stringify({thread});
    if(method==='GET'&&holdRead===thread.id){holdRead=null;readStarted();await new Promise(resolve=>releaseRead=resolve);}
    return route.fulfill({contentType:'application/json',body});
  }
  if(path===`${base}/changes`)return reply({isRepo:false,files:[],revision:'fixture'});
  if(path===`${base}/files`)return reply({entries:[]});
  if(path===`${base}/preview`)return reply({command:'',target:'shell',port:3000,status:'stopped',log:''});
  return reply({});
});
const indicator=()=>page.locator('.context-usage-button');
async function expectLabel(label){await page.getByRole('button',{name:`Контекст · ${label}`,exact:true}).waitFor();}
try{
  await page.goto(`${origin}/workspaces/test-project`,{waitUntil:'domcontentloaded'});
  await page.getByRole('button',{name:'Первая сессия',exact:true}).click();
  await expectLabel('нет данных');
  emit('native-one',usage(420,1));await expectLabel('42%');
  await indicator().focus();
  const tooltip=page.getByRole('tooltip');await tooltip.waitFor();
  assert.match(await tooltip.textContent(),/420 \/ 1.?000 токенов/);
  assert.match(await tooltip.textContent(),/черновик не учитывается/);
  await page.keyboard.press('Enter');assert.equal(await indicator().getAttribute('aria-expanded'),'true');
  await page.getByLabel('Задача для Codex').fill('Черновик не влияет на показатель');await expectLabel('42%');
  emit('child',usage(950,1),'native-one');await expectLabel('42%');
  emit('native-two',usage(600,1));await expectLabel('42%');
  await page.getByRole('button',{name:'Вторая сессия',exact:true}).click();await expectLabel('60%');

  const started=new Promise(resolve=>readStarted=resolve);holdRead='session-one';
  await page.getByRole('button',{name:'Первая сессия',exact:true}).click();await started;
  emit('native-one',usage(170,2));await expectLabel('17%');
  releaseRead();await page.waitForFunction(()=>!document.querySelector('[aria-label="Задача для Codex"]').disabled);
  await expectLabel('17%');
  assert.equal(await page.locator('.context-usage-track > span').evaluate(element=>element.style.width),'17%');
  emit('native-one',usage(800,3));await expectLabel('80%');assert.equal(await page.locator('.context-usage-warning').count(),1);
  emit('native-one',usage(950,4));await expectLabel('95%');assert.equal(await page.locator('.context-usage-critical').count(),1);
  emit('native-one',usage(1200,5));await expectLabel('120%');
  assert.equal(await page.locator('.context-usage-track > span').evaluate(element=>element.style.width),'100%');
  emit('native-one',usage(123,6,null));await expectLabel('123 токенов');assert.equal(await page.locator('.context-usage-track').count(),0);
  emit('native-one',usage(0,7));await expectLabel('0%');

  threads[0].contextUsage=usage(120,8);epoch='fixture-2';sequence=0;
  for(const socket of [...sockets]){sockets.delete(socket);await socket.close({code:1012,reason:'fixture restart'});}
  await page.getByText('последнее измерение',{exact:true}).waitFor();
  await expectLabel('12%');await page.waitForFunction(()=>!document.querySelector('.context-usage-offline'));
  await page.reload({waitUntil:'domcontentloaded'});await expectLabel('12%');
  await page.getByRole('button',{name:'Вторая сессия',exact:true}).click();await expectLabel('60%');
  await page.getByRole('button',{name:'Первая сессия',exact:true}).click();await expectLabel('12%');

  await page.setViewportSize({width:390,height:844});
  await page.locator('.workbench-mobile-nav').getByRole('button',{name:'Чат',exact:true}).click();
  await expectLabel('12%');
  for(const locator of [indicator(),page.getByRole('button',{name:'Отправить задачу',exact:true})]){
    const bounds=await locator.boundingBox();assert.ok(bounds&&bounds.x>=0&&bounds.x+bounds.width<=390);
  }
  await indicator().click();await tooltip.waitFor();
  const bounds=await tooltip.boundingBox();assert.ok(bounds&&bounds.x>=0&&bounds.x+bounds.width<=390);
  assert.deepEqual(errors,[]);
  console.log('Context usage UI: live updates, isolation, HTTP race, compaction, reconnect, reload, keyboard and mobile passed.');
}finally{releaseRead?.();await browser.close();}

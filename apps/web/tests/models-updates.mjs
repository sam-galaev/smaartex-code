import {chromium} from '/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const fixture=await (await import('../../../tests/live-account.mjs')).createAccount();
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1500,height:950},timezoneId:'America/Los_Angeles'}),page=await context.newPage();
let workspace;const errors=[];let inferenceTurns=0;page.on('pageerror',e=>errors.push(e.message));page.on('request',request=>{if(request.method()==='POST'&&/\/codex\/threads\/[^/]+\/turn(?:\?|$)/.test(request.url()))inferenceTurns++;});
async function request(url,method='GET',body){return page.evaluate(async({url,method,body})=>{const me=await(await fetch('/api/me')).json();const r=await fetch(url,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},...(body?{body:JSON.stringify(body)}:{})});const d=await r.json();if(!r.ok)throw Error(d.error);return d;},{url,method,body});}
try{
 await page.goto('http://127.0.0.1:8080/login');await page.getByLabel('Логин',{exact:true}).fill(fixture.username);await page.getByLabel('Пароль',{exact:true}).fill(fixture.password);await page.getByRole('button',{name:'Войти в рабочую среду'}).click();await page.waitForURL('**/dashboard');
 await page.getByRole('button',{name:/America\/|Europe\/|UTC|Настроить часовой пояс/}).first().click();
 await page.getByRole('combobox',{name:'Часовой пояс',exact:true}).fill('Europe/Paris');await page.getByRole('dialog').getByRole('button',{name:'Сохранить',exact:true}).click();await page.getByRole('button',{name:'Europe/Paris',exact:true}).waitFor();
 assert.equal((await request('/api/me')).user.timezone,'Europe/Paris');
 workspace=(await request('/api/workspaces','POST',{name:'Browser fixed-model policy verification'})).workspace;
 await request(`/api/workspaces/${workspace.id}/start`,'POST',{});
 await page.goto(`http://127.0.0.1:8080/workspaces/${workspace.id}`);
 await page.getByText('GPT-6 Astra · medium',{exact:true}).waitFor();
 assert.equal(await page.getByLabel('Модель Codex').count(),0);assert.equal(await page.getByLabel('Уровень рассуждения').count(),0);
 const planning=page.getByRole('button',{name:'Планирование'});await planning.click();assert.equal(await planning.getAttribute('aria-pressed'),'true');
 await page.getByLabel('Задача для Codex').fill('/plan');await page.getByLabel('Задача для Codex').press('Enter');await page.waitForFunction(()=>document.querySelector('[aria-pressed="false"]'));assert.equal(inferenceTurns,0);
 await page.screenshot({path:'/tmp/smaartex-fixed-model-policy.png'});
 await page.goto('http://127.0.0.1:8080/admin/system');await page.getByRole('heading',{name:'Обновления Codex',exact:true}).waitFor();
 assert.equal(errors.length,0,errors.join('\n'));
 const evidence={date:new Date().toISOString(),timezone:'Europe/Paris',model:'gpt-6-astra',reasoning:'medium',modelControls:false,planningCommandNoInference:inferenceTurns===0,adminUpdates:true,browserErrors:errors.length};fs.writeFileSync(new URL('../../../tests/browser-fixed-model-policy-evidence.json',import.meta.url),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));
}finally{
 if(workspace){await request(`/api/workspaces/${workspace.id}/stop`,'POST',{}).catch(()=>{});await request(`/api/workspaces/${workspace.id}`,'DELETE',{confirm:workspace.name}).catch(()=>{});}
 await browser.close();await fixture.cleanup();
}

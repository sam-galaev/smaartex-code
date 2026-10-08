import {chromium} from '/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const fixture=await (await import('../../../tests/live-account.mjs')).createAccount();
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1500,height:950},timezoneId:'America/Los_Angeles'}),page=await context.newPage();
let workspace;const errors=[];page.on('pageerror',e=>errors.push(e.message));
async function request(url,method='GET',body){return page.evaluate(async({url,method,body})=>{const me=await(await fetch('/api/me')).json();const r=await fetch(url,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},...(body?{body:JSON.stringify(body)}:{})});const d=await r.json();if(!r.ok)throw Error(d.error);return d;},{url,method,body});}
try{
 await page.goto('http://127.0.0.1:8080/login');await page.getByLabel('Логин',{exact:true}).fill(fixture.username);await page.getByLabel('Пароль',{exact:true}).fill(fixture.password);await page.getByRole('button',{name:'Войти в рабочую среду'}).click();await page.waitForURL('**/dashboard');
 await page.getByRole('button',{name:/America\/|Europe\/|UTC|Настроить часовой пояс/}).first().click();
 await page.getByRole('combobox',{name:'Часовой пояс',exact:true}).fill('Europe/Paris');await page.getByRole('dialog').getByRole('button',{name:'Сохранить',exact:true}).click();await page.getByRole('button',{name:'Europe/Paris',exact:true}).waitFor();
 assert.equal((await request('/api/me')).user.timezone,'Europe/Paris');
 workspace=(await request('/api/workspaces','POST',{name:'Browser model catalog verification'})).workspace;
 await request(`/api/workspaces/${workspace.id}/start`,'POST',{});
 await page.goto(`http://127.0.0.1:8080/workspaces/${workspace.id}`);
 const select=page.getByLabel('Модель Codex');await select.waitFor();await page.waitForFunction(()=>document.querySelector('[aria-label="Модель Codex"]')?.options.length>2);
 const models=await select.locator('option').allTextContents();assert.ok(models.some(m=>m.includes('6.1')));
 await select.selectOption('gpt-6.1-sol');await page.getByLabel('Уровень рассуждения').selectOption('max');
 await page.screenshot({path:'/tmp/smaartex-models-updates.png'});
 await page.goto('http://127.0.0.1:8080/admin/system');await page.getByRole('heading',{name:'Обновления Codex',exact:true}).waitFor();
 assert.equal(errors.length,0,errors.join('\n'));
 const evidence={date:new Date().toISOString(),timezone:'Europe/Paris',models,reasoning:'max',adminUpdates:true,browserErrors:errors.length};fs.writeFileSync(new URL('../../../tests/browser-models-updates-evidence.json',import.meta.url),JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));
}finally{
 if(workspace){await request(`/api/workspaces/${workspace.id}/stop`,'POST',{}).catch(()=>{});await request(`/api/workspaces/${workspace.id}`,'DELETE',{confirm:workspace.name}).catch(()=>{});}
 await browser.close();await fixture.cleanup();
}

import { chromium } from '/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const creds=JSON.parse(fs.readFileSync('/srv/smaartex-code/secrets/app/acceptance-state.json','utf8'));
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1500,height:950}});
const page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));const checks=[];
const pass=(id,evidence)=>{checks.push({id,status:'PASS',evidence});console.log(`PASS ${id}: ${evidence}`);};
async function login(username){await page.goto('http://127.0.0.1:8080/login');await page.getByLabel('Логин',{exact:true}).fill(username);await page.getByLabel('Пароль',{exact:true}).fill(creds.password);await page.getByRole('button',{name:'Войти в рабочую среду'}).click();await page.waitForURL('**/dashboard');await page.getByRole('heading',{name:'Ваши проекты.'}).waitFor();}
try{
 await login('acceptance-admin');pass('UI-LOGIN','Actual administrator login through browser and HttpOnly session');
 await page.screenshot({path:'/tmp/smaartex-dashboard.png'});
 for(const [path,heading]of [['users','Внутренние профили.'],['openai','ChatGPT.'],['system','Система.']]){await page.goto(`http://127.0.0.1:8080/admin/${path}`);await page.getByRole('heading',{name:heading,exact:true}).waitFor();assert.equal(await page.locator('.error-banner').count(),0);pass(`UI-ADMIN-${path.toUpperCase()}`,'Authenticated administration page rendered with real API data');}
 await page.getByRole('button',{name:'Выйти',exact:true}).click();await page.waitForURL(/\/login(?:\?|$)/);
 await login('acceptance-a');await page.goto(`http://127.0.0.1:8080/workspaces/${creds.a}`);await page.getByRole('button',{name:'Новый файл',exact:true}).waitFor();
 const file='UI-SMOKE-'+Date.now()+'.txt';await page.getByRole('button',{name:'Новый файл',exact:true}).click();await page.getByLabel('Путь относительно проекта').fill(file);await page.getByRole('dialog').getByRole('button',{name:'Сохранить',exact:true}).click();await page.getByRole('button',{name:file,exact:true}).click();await page.locator('.monaco-editor').waitFor({timeout:60000});
 await page.locator('.monaco-editor').click({position:{x:130,y:45}});await page.keyboard.press('Control+Home');await page.keyboard.type('Browser editor persistence check',{delay:15});await page.waitForFunction(()=>document.body.innerText.includes('1 несохранённых'));await page.keyboard.press('Control+s');await page.waitForFunction(()=>document.body.innerText.includes('Файл сохранён'));
 const content=await page.evaluate(async({id,file})=>{const r=await fetch(`/api/workspaces/${id}/files?type=read&path=${encodeURIComponent(file)}`);return(await r.json()).content;},{id:creds.a,file});assert.equal(content,'Browser editor persistence check');pass('UI-MONACO','File created in UI, edited in local Monaco, saved with Ctrl+S and read back through API');
 assert.equal(await page.locator('.workbench-terminal-toggle, .terminal-panel').count(),0);pass('UI-NO-TERMINAL','Workspace has no terminal controls');
 await page.screenshot({path:'/tmp/smaartex-ide.png'});
 await page.getByRole('button',{name:'Предпросмотр',exact:true}).click();const popupPromise=context.waitForEvent('page');await page.getByRole('button',{name:'Открыть preview',exact:true}).click();const popup=await popupPromise;await popup.waitForLoadState('domcontentloaded');await popup.getByText('PREVIEW_A',{exact:false}).waitFor({timeout:30000});assert.notEqual(new URL(popup.url()).hostname,new URL(page.url()).hostname);assert.equal(await popup.evaluate(()=>document.cookie),'');const cookies=await context.cookies(popup.url());assert.ok(!cookies.some(c=>c.name==='smaartex_session'||c.name==='session'));pass('UI-PREVIEW','Fresh ticket opens workspace-specific localhost origin in separate tab; app cookie inaccessible');await popup.close();
 assert.equal(errors.length,0,errors.join('\n'));pass('UI-JAVASCRIPT','No browser runtime errors across login, dashboard, admin pages, Monaco and preview');
 fs.writeFileSync('/tmp/smaartex-browser-results.json',JSON.stringify(checks,null,2));
}catch(error){await page.screenshot({path:'/tmp/smaartex-ui-failure.png'});console.log('UI errors',errors);console.log('UI banners',await page.locator('.error-banner').allTextContents());throw error;}finally{await browser.close();}

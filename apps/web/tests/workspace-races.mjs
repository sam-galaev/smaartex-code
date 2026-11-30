// Run against a local Next server. Every API and workspace socket is a fixture.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.WORKBENCH_TEST_URL || 'http://localhost:3100';
const workspace = { id: 'race-fixture', status: 'running', name: 'Fixture' };
const base = '/api/workspaces/' + workspace.id;
let browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function fixture(t, { intercept, archives = [], mobile = false, onSocket, initialStatus = "running", beforeNavigate } = {}) {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1500, height: 980 } });
  t.after(() => page.close());
  page.setDefaultTimeout(30000);
  const requests = [];
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
  await page.routeWebSocket('**/ws/workspaces/**', ws => onSocket?.(ws));
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    requests.push({ path, method: req.method(), query: url.search, passive: req.headers()["x-smaartex-passive"] === "1" });
    const custom = await intercept?.(url, req);
    if (custom !== undefined) return route.fulfill({ json: custom });
    let json;
    if (path === '/api/me') json = { user: { id: 'fixture-user', username: 'fixture', role: 'user', timezone: 'UTC' } };
    else if (path === '/api/workspaces') json = { workspaces: [workspace] };
    else if (path === base) json = { workspace };
    else if (path === base + '/files') json = url.searchParams.get('type') === 'read' ? { content: 'disk content' } : { entries: ['a.txt', 'b.txt', 'alpha', 'beta'].map(name => ({ name, type: name.endsWith('.txt') ? 'file' : 'directory' })) };
    else if (path.endsWith('/changes')) json = { isRepo: true, revision: 'fixture', files: [] };
    else if (path.endsWith('/codex/archives')) json = { archives };
    else if (path.endsWith('/codex/threads')) json = { threads: [] };
    else if (path.endsWith('/codex/archive-transfers/job')) json = { transfer: { status: 'preparing' } };
    else json = {};
    return route.fulfill({ json });
  });
  await beforeNavigate?.(page);
  await page.goto(origin + '/workspaces/' + workspace.id, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.getByText(initialStatus === 'running' ? 'Среда запущена' : 'Среда остановлена. Файлы и история сохранены.', { exact: true }).waitFor({ state: 'attached' });
  return { page, requests };
}

async function filesTab(page) {
  await page.getByRole('tab', { name: 'Файлы' }).click();
}

async function edit(page, text) {
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(text);
  await page.locator('.dirty-dot').waitFor();
}

test('overlapping opens create one tab per file and preserve the last selection', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { page, requests } = await fixture(t, { intercept: async url => {
    if (url.searchParams.get('type') === 'read' && url.searchParams.get('path') === 'a.txt') {
      started.resolve(); await release.promise;
    }
  }});
  await filesTab(page);
  const first = page.getByTitle('a.txt', { exact: true });
  await first.click(); await started.promise; await first.click();
  await page.getByTitle('b.txt', { exact: true }).click();
  await page.locator('.editor-tab.active').getByText('b.txt').waitFor();
  release.resolve();
  await page.locator('.editor-tab').getByText('a.txt').first().waitFor();
  assert.equal(requests.filter(r => r.query.includes('type=read') && r.query.endsWith('a.txt')).length, 1);
  assert.equal(await page.locator('.editor-tab').count(), 2);
  assert.match(await page.locator('.editor-tab.active').textContent(), /b\.txt/);
});

test('explicit reload restores Monaco when the server still holds the last saved bytes', async t => {
  const { page } = await fixture(t);
  await filesTab(page);
  await page.getByTitle('a.txt', { exact: true }).click();
  await edit(page, 'discarded');
  page.once('dialog', dialog => dialog.accept());
  await page.getByTitle('Перезагрузить файл').click();
  await page.locator('.dirty-dot').waitFor({ state: 'detached' });
  await page.waitForFunction(() => !document.querySelector('.monaco-editor .view-lines')?.textContent.includes('discarded'), null, { timeout: 3000 });
});

test('edits made after requesting a reload survive its response', async t => {
  let reads = 0;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { page } = await fixture(t, { intercept: async url => {
    if (url.searchParams.get('type') === 'read' && ++reads === 2) {
      started.resolve(); await release.promise; return { content: 'replacement' };
    }
  }});
  await filesTab(page); await page.getByTitle('a.txt', { exact: true }).click();
  await page.getByTitle('Перезагрузить файл').click(); await started.promise;
  await edit(page, 'newedit');
  const done = page.waitForResponse(res => res.url().includes('type=read'));
  release.resolve(); await (await done).finished();
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await page.locator('.dirty-dot').count(), 1);
  assert.match(await page.locator('.monaco-editor .view-lines').textContent(), /newedit/);
});

test('two independent directory expansions both survive a delayed listing', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { page } = await fixture(t, { intercept: async url => {
    const path = url.searchParams.get('path');
    if (path === 'alpha' || path === 'beta') {
      if (path === 'alpha') { started.resolve(); await release.promise; }
      return { entries: [{ name: path + '.txt', type: 'file' }] };
    }
  }});
  await filesTab(page);
  await page.getByTitle('alpha', { exact: true }).click(); await started.promise;
  await page.getByTitle('beta', { exact: true }).click();
  await page.getByText('beta.txt', { exact: true }).waitFor();
  release.resolve(); await page.getByText('alpha.txt', { exact: true }).waitFor();
  assert.equal(await page.getByText('beta.txt', { exact: true }).count(), 1);
});

test('archive transfer polling releases requests when navigating away within the app', async t => {
  const first = Promise.withResolvers();
  const { page, requests } = await fixture(t, {
    archives: [{ id: 'archive', title: 'Local archive', policy_version: 0, transfer_request_id: 'job', transfer_status: 'preparing' }],
    intercept: async url => { if (url.pathname.endsWith('/archive-transfers/job')) first.resolve(); },
  });
  await first.promise;
  await page.getByRole('link', { name: 'Все проекты' }).click();
  await page.waitForURL('**/dashboard');
  await page.locator('.workbench').waitFor({ state: 'hidden' });
  const count = () => requests.filter(r => r.path.endsWith('/archive-transfers/job')).length;
  const atExit = count();
  await page.clock.install(); await page.clock.runFor(3100);
  // A timer registered before a mock clock was installed may remain native.
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(count(), atExit);
});

test('dashboard navigation and hidden mobile panels release background reads', async t => {
  const { page, requests } = await fixture(t, { mobile: true });
  const changes = () => requests.filter(r => r.path.endsWith('/changes')).length;
  // The mobile workbench initially shows chat.
  assert.equal(await page.locator('.workbench-inspector').isVisible(), false);
  assert.equal(changes(), 0);
  await page.getByRole('button', { name: 'Проект', exact: true }).click();
  await page.getByText('Рабочая папка без изменений').waitFor();
  const visibleReads = changes();
  await page.getByRole('button', { name: 'Чат', exact: true }).click();
  const onReveal = page.waitForResponse(res => res.url().endsWith('/changes'));
  await page.getByRole('button', { name: 'Проект', exact: true }).click();
  await onReveal;
  assert.equal(changes(), visibleReads + 1);
});

test('a save shortcut during an earlier write persists the newest draft last', async t => {
  const firstPut = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  let disk = 'disk content', writes = 0;
  const { page } = await fixture(t, { intercept: async (url, req) => {
    if (req.method() === 'PUT') {
      if (++writes === 1) { firstPut.resolve(); await releaseFirst.promise; }
      disk = req.postDataJSON().content;
      return { ok: true };
    }
    if (url.searchParams.get('type') === 'read') return { content: disk };
  }});
  await filesTab(page); await page.getByTitle('a.txt', { exact: true }).click();
  await edit(page, 'first');
  await page.getByTitle('Сохранить (Ctrl+S)').click(); await firstPut.promise;
  await edit(page, 'last');
  await page.keyboard.press('ControlOrMeta+s');
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  releaseFirst.resolve();
  await page.waitForFunction(() => !document.querySelector('.breadcrumb-actions .busy'));
  assert.equal(writes, 2);
  assert.match(disk, /firstlast/);
  assert.equal(await page.locator('.dirty-dot').count(), 0);
});

test('a hidden browser tab releases workspace status polls and refreshes immediately on return', async t => {
  const { page, requests } = await fixture(t);
  const count = () => requests.filter(r => r.path === base).length;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const before = count();
  // Observe one real five-second workspace heartbeat period.
  await new Promise(resolve => setTimeout(resolve, 5300));
  assert.equal(count(), before);
  const revealed = page.waitForRequest(req => new URL(req.url()).pathname === base, { timeout: 1500 });
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await revealed;
});

test('navigation between projects drops file tabs and previous project reads', async t => {
  const second = { ...workspace, id: 'second-fixture', name: 'Second fixture' };
  const { page } = await fixture(t, { intercept: async url => {
    if (url.pathname === '/api/workspaces') return { workspaces: [workspace, second] };
    if (url.pathname === '/api/workspaces/' + second.id) return { workspace: second };
  }});
  await filesTab(page);
  await page.getByTitle('a.txt', { exact: true }).click();
  await page.locator('.editor-tab.active').getByText('a.txt').waitFor();
  await page.getByRole('link', { name: 'Second fixture' }).click();
  await page.waitForURL('**/workspaces/second-fixture');
  await page.locator('.ide-topbar strong').filter({ hasText: 'Second fixture' }).waitFor();
  await filesTab(page);
  assert.equal(await page.locator('.editor-tab').count(), 0);
});

test('an earlier directory listing cannot replace a newer refresh', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let state = 'initial';
  const { page } = await fixture(t, { intercept: async url => {
    if (!url.pathname.endsWith('/files') || url.searchParams.get('path') !== '') return;
    const name = state + '.txt';
    if (state === 'older') { started.resolve(); await release.promise; }
    return { entries: [{ name, type: 'file' }] };
  }});
  await filesTab(page);
  await page.getByTitle('initial.txt').waitFor();
  const refresh = page.locator('.workbench-file-tree').getByTitle('Обновить', { exact: true });
  state = 'older';
  const request = page.waitForRequest(req => req.url().includes('/files?path='));
  await refresh.click(); await started.promise;
  const older = await request;
  state = 'newer';
  await refresh.click(); await page.getByTitle('newer.txt').waitFor();
  release.resolve(); await (await older.response())?.finished();
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await page.getByTitle('older.txt').count(), 0);
  assert.equal(await page.getByTitle('newer.txt').count(), 1);
});

for (const state of ['active', 'completed', 'replaced']) {
  test('late interrupt acknowledgment respects the ' + state + ' turn', async t => {
    let socket, sequence = 0;
    const thread = { id: 'thread', codex_thread_id: 'native', title: 'Observed thread', turns: [] };
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const { page } = await fixture(t, {
      onSocket: ws => { socket = ws; ws.send(JSON.stringify({ method: 'runtime/connected', sequence: 0, params: { busy: false, epoch: 'test', threads: {} } })); },
      intercept: async (url, req) => {
        if (url.pathname.endsWith('/codex/threads')) return { threads: [thread] };
        if (url.pathname.endsWith('/codex/threads/thread')) return { thread };
        if (url.pathname.endsWith('/codex/threads/thread/interrupt')) {
          assert.equal(req.postDataJSON().turnId, 'first-turn');
          started.resolve(); await release.promise;
          return {};
        }
      },
    });
    const event = (method, turn) => socket.send(JSON.stringify({ method, sequence: ++sequence, params: { threadId: 'native', turn, busy: method === 'turn/started' } }));
    await page.getByRole('button', { name: thread.title, exact: true }).click();
    await page.locator('.codex-heading .tiny-dot.green').waitFor();
    await page.locator('.chat-messages .codex-empty').waitFor();
    event('turn/started', { id: 'first-turn', status: 'inProgress' });
    await page.getByLabel('Остановить Codex').click();
    await started.promise;
    if (state !== 'active') {
      thread.turns = [{ id: 'first-turn', status: 'interrupted', items: [] }];
      const synced = page.waitForResponse(res => res.url().endsWith('/codex/threads/thread') && res.request().method() === 'GET');
      event('turn/completed', thread.turns[0]);
      await (await synced).finished();
      await page.getByText('Остановлено', { exact: true }).waitFor();
      if (state === 'replaced') {
        event('turn/started', { id: 'next-turn', status: 'inProgress' });
        await page.getByText('Codex работает…', { exact: true }).waitFor();
      }
    }
    const ack = page.waitForResponse(res => res.url().endsWith('/interrupt'));
    release.resolve(); await (await ack).finished();
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const label = state === 'active' ? 'Останавливаем…' : state === 'completed' ? 'Остановлено' : 'Codex работает…';
    assert.equal(await page.locator('.turn-result, .turn-progress').textContent(), label);
  });
}

test('idle sleep: a stopped workspace loads without reading files, starting a bridge or probing policy', async t => {
  const connected = [];
  const { requests } = await fixture(t, {
    initialStatus: 'stopped',
    intercept: async url => url.pathname === base ? { workspace: { ...workspace, status: 'stopped' } } : undefined,
    onSocket: ws => connected.push(ws),
  });
  assert.equal(connected.length, 0);
  assert.deepEqual(requests.filter(r => ['/policy', '/files', '/changes', '/preview', '/preview-ticket'].some(route => r.path === base + route)), []);
});

test('idle sleep: untouched running views and reconnect reads are passive, real input is coalesced', async t => {
  const thread = { id: 'stored', codex_thread_id: 'native', title: 'Stored draft', draft: '', turns: [] };
  let ticketReads = 0;
  const { page, requests } = await fixture(t, {
    beforeNavigate: page => page.addInitScript(id => localStorage.setItem('smaartex:session:' + id, 'stored'), workspace.id),
    intercept: async (url, req) => {
      if (url.pathname === base + '/codex/threads') return { threads: [thread] };
      if (url.pathname === base + '/codex/threads/stored') return { thread };
      if (url.pathname === base + '/changes') return { isRepo: true, revision: 'test', files: [{ path:'a.txt', unstaged:true, status:'M' }] };
      if (url.pathname === base + '/preview') return { command:'fixture', status:'running', target:'shell', port:3000, log:'' };
      if (url.pathname === base + '/preview-ticket') { ++ticketReads; return { url: 'http://fixture.invalid/' }; }
      if (url.pathname === base + '/activity') { assert.deepEqual(req.postDataJSON(), {}); return { ok: true }; }
    },
  });
  await page.getByRole('button', { name: 'Stored draft', exact:true }).waitFor();
  await page.getByTitle('a.txt', { exact:true }).first().waitFor({ state:'attached' });
  await page.waitForFunction(() => document.querySelector('.diff-title') !== null);
  assert.equal(requests.filter(r => r.path === base + '/activity').length, 0);
  await page.getByRole('tab', { name:'Превью' }).click();
  await page.getByTitle('Превью проекта').waitFor({ state:'attached' });
  assert.equal(ticketReads, 1);
  await page.getByRole('tab', { name:'Файлы' }).click();
  await page.getByTitle('a.txt', { exact:true }).filter({visible:true}).click();
  await edit(page, 'local-only');
  const passive = requests.filter(r => ['/files','/policy','/changes','/diff','/preview','/preview-ticket','/codex/threads/stored'].some(route=>r.path===base+route) && !(r.path.endsWith('/files') && r.query.includes('type=read')));
  assert.ok(passive.length >= 5);
  assert.deepEqual(passive.filter(r=>!r.passive), []);
  assert.equal(requests.filter(r=>r.path===base+'/activity').length,1);
  assert.equal(requests.filter(r=>r.method==='PUT').length,0);
  assert.equal(requests.find(r=>r.path.endsWith('/files') && r.query.includes('type=read')).passive,false);
});

test('idle sleep: open Monaco and unsent chat survive sleep, explicit wake and save', async t => {
  const thread = { id:'draft', codex_thread_id:'native', title:'Draft thread', draft:'', turns:[] };
  let runtime = 'running', disk = 'disk content', writes = 0, starts = 0;
  const sockets = [];
  const { page, requests } = await fixture(t, {
    onSocket: ws => { sockets.push(ws); ws.send(JSON.stringify({ method:'runtime/connected', sequence:0, params:{epoch:'fixture', busy:false,threads:{}} })); },
    intercept: async (url,req) => {
      if (url.pathname === base) return { workspace:{...workspace,status:runtime} };
      if (url.pathname === base+'/start') { starts++; runtime='running'; return {ok:true}; }
      if (url.pathname === base+'/codex/threads') return {threads:[thread]};
      if (url.pathname === base+'/codex/threads/draft') {
        if(req.method()==='PATCH') Object.assign(thread,req.postDataJSON());
        return {thread};
      }
      if (url.pathname === base+'/files') {
        if (req.method()==='PUT') { ++writes; disk=req.postDataJSON().content; return {ok:true}; }
        if (url.searchParams.get('type')==='read') return {content:disk};
      }
    },
  });
  await page.getByRole('button',{name:'Draft thread'}).click();
  await page.getByLabel('Задача для Codex').fill('unsent chat');
  await filesTab(page); await page.getByTitle('a.txt',{exact:true}).click(); await edit(page,' local draft');
  runtime='stopped';
  const status=page.waitForResponse(res=>new URL(res.url()).pathname===base);
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await status;
  await page.getByText('Среда остановлена. Файлы и история сохранены.').waitFor();
  assert.equal(await page.locator('.dirty-dot').count(),1);
  assert.match(await page.locator('.monaco-editor .view-lines').textContent(),/local\s+draft/);
  assert.equal(await page.getByLabel('Задача для Codex').inputValue(),'unsent chat');
  assert.equal(starts,0); assert.equal(writes,0); assert.equal(disk,'disk content');
  const before=sockets.length;
  await page.getByRole('banner').getByRole('button',{name:'Запустить',exact:true}).click();
  await page.getByText('Среда запущена',{exact:true}).waitFor();
  await page.locator('.codex-heading .tiny-dot.green').waitFor();
  assert.equal(sockets.length,before+1);
  assert.equal(await page.getByLabel('Задача для Codex').inputValue(),'unsent chat');
  assert.equal(writes,0);
  await page.getByTitle('Сохранить (Ctrl+S)').click();
  await page.locator('.dirty-dot').waitFor({state:'detached'});
  assert.equal(starts,1); assert.equal(writes,1); assert.equal(disk,'disk content local draft');
  assert.equal(requests.filter(r=>r.path.endsWith('/turn')).length,0);
});

test('idle sleep: hidden-tab websocket loss waits for reveal before reconnecting', async t => {
  const sockets = [];
  const { page } = await fixture(t, {onSocket: ws => sockets.push(ws)});
  await page.locator('.codex-heading .tiny-dot.green').waitFor();
  await page.evaluate(() => {
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const before = sockets.length;
  sockets.at(-1).close({ code:1012, reason:'fixture network restart' });
  await page.locator('.codex-heading .tiny-dot.green').waitFor({state:'detached'});
  await new Promise(resolve => setTimeout(resolve,1350));
  assert.equal(sockets.length,before);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('.codex-heading .tiny-dot.green').waitFor();
  assert.equal(sockets.length,before+1);
});

test('idle sleep: status heartbeats do not renew activity while typing renews a later interval', async t => {
  const { page, requests } = await fixture(t, { beforeNavigate: page => page.clock.install() });
  const activity = () => requests.filter(r => r.path === base + '/activity').length;
  const prompt = page.getByLabel('Задача для Codex');
  const first = page.waitForResponse(res => res.url().endsWith('/activity'));
  await prompt.click();
  await first;
  await page.keyboard.type('local');
  assert.equal(activity(), 1);
  await page.clock.fastForward(30001);
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new KeyboardEvent('keydown',{ key:'e',bubbles:true }));
  });
  assert.equal(activity(), 1);
  const second = page.waitForResponse(res => res.url().endsWith('/activity'));
  await page.keyboard.type(' draft');
  await second;
  assert.equal(activity(), 2);
  assert.equal(await prompt.inputValue(),'local draft');
  assert.equal(requests.filter(r => r.method==='PUT' || r.path.endsWith('/turn')).length,0);
});

// UI contract test against a local Next app; all project/API data stays in this fixture.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs');
import assert from 'node:assert/strict';
const origin = process.env.WORKBENCH_TEST_URL || 'http://localhost:3100';
const previewOrigin = process.env.WORKBENCH_TEST_PREVIEW_URL || 'http://preview.smaartex.localhost:8081';
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 1500, height: 980 } });
const page = await context.newPage();
page.setDefaultTimeout(30000);
const errors = [], requests = [], sockets = new Set(), socketHistory = [];
page.on('pageerror', (e) => errors.push(e.message));
const workspace = { id: 'test-project', name: 'Smaartex Studio', status: 'running', preview_port: 3000, idle_sleep: true };
const threads = [
  { id: 'session-one', codex_thread_id: 'codex-one', title: 'Главная страница', planning: false, draft: '', review_drafts: [], turns: [] },
  { id: 'session-two', codex_thread_id: 'codex-two', title: 'Обсуждение дизайна', planning: true, draft: 'Сохранившийся черновик', review_drafts: [], turns: [] },
];
const archives = [{ id: 'legacy-archive', title: 'Архив до смены политики', policy_version: 0 }, { id: 'empty-archive', title: 'Пустой архив', policy_version: 0 }];
const archivedThreads = {
  'legacy-archive': { id: 'legacy-archive', codex_thread_id: 'native-legacy', title: 'Архив до смены политики', archived: true, turns: [{ id: 'old-turn', status: 'completed', items: [{ id: 'old-user', type: 'userMessage', text: 'Старый запрос из архива' }, { id: 'old-answer', type: 'agentMessage', text: 'Старый ответ только для чтения' }] }] },
  'empty-archive': { id: 'empty-archive', codex_thread_id: 'native-empty', title: 'Пустой архив', archived: true, turns: [] },
};
let changes = { isRepo: true, branch: 'main', remote: 'https://github.com/example/studio.git', revision: 'revision-1', files: [{ path: 'README.md', status: 'M', staged: false, unstaged: true, untracked: false, additions: 1, deletions: 1 }] };
let preview = { command: '', suggestedCommand: 'npm run dev -- --hostname 0.0.0.0 --port 3000', target: 'shell', port: 3000, status: 'stopped', log: '', managed: false };
let fileContent = '# Original\n', sequence = 0, socketBusy = false, onNextSocket = null;
let holdThreadRead = false, resolveDeferredRead, markDeferredReadStarted;
let deferredReadStarted = new Promise((resolve) => { markDeferredReadStarted = resolve; });
function deferNextThreadRead() {
  deferredReadStarted = new Promise((resolve) => { markDeferredReadStarted = resolve; });
  holdThreadRead = true;
  return deferredReadStarted;
}
function event(method, params) { for (const ws of sockets) ws.send(JSON.stringify({ method, params, sequence: ++sequence })); }
await page.routeWebSocket('**/ws/workspaces/**/codex', (ws) => {
  sockets.add(ws);
  socketHistory.push(ws);
  if (onNextSocket) { const callback = onNextSocket; onNextSocket = null; callback(ws); }
  setTimeout(() => ws.send(JSON.stringify({ method: 'runtime/connected', sequence: 0, params: { busy: socketBusy, epoch: 'test', threads: {} } })), 30);
  ws.onClose(() => sockets.delete(ws));
});
await page.route(`${previewOrigin}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>Preview ready</h1>' }));
await page.route('**/api/**', async (route) => {
  const request = route.request(), url = new URL(request.url()), path = url.pathname;
  const method = request.method(), body = request.postDataJSON();
  requests.push({ path, method, body, query: url.search });
  const reply = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
  if (path === '/api/me') return reply({ user: { id: 'test-user', username: 'designer', role: 'admin', timezone: 'UTC' }, csrfToken: 'fixture' });
  if (path === '/api/workspaces') return reply({ workspaces: [workspace, { ...workspace, id: 'other-project', name: 'Другой проект', status: 'stopped' }] });
  const base = `/api/workspaces/${workspace.id}`;
  if (path === base) return reply({ workspace });
  if (path === `${base}/activity` && method === 'POST') return reply({ ok: true });
  if (path === `${base}/stop`) { workspace.status = 'stopped'; return reply({ ok: true }); }
  if (path === `${base}/start`) { workspace.status = 'running'; return reply({ ok: true }); }
  if (path === `${base}/policy`) return reply({ files: [], approved: true });
  if (path === `${base}/codex/threads`) return reply({ threads });
  if (path === `${base}/codex/archives`) return reply({ archives });
  const threadId = path.match(/\/codex\/threads\/([^/]+)$/)?.[1];
  if (threadId) {
    const thread = threads.find((t) => t.id === threadId) || archivedThreads[threadId];
    if (method === 'GET' && holdThreadRead && threadId === 'session-one') {
      holdThreadRead = false;
      const snapshot = structuredClone(thread);
      markDeferredReadStarted();
      await new Promise((resolve) => { resolveDeferredRead = resolve; });
      return reply({ thread: { ...snapshot, activeTurn: 'late-rpc-turn' } });
    }
    if (method === 'PATCH') { Object.assign(thread, body); if (body.reviewDrafts) thread.review_drafts = body.reviewDrafts; }
    return reply({ thread });
  }
  if (path.endsWith('/turn')) return reply({ turn: { id: 'test-turn', status: 'inProgress' }, codex_thread_id: 'codex-one' });
  if (path === `${base}/changes`) return reply(changes);
  if (path === `${base}/diff`) return reply({ path: 'README.md', revision: changes.revision, diff: 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Original\n+# Updated\n' });
  if (path === `${base}/git/action`) {
    assert.equal(body.expectedRevision, changes.revision);
    if (body.action === 'stage') changes.files[0] = { ...changes.files[0], staged: true, unstaged: false };
    if (body.action === 'unstage') changes.files[0] = { ...changes.files[0], staged: false, unstaged: true };
    if (body.action === 'commit') changes.files = [];
    changes.revision = `revision-${requests.length}`;
    return reply({ ok: true, changes, output: '' });
  }
  if (path === `${base}/git`) return reply({ authorName: 'Test', authorEmail: 'test@example.com' });
  if (path === `${base}/files`) {
    if (method === 'PUT') { fileContent = body.content; return reply({ ok: true }); }
    if (url.searchParams.get('type') === 'read') return reply({ content: fileContent });
    return reply({ entries: [{ name: 'README.md', path: 'README.md', type: 'file' }] });
  }
  if (path === `${base}/preview`) { if (method === 'PUT') Object.assign(preview, body); return reply(preview); }
  if (path === `${base}/preview/start`) { preview = { ...preview, status: 'running', managed: true, log: 'Ready on :3000' }; return reply(preview); }
  if (path === `${base}/preview/stop`) { preview = { ...preview, status: 'stopped', managed: false }; return reply(preview); }
  if (path === `${base}/preview-ticket`) return reply({ url: `${previewOrigin}/?ticket=fixture` });
  return reply({ error: `Unhandled fixture route ${method} ${path}` }, 404);
});
try {
  await page.goto(`${origin}/workspaces/test-project`, { waitUntil: "domcontentloaded", timeout: 120000 });
  await page.getByRole('button', { name: 'Главная страница', exact: true }).click();
  await page.locator('.codex-heading .tiny-dot.green').waitFor();
  const historyReadCount = () => requests.filter((request) => request.method === 'GET' && request.path.endsWith('/codex/threads/session-one')).length;
  const initialHistoryReads = historyReadCount();
  const heldInitialRead = deferNextThreadRead();
  await page.getByRole('button', { name: 'Главная страница', exact: true }).click();
  await heldInitialRead;
  const beforeCoalescedRead = historyReadCount();
  threads[0].turns = [{ id: 'fresh-turn', status: 'completed', items: [{ id: 'fresh-final', type: 'agentMessage', text: 'Свежий ответ после завершения' }] }];
  event('runtime/connected', { busy: false, epoch: 'test', threads: {} });
  event('turn/completed', { threadId: 'codex-one', turn: { id: 'fresh-turn', status: 'completed' }, busy: false });
  await page.getByText('Ответ завершён', { exact: true }).waitFor();
  assert.equal(historyReadCount(), beforeCoalescedRead, 'concurrent and forced reads should share the inflight request');
  resolveDeferredRead();
  await page.getByText('Свежий ответ после завершения', { exact: true }).waitFor();
  assert.equal(historyReadCount(), initialHistoryReads + 2, 'completion during an inflight read should cause exactly one fresh follow-up');
  await page.getByLabel('Задача для Codex').fill('Черновик первой сессии');
  await page.getByRole('button', { name: 'Обсуждение дизайна', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Задача для Codex"]').value === 'Сохранившийся черновик');
  await page.getByRole('button', { name: 'Главная страница', exact: true }).click();
  assert.equal(await page.getByLabel('Задача для Codex').inputValue(), 'Черновик первой сессии');
  assert.equal(await page.locator('.workbench-terminal-toggle').count(), 0);
  await page.getByText('GPT-6 Astra · medium', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Модель Codex').count(), 0);
  assert.equal(await page.getByLabel('Уровень рассуждения').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Планирование' }).getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('.workbench-sessions .thread-row').count(), 4);
  assert.equal(await page.locator('.workbench-chat .thread-row').count(), 0);
  await page.getByRole('button', { name: 'Обсуждение дизайна', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Планирование' }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: 'Архив до смены политики', exact: true }).click();
  await page.getByText('Старый ответ только для чтения', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Задача для Codex').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Планирование' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Выполнить план' }).count(), 0);
  await page.getByRole('button', { name: 'Пустой архив', exact: true }).click();
  assert.equal(await page.getByLabel('Задача для Codex').isDisabled(), true);
  assert.equal(await page.locator('.prompt-hints').count(), 0);
  await page.getByRole('button', { name: 'Главная страница', exact: true }).click();

  await page.getByRole('button', { name: 'Добавить README.md в коммит', exact: true }).click();
  await page.getByRole('button', { name: 'Сохранить в Git', exact: true }).waitFor({ state: 'visible' });
  // Stage refresh is asynchronous; visibility alone does not mean it has finished.
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((button) => button.textContent.trim() === 'Сохранить в Git' && !button.disabled));
  assert.equal(await page.getByRole('button', { name: 'Сохранить в Git', exact: true }).isEnabled(), true);
  await page.getByRole('button', { name: 'В коммите', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.diff-scope [aria-pressed="true"]')?.textContent === 'В коммите');
  await page.getByRole('button', { name: 'Все', exact: true }).click();
  await page.getByRole('button', { name: 'Замечание к строке 1', exact: true }).last().click();
  await page.getByLabel('Что нужно изменить?').fill('Сделай заголовок понятнее');
  await page.getByRole('button', { name: 'Добавить замечание', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить замечания в сообщение', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Задача для Codex"]').value.includes('Сделай заголовок понятнее'));
  assert.match(await page.getByLabel('Задача для Codex').inputValue(), /README.md:1.*\nСделай заголовок понятнее/s);
  assert.equal(threads[0].review_drafts.length, 1);
  changes.revision = 'revision-after-external-edit';
  await page.getByRole('button', { name: 'Обновить изменения', exact: true }).click();
  await page.getByRole('button', { name: 'Перепривязать к строке', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Добавить замечания в сообщение', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Перепривязать к строке', exact: true }).click();
  await page.getByRole('button', { name: 'Замечание к строке 1', exact: true }).last().click();
  assert.equal(await page.getByLabel('Что нужно изменить?').inputValue(), 'Сделай заголовок понятнее');
  await page.getByRole('button', { name: 'Добавить замечание', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.review-stale'));
  assert.equal(threads[0].review_drafts.length, 1);
  assert.equal(threads[0].review_drafts[0].revision, changes.revision);


  await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
  await page.locator('.file-label').filter({ hasText: 'README.md' }).click();
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('Unsaved editor draft');
  await page.waitForFunction(() => document.querySelector('.dirty-dot'));
  await page.getByRole('button', { name: 'Обсуждение дизайна', exact: true }).click();
  await page.getByRole('tab', { name: 'Изменения', exact: true }).click();
  await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
  assert.equal(await page.locator('.dirty-dot').count(), 1);
  await page.waitForFunction(() => document.querySelector('.monaco-editor .view-lines')?.textContent.includes('Unsaved'));
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('link', { name: 'Другой проект', exact: true }).click();
  assert.match(page.url(), /test-project$/);
  await page.getByRole('button', { name: 'Сохранить (Ctrl+S)', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.dirty-dot'));
  assert.match(fileContent, /Unsaved editor draft/);

  assert.ok(!requests.some((r) => r.path.endsWith('/preview') || r.path.endsWith('/preview-ticket')), 'hidden preview must stay idle until selected');
  await page.getByRole('tab', { name: 'Превью', exact: true }).click();
  await page.getByRole('button', { name: /^Использовать:/ }).click();
  assert.match(await page.getByLabel('Команда запуска превью').inputValue(), /--hostname/);
  await page.getByRole('button', { name: 'Запустить сервер', exact: true }).click();
  await page.frameLocator('iframe[title="Превью проекта"]').getByRole('heading', { name: 'Preview ready' }).waitFor();
  await page.getByRole('button', { name: 'Журнал запуска', exact: true }).click();
  assert.match(await page.getByLabel('Журнал запуска').textContent(), /Ready/);

  await page.getByRole('button', { name: 'Главная страница', exact: true }).click();
  await page.getByLabel('Задача для Codex').fill('Черновик во время работы');
  event('runtime/activity', { busy: true });
  event('turn/started', { threadId: 'codex-one', turn: { id: 'active-turn' } });
  event('item/started', { threadId: 'codex-one', item: { id: 'persisted-reply', type: 'agentMessage', text: 'Ответ до остановки среды' } });
  await page.getByText('Ответ до остановки среды', { exact: true }).waitFor();
  const heldLateRead = deferNextThreadRead();
  event('runtime/connected', { busy: true, epoch: 'test', threads: { 'codex-one': { activeTurn: 'late-rpc-turn' } } });
  await heldLateRead;
  await page.getByRole('tab', { name: 'Изменения', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.agent-working'));
  assert.equal(await page.getByRole('button', { name: 'Сохранить в Git', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Остановить', exact: true }).click();
  await page.getByText('Среда остановлена. Файлы и история сохранены.').waitFor();
  const lateReadResponse = page.waitForResponse((response) => response.url().includes('/api/workspaces/test-project/codex/threads/session-one') && response.request().method() === 'GET');
  resolveDeferredRead();
  await lateReadResponse;
  await page.waitForTimeout(50);
  assert.equal(await page.getByText('В проекте выполняется другая задача. Можно читать сессии и готовить сообщение.').count(), 0);
  assert.equal(await page.getByText('Codex работает…').count(), 0);
  assert.equal(await page.getByText('Ответ до остановки среды', { exact: true }).count(), 1);
  assert.equal(await page.getByLabel('Задача для Codex').inputValue(), 'Черновик во время работы');
  await page.getByRole('banner').getByRole('button', { name: 'Запустить', exact: true }).click();
  await page.waitForFunction(() => document.body.textContent.includes('Среда запущена'));
  await page.waitForFunction(() => [...document.querySelectorAll('button[aria-label="Отправить задачу"]')].some((button) => !button.disabled));
  assert.equal(await page.getByText('В проекте выполняется другая задача. Можно читать сессии и готовить сообщение.').count(), 0);
  assert.equal(await page.getByText('Codex работает…').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Отправить задачу', exact: true }).isEnabled(), true);
  assert.equal(await page.getByLabel('Задача для Codex').inputValue(), 'Черновик во время работы');
  event('runtime/activity', { busy: true });
  await page.getByText('В проекте выполняется другая задача. Можно читать сессии и готовить сообщение.').waitFor();
  socketBusy = true;
  const reconnected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('busy websocket did not reconnect')), 10000);
    onNextSocket = (ws) => { clearTimeout(timer); resolve(ws); };
  });
  socketHistory.at(-1).close();
  await reconnected;
  await page.getByText('В проекте выполняется другая задача. Можно читать сессии и готовить сообщение.').waitFor();
  await page.getByRole('button', { name: 'Обсуждение дизайна', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Сохранить в Git', exact: true }).isDisabled(), true);
  event('runtime/requestUserInput', { threadId: 'codex-one', requestId: 'foreign-request', questions: [{ id: 'q', header: 'Wrong', question: 'Foreign question', options: [] }] });
  assert.equal(await page.getByText('Foreign question', { exact: true }).count(), 0);
  event('runtime/activity', { busy: false });
  event('turn/completed', { threadId: 'codex-one', turn: { id: 'active-turn', status: 'completed' }, busy: false });
  event('turn/plan/updated', { threadId: 'codex-two', plan: [{ step: 'Проверить интерфейс', status: 'completed' }, { step: 'Обновить страницу', status: 'inProgress' }] });
  await page.getByRole('tab', { name: 'Шаги', exact: true }).click();
  await page.getByText('Обновить страницу', { exact: true }).waitFor();
  event('item/completed', { threadId: 'codex-two', item: { id: 'plan-item', type: 'plan', text: '1. Обновить страницу\n2. Проверить тесты' } });
  await page.getByRole('button', { name: 'Выполнить план', exact: true }).waitFor();
  await page.screenshot({ path: '/tmp/smaartex-workbench-desktop.png' });

  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: 'Чат', exact: true }).click();
  assert.equal(await page.locator('.workbench-chat').isVisible(), true);
  await page.getByRole('button', { name: 'Проект', exact: true }).click();
  assert.equal(await page.locator('.workbench-inspector').isVisible(), true);
  await page.getByRole('tab', { name: 'Превью', exact: true }).click();
  await page.screenshot({ path: '/tmp/smaartex-workbench-mobile.png' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(errors.length, 0, errors.join('\n'));
  assert.ok(requests.some((r) => r.path.endsWith('/diff') && r.query.includes('scope=staged')));
  console.log(JSON.stringify({ passed: true, checks: ['layout and portals', 'session drafts', 'history single flight and completion refresh', 'stage and diff versions', 'line comments, stale rejection and rebinding', 'Monaco dirty protection', 'preview lifecycle and iframe', 'busy across sessions', 'foreign question isolation', 'plan steps and execution card', 'mobile overflow'], apiRequests: requests.length, browserErrors: errors }));
} finally { await browser.close(); }

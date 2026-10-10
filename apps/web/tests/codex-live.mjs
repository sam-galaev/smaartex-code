import { chromium } from '/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';

// Real OAuth-backed browser acceptance. Never serialize credentials, cookies,
// authorization headers, or raw runtime events into this report.
const creds = JSON.parse(fs.readFileSync('/srv/smaartex-code/secrets/app/acceptance-state.json', 'utf8'));
const workspace = 'f642cb74-d1dc-4428-8f88-bf6198b43be4';
const origin = 'http://127.0.0.1:8080';
const base = `/api/workspaces/${workspace}`;
const startedAt = new Date().toISOString();
const marker = `UI_CODEX_LIVE_${Date.now()}`;
const prompt = `Browser acceptance ${marker}. Delegate to one child using gpt-6-luna, medium reasoning, and fork_turns none. Have Luna create only /workspace/ui-codex-live.txt containing exactly ${marker} and a newline. Do not change other files or Git state. Return a brief report naming the file and marker; no source or logs.`;
const checks = [];
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium_headless_shell-1194/chrome-linux/headless_shell',
  headless: true,
  args: ['--no-sandbox'],
});
const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
const page = await context.newPage();
const errors = [];
let startedByTest = false;
let deltaCount = 0;
let completedStatus = null;
let tracking = false;
let failed = false;
page.on('pageerror', () => errors.push('Browser runtime error'));
page.on('websocket', socket => {
  if (!socket.url().includes(`/ws/workspaces/${workspace}/codex`)) return;
  socket.on('framereceived', frame => {
    if (!tracking) return;
    let event;
    try { event = JSON.parse(String(frame.payload)); } catch { return; }
    if (event.method === 'item/agentMessage/delta') deltaCount++;
    if (event.method === 'turn/completed') completedStatus = event.params?.turn?.status;
  });
});
function pass(id, evidence) {
  checks.push({ id, status: 'PASS', evidence });
  console.log(`PASS ${id}: ${evidence}`);
}
async function api(path, method = 'GET') {
  return page.evaluate(async ({ path, method }) => {
    const me = await (await fetch('/api/me')).json();
    const response = await fetch(path, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
    return { status: response.status, data: await response.json() };
  }, { path, method });
}

try {
  await page.goto(`${origin}/login`);
  await page.getByLabel('Логин', { exact: true }).fill('acceptance-a');
  await page.getByLabel('Пароль', { exact: true }).fill(creds.password);
  await page.getByRole('button', { name: 'Войти в рабочую среду' }).click();
  await page.waitForURL('**/dashboard');
  const initial = await api(base);
  assert.equal(initial.status, 200, 'Cannot inspect own test workspace');
  if (initial.data.workspace.status !== 'running') {
    startedByTest = true;
    const start = await api(`${base}/start`, 'POST');
    assert.equal(start.status, 200, 'Cannot start own test workspace');
  }
  await page.goto(`${origin}/workspaces/${workspace}`);
  await page.getByLabel('Задача для Codex').waitFor();
  await page.waitForFunction(() => document.querySelector('.codex-heading .tiny-dot.green'));
  await page.getByText('GPT-6 Astra · medium', { exact: true }).waitFor({ timeout: 60000 });
  assert.equal(await page.getByLabel('Модель Codex').count(), 0);
  assert.equal(await page.getByLabel('Уровень рассуждения').count(), 0);
  await page.getByTitle('Новая сессия', { exact: true }).click();
  pass('UI-CODEX-MODEL', 'Authenticated acceptance-a browser connected to real Codex websocket; new root session is fixed to GPT-6 Astra · medium');
  await page.evaluate(() => {
    window.__codexLiveStreaming = false;
    window.__codexLiveObserver = new MutationObserver(() => {
      if (document.querySelector('.turn-progress') && [...document.querySelectorAll('.chat-message.assistant .markdown')].some(node => node.textContent.trim())) window.__codexLiveStreaming = true;
    });
    window.__codexLiveObserver.observe(document.querySelector('.chat-messages'), { subtree: true, childList: true, characterData: true });
  });
  tracking = true;
  console.log('UI_CODEX_TURN_START');
  await page.getByLabel('Задача для Codex').fill(prompt);
  await page.getByRole('button', { name: 'Отправить задачу', exact: true }).click();
  await page.waitForFunction(marker => [...document.querySelectorAll('.chat-message.assistant .markdown')].some(node => node.textContent.includes(marker)), marker, { timeout: 240000 });
  await page.waitForFunction(() => !document.querySelector('.turn-progress'), null, { timeout: 240000 });
  assert.equal(completedStatus, 'completed', 'Real model turn failed or completion event missing');
  assert.ok(deltaCount > 0, 'No live agent message delta observed');
  assert.ok(await page.evaluate(() => window.__codexLiveStreaming), 'Assistant output was not rendered during the active turn');
  pass('UI-CODEX-STREAM', `Real ChatGPT-plan turn completed; ${deltaCount} streamed message deltas and assistant text rendered while turn was active`);
  const file = await api(`${base}/files?type=read&path=ui-codex-live.txt`);
  assert.equal(file.status, 200, 'Codex output file missing');
  assert.equal(file.data.content, `${marker}\n`, 'Codex output file differs from requested exact content');
  await page.getByRole('button', { name: 'ui-codex-live.txt', exact: true }).waitFor({ timeout: 30000 });
  pass('UI-CODEX-FILE', 'Codex created the requested file with exact marker; refreshed file tree shows the new file');
  const title = await page.locator('.thread-select span').innerText();
  const before = await page.locator('.chat-message.assistant .markdown').allTextContents();
  await page.screenshot({ path: '/tmp/smaartex-codex-live.png' });
  tracking = false;
  await page.reload();
  await page.locator('.thread-select').click();
  await page.locator('.thread-list').getByRole('button', { name: title, exact: true }).click();
  await page.waitForFunction(marker => [...document.querySelectorAll('.chat-message.assistant .markdown')].some(node => node.textContent.includes(marker)), marker, { timeout: 60000 });
  assert.deepEqual(await page.locator('.chat-message.assistant .markdown').allTextContents(), before, 'Assistant history changed after browser reload');
  assert.ok((await page.locator('.chat-message.user .markdown').allTextContents()).some(text => text === prompt), 'User prompt missing from persisted history');
  pass('UI-CODEX-HISTORY', 'After browser reload the same session is selectable and preserves exact user prompt and assistant messages');
  assert.equal(errors.length, 0, 'Browser runtime errors occurred');
  assert.equal(await page.locator('.error-banner').count(), 0, 'Visible error banner after live Codex run');
  pass('UI-CODEX-JAVASCRIPT', 'No browser runtime errors or visible error banners across real inference and reload');
  console.log('UI_CODEX_TURN_DONE');
} catch {
  failed = true;
  checks.push({ id: 'UI-CODEX-LIVE', status: 'FAIL', evidence: 'A live browser assertion failed; no credentials or raw transcript are included' });
  await page.screenshot({ path: '/tmp/smaartex-codex-live-failure.png' }).catch(() => {});
  console.log(`UI_CODEX_LIVE_FAILED checksPassed=${checks.filter(check => check.status === 'PASS').length} deltaCount=${deltaCount} completedStatus=${completedStatus || 'missing'} runtimeErrors=${errors.length}`);
} finally {
  try {
    await page.goto(`${origin}/dashboard`);
    if (startedByTest) {
      const stopped = await api(`${base}/stop`, 'POST');
      assert.equal(stopped.status, 200, 'Test workspace stop failed');
      pass('UI-CODEX-CLEANUP', 'Closed workspace UI and stopped only the acceptance-a workspace started by this test');
    }
    await api('/api/auth/logout', 'POST');
  } catch {
    failed = true;
    checks.push({ id: 'UI-CODEX-CLEANUP', status: 'FAIL', evidence: 'Test workspace or session cleanup needs inspection' });
  }
  await context.close();
  await browser.close();
  fs.writeFileSync('/opt/smaartex-code/tests/browser-codex-live-evidence.json', JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), model: 'gpt-6-astra', workspace, checks }, null, 2) + '\n');
}
process.exitCode = failed ? 1 : 0;

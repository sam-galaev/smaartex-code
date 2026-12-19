import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const host = "127.0.0.1";
const port = process.env.EXAM_VERIFY_PORT || "18496";
const origin = `http://${host}:${port}`;
const primary = "smaartex_exam";
const legacy = "smaartex_legacy";
const restored = "smaartex_restored";
const project = `smaartex-code-verification-${process.pid}`;
const output = ".exam-run/evidence";
mkdirSync(output, { recursive: true, mode: 0o700 });
const stateDir = mkdtempSync(resolve(".exam-run", "verification-"));
const env = { ...process.env, COMPOSE_PROJECT_NAME: project, EXAM_PORT: port, EXAM_DATABASE: primary, EXAM_STATE_DIR: stateDir };
const report = { date: new Date().toISOString(), environment: "Chromium / Fastify / PostgreSQL 18 / separate Docker Compose project", tests: [] };
const stack = (args, options = {}) => execFileSync("exam/stack.sh", args, {
  env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options,
});
const postgres = (args, options = {}) => stack(["exec", "-T", "postgres", ...args], options);
const sql = (query, db = primary) => postgres([
  "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "smaartex_exam", "-d", db,
], { input: query, stdio: ["pipe", "pipe", "pipe"] }).trim();
const password = profile => readFileSync(`${stateDir}/password-${profile}`, "utf8").trim();
const getWorkspace = (db, id) => JSON.parse(sql(`
  SELECT row_to_json(w) FROM (
    SELECT id,name,owner_user_id,status,deleted_at,updated_at FROM workspaces WHERE id='${id}'
  ) AS w;`, db));
const eventCount = id => Number(sql(`
  SELECT count(*) FROM audit_log WHERE event='workspace.renamed' AND workspace_id='${id}';
`));
const snapshot = db => JSON.parse(sql(`
  SELECT json_build_object(
    'users', (SELECT json_agg(x ORDER BY id) FROM (SELECT id,username,role,timezone,disabled FROM users) x),
    'workspaces', (SELECT json_agg(x ORDER BY id) FROM workspaces x),
    'threads', (SELECT json_agg(x ORDER BY id) FROM codex_threads x),
    'audit', (SELECT json_agg(x ORDER BY id) FROM audit_log x)
  );
`, db));

async function waitForBackend() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      if ((await fetch(origin + "/healthz", { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {}
    await delay(750);
  }
  throw Error("Backend health check timed out");
}

async function request(path, { method = "GET", account, body } = {}) {
  const headers = { origin };
  if (account) {
    headers.cookie = account.cookie;
    headers["x-csrf-token"] = account.csrf;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie") };
}

async function login(profile) {
  const result = await request("/api/auth/login", {
    method: "POST", body: { username: `exam-${profile}`, password: password(profile) },
  });
  assert.equal(result.status, 200);
  return { cookie: result.cookie.split(";")[0], csrf: result.data.csrfToken };
}

async function browserLogin(page, profile) {
  await page.goto(origin + "/login");
  await page.getByLabel("Логин", { exact: true }).fill(`exam-${profile}`);
  await page.getByLabel("Пароль", { exact: true }).fill(password(profile));
  await page.getByRole("button", { name: "Войти в рабочую среду" }).click();
  await page.waitForURL("**/dashboard");
  await page.getByRole("heading", { name: "Ваши проекты." }).waitFor();
}

async function renameDialog(page, currentName, newName) {
  await page.getByRole("button", { name: `Действия с ${currentName}`, exact: true }).click();
  await page.getByRole("button", { name: "Переименовать", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Переименовать проект" });
  await dialog.getByLabel("Название проекта").fill(newName);
  return dialog;
}

function pass(id, name, initial, steps, expected, observed) {
  report.tests.push({ id, name, initial, steps, expected, observed, status: "passed" });
  writeFileSync(`${output}/results.json`, JSON.stringify(report, null, 2) + "\n");
  console.log(`PASS ${id} ${name}`);
}

function selectDatabase(database) {
  stack(["up", "-d", "--no-deps", "--wait", "control"], {
    env: { ...env, EXAM_DATABASE: database },
  });
}

function sqlstate(query) {
  try {
    sql("\\set VERBOSITY verbose\n" + query);
  } catch (error) {
    const match = String(error.stderr).match(/ERROR:\s+([0-9A-Z]{5}):/);
    if (match) return match[1];
    throw error;
  }
  assert.fail("A rejected SQL statement unexpectedly succeeded");
}

let browser;
let passed = false;
try {
  stack(["up", "-d", "--wait"]);
  await waitForBackend();
  stack(["seed"]);
  const { chromium } = await import(pathToFileURL(process.cwd() + "/.exam-run/browser/node_modules/playwright/index.mjs"));
  browser = await chromium.launch({ headless: true, executablePath: process.env.EXAM_CHROMIUM });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await browserLogin(page, "a");
  const account = await login("a");

  // 1. Drive create, search, rename, archive and restore through the real dashboard.
  const originalName = "Учебная карточка CRUD";
  const renamedName = "Карточка после проверки";
  await page.getByRole("button", { name: "Новый проект", exact: true }).click();
  const create = page.getByRole("dialog", { name: "Новый проект" });
  await create.getByLabel("Название проекта").fill(originalName);
  const creation = page.waitForResponse(res => res.url().endsWith("/api/workspaces") && res.request().method() === "POST");
  await create.getByRole("button", { name: "Создать проект" }).click();
  const created = await creation;
  assert.equal(created.status(), 201);
  await page.waitForURL(/\/workspaces\/[0-9a-f-]{36}$/);
  const id = new URL(page.url()).pathname.split("/").at(-1);
  const path = `/api/workspaces/${id}`;
  assert.equal(getWorkspace(primary, id).name, originalName);
  await page.goto(origin + "/dashboard");
  await page.getByLabel("Поиск проектов").fill("Учебная карточка");
  await page.getByRole("heading", { name: originalName, exact: true }).waitFor();
  const read = await request(path, { account });
  assert.equal(read.status, 200);
  assert.equal(read.data.workspace.name, originalName);

  let dialog = await renameDialog(page, originalName, renamedName);
  let releaseOfflineRequest;
  const offlineRequest = new Promise(resolve => { releaseOfflineRequest = resolve; });
  await page.route(`**${path}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    await offlineRequest;
    await route.abort("failed");
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Сохранить" }).click();
  const saving = dialog.getByRole("button", { name: "Загрузка…" });
  await saving.waitFor();
  assert.ok(await saving.isDisabled());
  releaseOfflineRequest();
  const networkError = dialog.getByRole("alert");
  await networkError.waitFor();
  assert.match(await networkError.innerText(), /Сервис недоступен/);
  assert.equal(await dialog.getByLabel("Название проекта").inputValue(), renamedName);
  assert.equal(getWorkspace(primary, id).name, originalName);
  assert.equal(eventCount(id), 0);
  await page.screenshot({ path: `${output}/offline.png` });
  await dialog.getByRole("button", { name: "Сохранить" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByLabel("Поиск проектов").clear();
  await page.getByRole("heading", { name: renamedName, exact: true }).waitFor();
  assert.equal(getWorkspace(primary, id).name, renamedName);
  assert.equal(eventCount(id), 1);
  await page.getByRole("button", { name: `Действия с ${renamedName}` }).click();
  await page.getByRole("button", { name: "В корзину", exact: true }).click();
  const archive = page.getByRole("dialog", { name: "Переместить в корзину" });
  await archive.getByLabel("Название для подтверждения").fill(renamedName);
  await archive.getByRole("button", { name: "В корзину" }).click();
  await page.getByRole("heading", { name: renamedName, exact: true }).waitFor({ state: "hidden" });
  assert.ok(getWorkspace(primary, id).deleted_at);
  assert.equal((await request(path, { account })).status, 404);
  await page.getByRole("button", { name: "Корзина", exact: true }).click();
  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: renamedName, exact: true }) });
  await card.getByRole("button", { name: "Восстановить", exact: true }).click();
  await card.waitFor({ state: "hidden" });
  assert.equal(getWorkspace(primary, id).deleted_at, null);
  pass(1, "CRUD в браузере и недоступность backend", [originalName, renamedName],
    ["Создать", "найти и сверить SQL", "заблокировать PATCH и повторить", "архивировать и восстановить"],
    "Сохранённый ввод при сбое. После повтора ровно одно переименование. Архив скрыт из активного списка.",
    { id, create: 201, read: read.status, loadingVisible: true, failedSaveKeptInput: true, renameEvents: 1, archivedRead: 404, restored: true });

  // 2. Validate input through HTTP and by bypassing the form with direct SQL.
  const update = body => request(path, { account, method: "PATCH", body });
  const post = name => request("/api/workspaces", { account, method: "POST", body: { name } });
  const invalid = [
    (await post("   ")).status,
    (await update({ previewTarget: "invalid" })).status,
    (await request(`/api/workspaces/${randomUUID()}`, { account })).status,
    (await post("x".repeat(81))).status,
  ];
  assert.deepEqual(invalid, [400, 400, 404, 400]);
  const boundary = await post("x".repeat(80));
  assert.equal(boundary.status, 201);
  assert.equal(getWorkspace(primary, boundary.data.workspace.id).name.length, 80);
  assert.equal((await update({ idleSleep: false, previewTarget: "agent", previewPort: 3000 })).status, 200);
  const settings = sql(`SELECT idle_sleep,preview_target,preview_port FROM workspaces WHERE id='${id}';`);
  assert.equal(settings, "f|agent|3000");
  assert.equal(eventCount(id), 1);
  const codes = [
    sqlstate(`UPDATE workspaces SET name='   ' WHERE id='${id}';`),
    sqlstate(`UPDATE workspaces SET name=repeat('x',81) WHERE id='${id}';`),
    sqlstate(`UPDATE workspaces SET name=NULL WHERE id='${id}';`),
    sqlstate(`UPDATE workspaces SET preview_target='invalid' WHERE id='${id}';`),
    sqlstate(`UPDATE workspaces SET owner_user_id='${randomUUID()}' WHERE id='${id}';`),
    sqlstate(`UPDATE users SET username='exam-a' WHERE username='exam-b';`),
  ];
  assert.deepEqual(codes, ["23514", "23514", "23502", "23514", "23503", "23505"]);
  assert.equal(getWorkspace(primary, id).name, renamedName);
  pass(2, "Ошибки и границы", ["пробелы", "неверный previewTarget", "случайный UUID", "80/81 символ"],
    ["Отправить HTTP-запросы", "обновить обычные настройки", "повторить нарушения напрямую в PostgreSQL"],
    "Некорректный ввод отклонён, 80 символов сохранены, настройки обновлены без события переименования.",
    { http: invalid, boundaryLength: 80, boundaryStatus: boundary.status, sqlstates: codes, validSettings: settings });

  // 3. Confirm data survives an actual backend process restart.
  const beforeRestart = getWorkspace(primary, id);
  stack(["restart", "control"]);
  await waitForBackend();
  await page.goto(origin + "/dashboard");
  await page.getByRole("heading", { name: renamedName, exact: true }).waitFor();
  assert.deepEqual(getWorkspace(primary, id), beforeRestart);
  const readAfterRestart = await request(path, { account });
  assert.equal(readAfterRestart.data.workspace.id, id);
  pass(3, "Перезапуск backend", [id, beforeRestart.name], ["docker compose restart control", "повторно открыть панель и прочитать API/SQL"],
    "Проект и сессия переживают перезапуск.", { read: readAfterRestart.status, sameRow: true, uiFound: true });

  // 4. Fail audit INSERT after the UPDATE has run. The trigger only exists in the test DB.
  sql(`
    CREATE FUNCTION exam_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (SELECT name FROM workspaces WHERE id=NEW.workspace_id) = 'Имя для отката' THEN
        RAISE EXCEPTION 'EXAM: audit rejected after workspace UPDATE';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER exam_fail_audit BEFORE INSERT ON audit_log FOR EACH ROW
    WHEN (NEW.event='workspace.renamed') EXECUTE FUNCTION exam_fail_audit();
  `);
  const beforeFault = getWorkspace(primary, id);
  dialog = await renameDialog(page, renamedName, "Имя для отката");
  const faultResponse = page.waitForResponse(res => res.url().endsWith(path) && res.request().method() === "PATCH");
  await dialog.getByRole("button", { name: "Сохранить" }).click();
  const fault = await faultResponse;
  assert.equal(fault.status(), 500);
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("Название проекта").inputValue(), "Имя для отката");
  assert.deepEqual(getWorkspace(primary, id), beforeFault);
  assert.equal(eventCount(id), 1);
  await page.screenshot({ path: `${output}/rollback.png` });
  sql("DROP TRIGGER exam_fail_audit ON audit_log; DROP FUNCTION exam_fail_audit();");
  await dialog.getByRole("button", { name: "Сохранить" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(getWorkspace(primary, id).name, "Имя для отката");
  assert.equal(eventCount(id), 2);
  pass(4, "Принудительный откат UPDATE и INSERT", [beforeFault.name, "Имя для отката", "событий до сбоя 1"],
    ["Повесить триггер на audit_log", "сохранить в UI", "сравнить строку и аудит", "снять триггер и повторить"],
    "HTTP 500. Строка и журнал без изменений. После снятия сбоя записываются оба изменения.",
    { status: fault.status(), response: await fault.json(), beforeName: beforeFault.name, afterFailureName: beforeFault.name, eventsAfterFailure: 1, nameAfterRetry: getWorkspace(primary, id).name, eventsAfterRetry: 2 });

  // 5. Delay the winning INSERT so that the second request competes for its row lock.
  const repeat = await update({ name: "Имя для отката" });
  assert.equal(repeat.status, 200);
  assert.equal(eventCount(id), 2);
  sql(`
    CREATE FUNCTION exam_delay_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$;
    CREATE TRIGGER exam_delay_audit BEFORE INSERT ON audit_log FOR EACH ROW
    WHEN (NEW.event='workspace.renamed') EXECUTE FUNCTION exam_delay_audit();
  `);
  const concurrent = await Promise.all([
    update({ name: "Параллельное имя" }), update({ name: "Параллельное имя" }),
  ]);
  sql("DROP TRIGGER exam_delay_audit ON audit_log; DROP FUNCTION exam_delay_audit();");
  assert.deepEqual(concurrent.map(x => x.status), [200, 200]);
  assert.equal(eventCount(id), 3);
  assert.equal(getWorkspace(primary, id).name, "Параллельное имя");
  pass(5, "Повтор и параллельные запросы", [id, "событий до проверки 2"],
    ["Повторить последнее имя", "задержать INSERT в триггере на 0,6 с", "параллельно отправить два одинаковых PATCH"],
    "Повтор не меняет аудит. Два параллельных запроса создают одно событие на новое имя.",
    { repeat: repeat.status, parallel: concurrent.map(x => x.status), name: getWorkspace(primary, id).name, eventsAfterRepeat: 2, eventsAfterParallel: 3 });

  // 6. Authenticate as another synthetic profile and use normal API routes.
  const other = await login("b");
  const beforeDenied = getWorkspace(primary, id);
  const ownList = await request("/api/workspaces", { account: other });
  assert.equal(ownList.status, 200);
  assert.ok(ownList.data.workspaces.length > 0);
  assert.ok(!ownList.data.workspaces.some(w => w.id === id));
  const denied = await Promise.all([
    request(path, { account: other }),
    request(path, { account: other, method: "PATCH", body: { name: "Чужая правка" } }),
    request(path, { account: other, method: "PATCH", body: { name: "" } }),
    request(path, { account: other, method: "DELETE", body: { confirm: beforeDenied.name } }),
    request(`${path}/restore`, { account: other, method: "POST", body: {} }),
    request(path),
  ]);
  assert.deepEqual(denied.map(x => x.status), [404, 404, 404, 404, 404, 401]);
  assert.deepEqual(getWorkspace(primary, id), beforeDenied);
  assert.equal(eventCount(id), 3);
  pass(6, "Границы личных проектов", ["exam-a", "exam-b", id],
    ["Под exam-b запросить свой список, чужой GET, два PATCH, DELETE и restore", "повторить GET без сессии"],
    "Чужой проект скрыт, изменение отклонено, гость получает 401.",
    { list: ownList.status, otherSeesOnlyOwnList: true, denied: denied.map(x => x.status), unchanged: true });

  // 7. Rebuild the previous schema, seed old records, then run the real migration runner.
  sql(`CREATE DATABASE ${legacy};`);
  sql("CREATE TABLE schema_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now());", legacy);
  const directory = "packages/db/migrations";
  const oldMigrations = readdirSync(directory).filter(name => /^00[1-6]_.*\.sql$/.test(name)).sort();
  assert.equal(oldMigrations.length, 6);
  for (const name of oldMigrations) {
    const contents = readFileSync(`${directory}/${name}`, "utf8");
    const sum = createHash("sha256").update(contents).digest("hex");
    sql(`${contents}\nINSERT INTO schema_migrations(name,checksum) VALUES('${name}','${sum}');`, legacy);
  }
  const users = postgres(["pg_dump", "-a", "-t", "public.users", "-U", "smaartex_exam", primary]);
  sql(users, legacy);
  const legacyId = "10000000-0000-4000-8000-000000000001";
  sql(`
    INSERT INTO workspaces(id,owner_user_id,name,slug)
    SELECT '${legacyId}', id, 'Проект до миграции', 'old-project' FROM users WHERE username='exam-a';
    INSERT INTO workspaces(id,owner_user_id,name,slug)
    SELECT '10000000-0000-4000-8000-000000000002', id, 'Второй старый проект', 'old-project-b' FROM users WHERE username='exam-b';
    INSERT INTO codex_threads(id,workspace_id,codex_thread_id,title)
    VALUES('10000000-0000-4000-8000-000000000003','${legacyId}','fixture','Старая сессия');
  `, legacy);
  const beforeMigration = snapshot(legacy);
  assert.equal(sql("SELECT count(*) FROM pg_constraint WHERE conname='workspace_name_valid';", legacy), "0");
  selectDatabase(legacy);
  await waitForBackend();
  const afterMigration = snapshot(legacy);
  assert.deepEqual(afterMigration, beforeMigration);
  assert.equal(sql("SELECT convalidated FROM pg_constraint WHERE conname='workspace_name_valid';", legacy), "t");
  assert.equal(sql("SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1;", legacy), "007_workspace_name.sql");
  const oldAccount = await login("a");
  const oldRead = await request(`/api/workspaces/${legacyId}`, { account: oldAccount });
  assert.equal(oldRead.status, 200);
  assert.equal(oldRead.data.workspace.name, "Проект до миграции");
  pass(7, "Миграция с данными", ["миграции 001–006", "2 профиля, 2 проекта, 1 сессия"],
    ["Снять SQL-снимок", "поднять backend с прежней БД", "сверить записи и прочитать старый проект"],
    "Все значения сохранены и новое ограничение валидировано.",
    { users: afterMigration.users.length, workspaces: afterMigration.workspaces.length, threads: afterMigration.threads.length, equal: true, constraintValidated: true, read: oldRead.status, oldName: oldRead.data.workspace.name });

  // Capture a representative query plan without adding benchmark records to the backup.
  const plan = JSON.parse(sql(`
    BEGIN;
    INSERT INTO users(id,username,password_hash,role)
      SELECT gen_random_uuid(), 'plan-' || n, 'synthetic', 'user' FROM generate_series(1,600) AS n;
    INSERT INTO workspaces(id,owner_user_id,name,slug)
      SELECT gen_random_uuid(), u.id, 'Example ' || n, gen_random_uuid()
      FROM users u CROSS JOIN generate_series(1,10) AS n WHERE u.username LIKE 'plan-%';
    ANALYZE workspaces;
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT * FROM workspaces WHERE owner_user_id=(SELECT id FROM users WHERE username='exam-a')
      ORDER BY created_at DESC;
    ROLLBACK;
  `));
  writeFileSync(`${output}/query-plan.json`, JSON.stringify(plan, null, 2) + "\n");

  // 8. Back up the synthetic database, restore it in a new DB and use it from the app.
  const beforeBackup = snapshot(primary);
  const dump = postgres(["pg_dump", "-Fc", "--no-owner", "--no-acl",
    "--exclude-table-data=public.user_sessions", "--exclude-table-data=public.preview_tickets",
    "-U", "smaartex_exam", primary], { encoding: "buffer" });
  writeFileSync(`${output}/smaartex-exam.dump`, dump, { mode: 0o600 });
  sql(`CREATE DATABASE ${restored};`);
  postgres(["pg_restore", "--exit-on-error", "--no-owner", "--no-acl", "-U", "smaartex_exam", "-d", restored], { input: dump });
  const afterRestore = snapshot(restored);
  assert.deepEqual(afterRestore, beforeBackup);
  assert.equal(sql("SELECT count(*) FROM user_sessions;", restored), "0");
  assert.equal(sql("SELECT count(*) FROM preview_tickets;", restored), "0");
  selectDatabase(restored);
  await waitForBackend();
  const restoredPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await browserLogin(restoredPage, "a");
  await restoredPage.getByRole("heading", { name: "Параллельное имя", exact: true }).waitFor();
  const restoredAccount = await login("a");
  const restoredRead = await request(path, { account: restoredAccount });
  assert.equal(restoredRead.status, 200);
  assert.equal(restoredRead.data.workspace.name, "Параллельное имя");
  await restoredPage.screenshot({ path: `${output}/restored.png` });
  pass(8, "Восстановление резервной копии", ["синтетическая smaartex_exam", restored],
    ["pg_dump без живых сессий", "pg_restore в отдельную БД", "сверить SQL", "открыть Dashboard на восстановленной БД"],
    "Бизнес-данные совпадают, приложение читает восстановленный проект.",
    { sha256: createHash("sha256").update(dump).digest("hex"), size: dump.length, users: afterRestore.users.length,
      workspaces: afterRestore.workspaces.length, auditEvents: afterRestore.audit.length, equal: true, restoredRead: restoredRead.status, restoredName: restoredRead.data.workspace.name });
  passed = true;
} finally {
  await browser?.close();
  if (passed) {
    stack(["down", "--volumes"]);
    rmSync(stateDir, { recursive: true });
  } else {
    console.error(`Verification stack preserved: COMPOSE_PROJECT_NAME=${project} EXAM_STATE_DIR='${stateDir}' EXAM_PORT=${port} exam/stack.sh logs --tail=70`);
  }
}

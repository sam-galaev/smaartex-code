import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,lstat,symlink,rm,writeFile,utimes,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BrowserGatewayError,
  BROWSER_JOB_LIMITS,
  authorizeRelayRequest,
  deriveWorkspaceRoleToken,
  normalizeAddress,
  redactPublicJson,
  safeJobPublicUrl,
  validateBrowserRequest,
  validateWorkspaceEndpoint,
} from '../services/browser-gateway/protocol.mjs';
import {BrowserJobQueue} from '../services/browser-gateway/job-queue.mjs';
import {createBrowserArtifactStore,installManagedClientFiles,readWorkerArtifact,writeJobSpool} from '../services/browser-gateway/storage.mjs';
import {validateOwnedWorker} from '../scripts/browser-gateway-cleanup.mjs';
import {validateStoppedRole} from '../scripts/browser-gateway-provision-stopped.mjs';

const workspaceId = '12345678-1234-4234-8234-123456789abc';
const otherWorkspaceId = '22345678-1234-4234-8234-123456789abc';
const masterKey = '0123456789abcdef0123456789abcdef';

function rejectsCode(fn, code, status) {
  assert.throws(fn, error => error instanceof BrowserGatewayError
    && error.code === code
    && (status === undefined || error.status === status));
}

test('relay auth requires the role token and exact client/gateway socket addresses', () => {
  const token = deriveWorkspaceRoleToken(masterKey, workspaceId, 'shell', 'relay');
  assert.equal(authorizeRelayRequest({
    authorization: `Bearer ${token}`,
    remoteAddress: '::ffff:10.203.4.5',
    localAddress: '::ffff:10.203.4.7',
    expectedClientIp: '10.203.4.5',
    expectedGatewayIp: '10.203.4.7',
    token,
  }), true);

  for (const override of [
    { authorization: `Bearer ${deriveWorkspaceRoleToken(masterKey, otherWorkspaceId, 'shell', 'relay')}` },
    { authorization: `Bearer ${deriveWorkspaceRoleToken(masterKey, workspaceId, 'agent', 'relay')}` },
    { remoteAddress: '10.203.5.5' },
    { localAddress: '10.203.5.7' },
  ]) {
    rejectsCode(() => authorizeRelayRequest({
      authorization: `Bearer ${token}`,
      remoteAddress: '10.203.4.5',
      localAddress: '10.203.4.7',
      expectedClientIp: '10.203.4.5',
      expectedGatewayIp: '10.203.4.7',
      token,
      ...override,
    }), 'Unauthorized', 401);
  }
});

test('address normalization handles bracketed and case-varied IPv4-mapped IPv6', () => {
  assert.equal(normalizeAddress('[::ffff:10.203.4.5]:8083'), '10.203.4.5');
  assert.equal(normalizeAddress('::FFFF:10.203.4.5'), '10.203.4.5');
});

test('workspace endpoint identity rejects cross-role, stale, non-internal, and wrong-home containers', () => {
  const container = {
    Id: 'container-id',
    Config: { Labels: { 'smaartex.managed': 'true', 'smaartex.workspace': workspaceId, 'smaartex.role': 'shell' } },
    State: { Running: true },
    NetworkSettings: { Networks: { [`smaartex-ws-${workspaceId}-shell`]: { IPAddress: '10.203.4.5' } } },
    Mounts: [{ Type: 'bind', Source: `/srv/smaartex-code/workspaces/${workspaceId}/shell-home`, Destination: '/home/dev', RW: true }],
  };
  const network = { Name: `smaartex-ws-${workspaceId}-shell`, Internal: true, EnableIPv6: false, IPAM: { Config: [{ Subnet: '10.203.4.0/28' }] } };
  assert.deepEqual(validateWorkspaceEndpoint({ workspaceId, role: 'shell', container, network }), {
    workspaceId, role: 'shell', containerId: 'container-id', clientIp: '10.203.4.5',
    networkName: network.Name, networkSubnet: '10.203.4.0/28', homeSource: container.Mounts[0].Source,
  });

  rejectsCode(() => validateWorkspaceEndpoint({ workspaceId: otherWorkspaceId, role: 'shell', container, network }), 'WorkspaceUnavailable', 404);
  rejectsCode(() => validateWorkspaceEndpoint({ workspaceId, role: 'agent', container, network }), 'WorkspaceUnavailable', 404);
  rejectsCode(() => validateWorkspaceEndpoint({ workspaceId, role: 'shell', container: { ...container, State: { Running: false } }, network }), 'WorkspaceUnavailable', 404);
  rejectsCode(() => validateWorkspaceEndpoint({ workspaceId, role: 'shell', container: { ...container, Mounts: [{ ...container.Mounts[0], Source: '/srv/other-home' }] }, network }), 'WorkspaceHomeInvalid', 409);
  rejectsCode(() => validateWorkspaceEndpoint({ workspaceId, role: 'shell', container, network: { ...network, Internal: false } }), 'WorkspaceNetworkInvalid', 409);
  rejectsCode(() => validateWorkspaceEndpoint({ workspaceId, role: 'shell', container, network: { ...network, EnableIPv6: true } }), 'WorkspaceNetworkInvalid', 409);
});

test('browser request schema rejects private targets, non-HTTPS, alternate ports, and oversized input', () => {
  for (const url of [
    'http://public.example/',
    'https://public.example:8443/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://localhost/',
    'https://service.internal/',
    'https://public.example/?session_token=secret',
  ]) rejectsCode(() => validateBrowserRequest({ url }), 'InvalidUrl');
  rejectsCode(() => validateBrowserRequest({ url: `https://public.example/${'x'.repeat(4096)}` }), 'InvalidUrl');
  rejectsCode(() => validateBrowserRequest({ url: 'https://public.example/', extra: true }), 'InvalidRequest');
  rejectsCode(() => validateBrowserRequest({ url: 'https://public.example/', wait_ms: BROWSER_JOB_LIMITS.waitMs + 1 }), 'InvalidActionLimit');
  rejectsCode(() => validateBrowserRequest({ url: 'https://public.example/', click_links: ['Delete account'] }), 'UnsafeClick');
  for (const label of ['Удалить проект', 'Опубликовать', 'Купить', 'Войти']) rejectsCode(() => validateBrowserRequest({ url: 'https://public.example/', click_links: [label] }), 'UnsafeClick');
  assert.equal(validateBrowserRequest({ url: 'https://public.example/path' }).hostname, 'public.example');
});

test('public diagnostics and captured JSON remove query credentials and sensitive fields', () => {
  assert.equal(safeJobPublicUrl('https://public.example/watch?id=7&token=secret#frag'), 'public.example/watch');
  const output = redactPublicJson({ authorization: 'Bearer secret', nested: { session_id: 's', ok: true }, url: 'https://public.example/a?token=secret' });
  assert.deepEqual(output, { authorization: '[REDACTED]', nested: { session_id: '[REDACTED]', ok: true }, url: 'https://public.example/a' });
  assert.doesNotMatch(JSON.stringify(output), /secret|Bearer/);
});

const otherWorkspace = index => `32345678-1234-4234-8234-${String(index).padStart(12, '0')}`;
const pause = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await pause();
  }
  assert.fail('Timed out waiting for browser queue state');
}

function queueOptions(overrides = {}) {
  const artifacts = new Map();
  const saved = [];
  const options = {
    artifacts,
    saved,
    run: async () => ({ artifact: { responses: [] }, summary: { status: 200 } }),
    saveArtifact: async (wid, id, value, expiresAt) => {
      saved.push({ wid, id, expiresAt });
      artifacts.set(`${wid}:${id}`, value);
    },
    readArtifact: async (wid, id) => artifacts.get(`${wid}:${id}`),
    ...overrides,
  };
  return options;
}

test('browser queue enforces global pending and per-workspace bounds', async () => {
  let releaseFirst;
  const firstRun = new Promise(resolve => { releaseFirst = resolve; });
  let started = 0;
  const options = queueOptions({
    maxConcurrency: 1,
    maxQueue: 8,
    maxQueuedPerWorkspace: 1,
    run: async () => {
      started += 1;
      if (started === 1) await firstRun;
      return { artifact: { ok: true } };
    },
  });
  const queue = new BrowserJobQueue(options);
  const first = await queue.enqueue({ workspaceId, role: 'shell', request: { url: 'https://public.example/' } });
  await waitFor(() => queue.activeCount === 1);

  await queue.enqueue({ workspaceId, role: 'shell', request: { url: 'https://public.example/one' } });
  await assert.rejects(queue.enqueue({ workspaceId, role: 'agent', request: { url: 'https://public.example/two' } }), error => error.code === 'WorkspaceQueueFull' && error.status === 429);
  for (let index = 1; index < 8; index += 1) {
    await queue.enqueue({ workspaceId: otherWorkspace(index), role: 'shell', request: { url: 'https://public.example/' } });
  }
  assert.equal(queue.queuedCount, 8);
  await assert.rejects(queue.enqueue({ workspaceId: otherWorkspace(9), role: 'agent', request: { url: 'https://public.example/' } }), error => error.code === 'BrowserQueueFull' && error.status === 429);

  releaseFirst();
  await waitFor(() => queue.get(workspaceId, first.id).status === 'completed');
  rejectsCode(() => queue.get(workspaceId, first.id, 'agent'), 'BrowserJobNotFound', 404);
  assert.deepEqual(queue.list(workspaceId, 'agent'), []);
  await assert.rejects(queue.artifact(workspaceId, first.id, 'agent'), error => error.code === 'BrowserArtifactNotFound' && error.status === 404);
  await queue.close();
});

test('job and artifact lookup are workspace-scoped and expire at the TTL boundary', async () => {
  let now = Date.now();
  const queue = new BrowserJobQueue(queueOptions({ now: () => now }));
  const job = await queue.enqueue({ workspaceId, role: 'agent', request: { url: 'https://public.example/path?x=1' } });
  await waitFor(() => queue.get(workspaceId, job.id).status === 'completed');
  await assert.rejects(queue.artifact(otherWorkspaceId, job.id), error => error.code === 'BrowserArtifactNotFound' && error.status === 404);
  assert.deepEqual(await queue.artifact(workspaceId, job.id), { responses: [] });
  now += BROWSER_JOB_LIMITS.artifactTtlMs;
  rejectsCode(() => queue.get(workspaceId, job.id), 'BrowserJobNotFound', 404);
  await assert.rejects(queue.artifact(workspaceId, job.id), error => error.code === 'BrowserArtifactNotFound' && error.status === 404);
  assert.deepEqual(queue.list(workspaceId), []);
  await queue.close();
});

test('worker failures expose only a safe error code and oversized artifacts are never saved', async () => {
  const leakedSecret = 'Bearer should-never-appear-in-job-state';
  const failedQueue = new BrowserJobQueue(queueOptions({
    run: async () => { throw new Error(leakedSecret); },
  }));
  const failed = await failedQueue.enqueue({ workspaceId, role: 'shell', request: { url: 'https://public.example/' } });
  await waitFor(() => failedQueue.get(workspaceId, failed.id).status === 'failed');
  const failedState = failedQueue.get(workspaceId, failed.id);
  assert.equal(failedState.errorCode, 'BrowserJobFailed');
  assert.doesNotMatch(JSON.stringify(failedState), /should-never-appear|Bearer/);
  await failedQueue.close();

  let saveCalls = 0;
  const oversizedQueue = new BrowserJobQueue(queueOptions({
    run: async () => ({ artifact: { body: 'x'.repeat(BROWSER_JOB_LIMITS.artifactBytes + 1) } }),
    saveArtifact: async () => { saveCalls += 1; },
  }));
  const oversized = await oversizedQueue.enqueue({ workspaceId: otherWorkspace(10), role: 'shell', request: { url: 'https://public.example/' } });
  await waitFor(() => oversizedQueue.get(otherWorkspace(10), oversized.id).status === 'failed');
  assert.equal(oversizedQueue.get(otherWorkspace(10), oversized.id).errorCode, 'ArtifactTooLarge');
  assert.equal(saveCalls, 0);
  await oversizedQueue.close();
});

async function temporaryDirectory() {
  return mkdtemp(path.join(os.tmpdir(), 'smaartex-browser-gateway-test-'));
}

test('client token files are role-scoped with restrictive modes and symlinked homes are refused', async t => {
  const root = await temporaryDirectory();
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, 'workspaces');
  const shellHome = path.join(workspaceRoot, workspaceId, 'shell-home');
  const agentHome = path.join(workspaceRoot, workspaceId, 'agent-home');
  await mkdir(shellHome, { recursive: true });
  await mkdir(agentHome, { recursive: true });
  const clientSource = '#!/usr/bin/env node\n';
  const shell = await installManagedClientFiles({ workspaceRoot, workspaceId, role: 'shell', homeSource: shellHome, clientSource, token: 'a'.repeat(64) });
  const agent = await installManagedClientFiles({ workspaceRoot, workspaceId, role: 'agent', homeSource: agentHome, clientSource, token: 'b'.repeat(64) });
  assert.notEqual(shell.configPath, agent.configPath);
  const shellConfig = JSON.parse(await readFile(path.join(shellHome, shell.configPath.slice('/home/dev/'.length)), 'utf8'));
  const agentConfig = JSON.parse(await readFile(path.join(agentHome, agent.configPath.slice('/home/dev/'.length)), 'utf8'));
  assert.equal(shellConfig.token, 'a'.repeat(64));
  assert.equal(agentConfig.token, 'b'.repeat(64));
  assert.equal(shellConfig.role, 'shell');
  assert.equal(agentConfig.role, 'agent');
  assert.equal((await lstat(path.join(shellHome, shell.configPath.slice('/home/dev/'.length)))).mode & 0o777, 0o400);
  assert.equal((await lstat(path.join(shellHome, shell.clientPath.slice('/home/dev/'.length)))).mode & 0o777, 0o555);

  const outside = path.join(root, 'outside');
  await mkdir(outside);
  const roleHome = path.join(workspaceRoot, otherWorkspace(11), 'shell-home');
  await mkdir(path.dirname(roleHome), { recursive: true });
  await symlink(outside, roleHome);
  await assert.rejects(installManagedClientFiles({ workspaceRoot, workspaceId: otherWorkspace(11), role: 'shell', homeSource: roleHome, clientSource, token: 'c'.repeat(64) }));
  await assert.rejects(lstat(path.join(outside, '.smaartex-tools')));
});

test('artifact store prevents workspace symlink escape, isolates tenants, enforces size, and prunes expired data', async t => {
  const root = await temporaryDirectory();
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Date.now();
  const store = await createBrowserArtifactStore(path.join(root, 'artifacts'), { now: () => now });
  t.after(() => store.close());
  const jobId = '42345678-1234-4234-8234-123456789abc';
  await store.save(workspaceId, jobId, { safe: true }, now + 1000);
  assert.deepEqual(await store.read(workspaceId, jobId), { safe: true });
  await assert.rejects(store.read(otherWorkspaceId, jobId), error => error.code === 'BrowserArtifactNotFound' && error.status === 404);
  await assert.rejects(store.save(workspaceId, otherWorkspace(12), { body: 'x'.repeat(BROWSER_JOB_LIMITS.artifactBytes + 1) }), error => error.code === 'ArtifactTooLarge' && error.status === 413);

  const outside = path.join(root, 'outside');
  await mkdir(outside);
  const outsideRecord = path.join(outside, `${jobId}.json`);
  await writeFile(outsideRecord, JSON.stringify({ expires_at: now + 1000, artifact: { escaped: true } }));
  await symlink(outside, path.join(root, 'artifacts', otherWorkspaceId));
  await assert.rejects(store.read(otherWorkspaceId, jobId), error => error.code === 'BrowserArtifactNotFound' && error.status === 404);
  await assert.rejects(store.save(otherWorkspaceId, jobId, { escaped: true }));
  assert.deepEqual(JSON.parse(await readFile(outsideRecord, 'utf8')).artifact, { escaped: true });

  const validWorkspaceDirectory = path.join(root, 'artifacts', workspaceId);
  const linkedJob = otherWorkspace(13);
  await symlink(outsideRecord, path.join(validWorkspaceDirectory, `${linkedJob}.json`));
  await assert.rejects(store.save(workspaceId, linkedJob, { overwrite: true }));
  assert.deepEqual(JSON.parse(await readFile(outsideRecord, 'utf8')).artifact, { escaped: true });

  now += 1000;
  await utimes(path.join(root, 'artifacts', workspaceId, `${jobId}.json`), new Date(0), new Date(0));
  assert.deepEqual(await store.pruneExpired(), [`${workspaceId}/${jobId}`]);
  await assert.rejects(store.read(workspaceId, jobId), error => error.code === 'BrowserArtifactNotFound' && error.status === 404);
});

test('worker spool is UUID-scoped and accepts only one bounded regular artifact file', async t => {
  const root = await temporaryDirectory();
  t.after(() => rm(root, { recursive: true, force: true }));
  const spoolRoot = path.join(root, 'spool');
  await mkdir(spoolRoot);
  const jobId = '52345678-1234-4234-8234-123456789abc';
  const spool = await writeJobSpool({ spoolRoot, workspaceId, jobId });
  t.after(() => spool.close());
  await spool.writeRequest({url:'https://public.example/',hostname:'public.example',waitMs:0,scrollSteps:0,clickLinks:[]});
  const requestInfo=await stat(spool.requestPath);
  assert.equal(requestInfo.uid,0);assert.equal(requestInfo.mode&0o777,0o444);
  assert.equal(path.basename(spool.path),'output');assert.equal(path.dirname(spool.requestPath),spool.rootPath);
  const capture = path.join(spool.path, 'capture.json');
  await writeFile(capture, '{"ok":true}');
  assert.deepEqual(await readWorkerArtifact(spool.path), { ok: true });
  await writeFile(path.join(spool.path, 'unexpected'), 'should reject');
  await assert.rejects(readWorkerArtifact(spool.path), error => error.code === 'UnexpectedWorkerOutput');
  await rm(path.join(spool.path, 'unexpected'));
  await writeFile(capture, 'x'.repeat(64));
  await assert.rejects(readWorkerArtifact(spool.path, { maxBytes: 32 }), error => error.code === 'ArtifactTooLarge');

  const linkedSpool = path.join(root, 'linked-spool');
  await symlink(spool.path, linkedSpool);
  await assert.rejects(readWorkerArtifact(linkedSpool));
  await assert.rejects(writeJobSpool({ spoolRoot, workspaceId: '../escape', jobId }));

  const expectedSpool=path.join(spoolRoot,workspaceId,jobId);
  const workerState={Name:`/smaartex-browser-job-${jobId}`,Config:{Image:'worker:test',User:'1000:1000',Entrypoint:['node'],Cmd:['/usr/local/bin/smaartex-browser-worker'],Labels:{'smaartex.browser':'worker','smaartex.browser.workspace':workspaceId,'smaartex.browser.job':jobId}},HostConfig:{NetworkMode:'smaartex-browser-jobs'},Mounts:[{Type:'bind',Source:`${expectedSpool}/output`,Destination:'/job',RW:true},{Type:'bind',Source:`${expectedSpool}/request.json`,Destination:'/run/smaartex-browser-request.json',RW:false}]};
  assert.equal(validateOwnedWorker(workerState,workspaceId,jobId,{workerImageTag:'worker:test',jobNetworkName:'smaartex-browser-jobs',spoolRoot}),true);
  assert.equal(validateOwnedWorker({...workerState,Mounts:[workerState.Mounts[0]]},workspaceId,jobId,{workerImageTag:'worker:test',jobNetworkName:'smaartex-browser-jobs',spoolRoot}),false);
});

test('stopped role preparation accepts only exact managed home bind identity and never requires starting the target',()=>{
  const homeSource=`/tmp/workspaces/${workspaceId}/shell-home`;
  const stopped={Name:`/smaartex-ws-${workspaceId}-shell`,State:{Running:false,Status:'exited'},Config:{Labels:{'smaartex.managed':'true','smaartex.workspace':workspaceId,'smaartex.role':'shell'}},Mounts:[{Type:'bind',Source:homeSource,Destination:'/home/dev',RW:true}]};
  assert.deepEqual(validateStoppedRole(stopped,workspaceId,'shell',{workspaceRoot:'/tmp/workspaces'}),{workspaceId,role:'shell',homeSource});
  assert.equal(validateStoppedRole({...stopped,State:{Running:true,Status:'running'}},workspaceId,'shell',{workspaceRoot:'/tmp/workspaces'}),null);
  assert.equal(validateStoppedRole({...stopped,Mounts:[{...stopped.Mounts[0],Source:'/tmp/other'}]},workspaceId,'shell',{workspaceRoot:'/tmp/workspaces'}),null);
  assert.equal(validateStoppedRole({...stopped,Config:{Labels:{...stopped.Config.Labels,'smaartex.workspace':otherWorkspaceId}}},workspaceId,'shell',{workspaceRoot:'/tmp/workspaces'}),null);
});

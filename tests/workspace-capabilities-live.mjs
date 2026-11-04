// Opt-in end-to-end test. It creates only UUID-named, test-labeled Docker
// objects and removes only those objects in finally.
import test from 'node:test';
import assert from 'node:assert/strict';
import Docker from 'dockerode';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID, randomBytes } from 'node:crypto';

const enabled = process.env.RUN_WORKSPACE_CAPABILITIES_LIVE === '1';
const imageRef = process.env.WORKSPACE_CAPABILITIES_IMAGE || 'smaartex-workspace:browser-smoke';
const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const testLabel = 'smaartex.capabilities-live';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const id = () => randomUUID();
function ipNumber(ip) { return ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0; }
function overlaps(cidr, wanted) {
  const [address, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  if (!address || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const start = (ipNumber(address) & mask) >>> 0;
  const end = (start | (~mask >>> 0)) >>> 0;
  return wanted.start <= end && wanted.end >= start;
}
async function unusedSlot() {
  const networks = await docker.listNetworks();
  const ranges = [];
  for (const netInfo of networks) {
    try {
      const detail = await docker.getNetwork(netInfo.Id).inspect();
      for (const config of detail.IPAM?.Config || []) if (config.Subnet) ranges.push(config.Subnet);
    } catch { /* Ignore a network concurrently removed by its owner. */ }
  }
  for (let slot = 0; slot < 120; slot++) {
    const first = slot * 2, second = first + 1;
    const wanted = [first, second].map(octet => {
      const start = ipNumber(`10.203.${octet}.0`);
      return { start, end: start + 15 };
    });
    if (ranges.every(range => wanted.every(candidate => !overlaps(range, candidate)))) return slot;
  }
  throw new Error('No unused 10.203 workspace subnet is available for the live test');
}
async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitFor(fn, label, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < until) {
    try { const result = await fn(); if (result) return result; }
    catch (error) { lastError = error; }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}
function request(base, key, route, options = {}) {
  return fetch(`${base}${route}`, {
    ...options,
    headers: { authorization: `Bearer ${key}`, ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  }).then(async response => {
    const body = await response.json();
    if (!response.ok) throw new Error(`Manager ${route} returned ${response.status}: ${body.error || 'request failed'}`);
    return body;
  });
}
async function execIn(containerName, cmd) {
  const container = docker.getContainer(containerName);
  const exec = await container.exec({ Cmd: cmd, User: '1000:1000', WorkingDir: '/workspace', AttachStdout: true, AttachStderr: true, Tty: false });
  const stream = await exec.start({ hijack: true, stdin: false });
  const stdout = new PassThrough(), stderr = new PassThrough();
  docker.modem.demuxStream(stream, stdout, stderr);
  let out = '', err = '';
  stdout.on('data', chunk => { if (out.length < 32 * 1024) out += chunk.toString(); });
  stderr.on('data', chunk => { if (err.length < 4 * 1024) err += chunk.toString(); });
  await new Promise((resolve, reject) => { stream.once('end', resolve); stream.once('error', reject); });
  const state = await exec.inspect();
  return { code: state.ExitCode ?? 1, stdout: out, stderr: err };
}
function appendChildLogs(child, logs) {
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    logs.value = (logs.value + chunk.toString()).slice(-12_000);
  });
}
async function startManager(env, logs) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/workspace-manager/src/index.ts'], {
    cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe']
  });
  appendChildLogs(child, logs);
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`manager exited (${child.exitCode}): ${logs.value.slice(-1500)}`);
    try { const response = await fetch(`http://127.0.0.1:${env.PORT}/healthz`); return response.ok; }
    catch { return false; }
  }, 'workspace-manager healthz', 30_000);
  return child;
}
async function stopManager(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit'), sleep(10_000).then(() => { throw new Error('workspace-manager did not stop cleanly'); })]);
}
async function createNamedContainer(name, image, labelValue, command, networkName, entrypoint) {
  const container = await docker.createContainer({
    name, Image: image, Entrypoint: entrypoint, Cmd: command,
    Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/tmp', 'LANG=C.UTF-8'],
    Labels: { [testLabel]: labelValue },
    HostConfig: { NetworkMode: networkName, RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } } }
  });
  await container.start();
  return container;
}

test('live workspace package install preserves the runtime, restarts only on Start, survives manager recovery, and retains mounted data', {
  skip: !enabled && 'Set RUN_WORKSPACE_CAPABILITIES_LIVE=1 to run this isolated Docker/apt integration test',
  timeout: 15 * 60_000
}, async () => {
  const workspaceId = id(), ownerId = id(), runId = workspaceId.slice(0, 8);
  const shellName = `smaartex-ws-${workspaceId}-shell`, agentName = `smaartex-ws-${workspaceId}-agent`;
  const egressName = `sma-cap-live-egress-${runId}`, previewName = `sma-cap-live-preview-${runId}`, brokerName = `sma-cap-live-broker-${runId}`;
  const externalNetwork = `sma-cap-live-${runId}`;
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), `sma-cap-${runId}-`));
  const managerKey = randomBytes(32).toString('hex');
  const managerKeyFile = path.join(dataRoot, 'manager-key');
  let slot = -1, port = 0;
  const serviceNames = [egressName, previewName, brokerName];
  const workspaceNetworks = [shellName, agentName];
  const logs = { value: '' }, packageJobIds = new Set();
  let manager;
  let managerEnv;
  const proxyScript = String.raw`const http=require('node:http'),net=require('node:net');
const allowed=new Set(['deb.debian.org','security.debian.org','cdn-aws.deb.debian.org']);
const server=http.createServer((_req,res)=>{res.writeHead(405);res.end();});
server.on('connect',(req,client,head)=>{
 const [host,port]=String(req.url||'').split(':');
 if(!allowed.has(host)||port!=='443'){client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
 const upstream=net.connect(443,host,()=>{client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);client.pipe(upstream);upstream.pipe(client);});
 upstream.on('error',()=>client.destroy());client.on('error',()=>upstream.destroy());client.on('close',()=>upstream.destroy());
});
server.listen(3128,'0.0.0.0');`;
  try {
    await writeFile(managerKeyFile, managerKey, { mode: 0o600 });
    slot = await unusedSlot();
    port = await freePort();
    const image = (await docker.getImage(imageRef).inspect());
    const imageId = image.Id;
    if (!image.Config?.Labels?.['smaartex.capabilities']?.split(',').map(value => value.trim()).includes('browser-packages-v1')) throw new Error(`Test image ${imageRef} lacks the browser package capability label`);
    assert.doesNotThrow(() => new Function(proxyScript), 'test CONNECT proxy fixture must parse before any test resources are created');
    const registry = [{ id: workspaceId, ownerId, slot, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), threads: [], agentImage: imageId }];
    await mkdir(path.join(dataRoot, 'manager'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(dataRoot, 'manager', 'registry.json'), JSON.stringify(registry), { mode: 0o600 });

    await docker.createNetwork({ Name: externalNetwork, Driver: 'bridge', EnableIPv6: false, Labels: { [testLabel]: workspaceId } });
    await createNamedContainer(egressName, imageId, workspaceId, ['-e', proxyScript], externalNetwork, ['node']);
    await createNamedContainer(previewName, imageId, workspaceId, ['sleep', 'infinity'], externalNetwork, ['/usr/bin/tini', '--']);
    await createNamedContainer(brokerName, imageId, workspaceId, ['sleep', 'infinity'], externalNetwork, ['/usr/bin/tini', '--']);

    managerEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.tmpdir(), NODE_ENV: 'test',
      DATA_ROOT: dataRoot, MANAGER_KEY_FILE: managerKeyFile, PORT: String(port), WORKSPACE_IMAGE: imageId,
      EGRESS_CONTAINER: egressName, PREVIEW_CONTAINER: previewName, BROKER_CONTAINER: brokerName,
      HOST_POLICY_ROOT: path.join(process.cwd(), 'docker/workspace/policy'), MAX_RUNNING_WORKSPACES: '120',
      SHELL_MEMORY: String(384 * 1024 * 1024), AGENT_MEMORY: String(384 * 1024 * 1024),
      SHELL_CPUS: '0.5', AGENT_CPUS: '0.5'
    };
    manager = await startManager(managerEnv, logs);
    const base = `http://127.0.0.1:${port}`;
    await request(base, managerKey, `/workspaces/${workspaceId}/start`, { method: 'POST', body: {} });
    let [shell, agent] = await Promise.all([docker.getContainer(shellName).inspect(), docker.getContainer(agentName).inspect()]);
    assert.equal(shell.State.Running, true);
    assert.equal(agent.State.Running, true);
    const shellBefore = shell.Id, agentBefore = agent.Id;
    const marker = `.capability-live-${runId}.txt`;
    const writeMarker = await execIn(shellName, ['sh', '-lc', `printf 'live-workspace-data\\n' > ${marker}`]);
    assert.equal(writeMarker.code, 0, writeMarker.stderr);
    const writeHistory = await execIn(agentName, ['sh', '-lc', "mkdir -p /home/dev/.codex/sessions && printf 'live-history-entry\\n' > /home/dev/.codex/sessions/history.jsonl"]);
    assert.equal(writeHistory.code, 0, writeHistory.stderr);

    const absent = await execIn(shellName, ['sh', '-lc', 'dpkg-query -W tree >/dev/null 2>&1']);
    assert.notEqual(absent.code, 0, 'tree must be absent from the base image for a meaningful install');
    const install = await execIn(shellName, ['workspace-packages', 'install', 'tree']);
    assert.equal(install.code, 0, `CLI request failed: ${install.stderr || install.stdout}`);
    let packageStatus = await waitFor(async () => {
      const state = await request(base, managerKey, `/workspaces/${workspaceId}/packages`);
      if (state.job?.state === 'failed') return { failed: true, state };
      return state.job?.state === 'pending_restart' ? { failed: false, state } : false;
    }, 'pending package images', 5 * 60_000);
    if (packageStatus.failed) throw new Error(`APT build failed (${packageStatus.state.job.error}); verify the isolated proxy can reach the official Debian repositories`);
    packageStatus = packageStatus.state;
    packageJobIds.add(packageStatus.job.id);
    shell = await docker.getContainer(shellName).inspect(); agent = await docker.getContainer(agentName).inspect();
    assert.equal(shell.Id, shellBefore, 'package request must leave the running shell container unchanged');
    assert.equal(agent.Id, agentBefore, 'package request must leave the running agent container unchanged');
    assert.deepEqual(packageStatus.applied, []);
    const liveStatus = await execIn(shellName, ['workspace-packages', 'status']);
    assert.equal(liveStatus.code, 0, liveStatus.stderr);
    assert.match(liveStatus.stdout, /pending_restart/);

    // Restart the manager while the package images are durable and the old
    // containers still run, then verify the scoped socket was recreated.
    await stopManager(manager); manager = undefined;
    manager = await startManager(managerEnv, logs);
    const recoveredSocket = await execIn(shellName, ['workspace-packages', 'status']);
    assert.equal(recoveredSocket.code, 0, recoveredSocket.stderr);
    assert.match(recoveredSocket.stdout, /pending_restart/);

    await request(base, managerKey, `/workspaces/${workspaceId}/stop`, { method: 'POST', body: {} });
    const stoppedShell = await docker.getContainer(shellName).inspect();
    const stoppedAgent = await docker.getContainer(agentName).inspect();
    assert.equal(stoppedShell.State.Running, false);
    assert.equal(stoppedAgent.State.Running, false);
    await request(base, managerKey, `/workspaces/${workspaceId}/start`, { method: 'POST', body: {} });
    shell = await docker.getContainer(shellName).inspect(); agent = await docker.getContainer(agentName).inspect();
    assert.equal(shell.State.Running, true);
    assert.equal(agent.State.Running, true);
    assert.notEqual(shell.Id, shellBefore, 'Start must recreate shell from the derived package image');
    assert.notEqual(agent.Id, agentBefore, 'Start must recreate agent from the derived package image');
    const shellImageId = shell.Image, agentImageId = agent.Image;
    const shellImage = await docker.getImage(shellImageId).inspect(), agentImage = await docker.getImage(agentImageId).inspect();
    for (const [imageInfo, role] of [[shellImage, 'shell'], [agentImage, 'agent']]) {
      assert.equal(imageInfo.Config.Labels?.['smaartex.package-image'], 'true');
      assert.notEqual(imageInfo.Config.Labels?.['smaartex.package-builder'], 'true');
      assert.equal(imageInfo.Config.Labels?.['smaartex.workspace'], workspaceId);
      assert.equal(imageInfo.Config.Labels?.['smaartex.role'], role);
      assert.deepEqual(imageInfo.Config.Entrypoint, ['/usr/bin/tini', '--'], 'committed runtime must restore the runtime entrypoint');
      assert.deepEqual(imageInfo.Config.Cmd, ['sleep', 'infinity'], 'committed runtime must restore the runtime command');
      assert.equal(imageInfo.Config.User, '1000:1000', 'committed runtime must restore the non-root user');
      const effectiveEnv = new Map((imageInfo.Config.Env || []).map(value => { const split = value.indexOf('='); return [value.slice(0, split), value.slice(split + 1)]; }));
      assert.equal(effectiveEnv.get('HOME'), '/home/dev');
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) assert.equal(effectiveEnv.get(key), 'http://smaartex-egress:3128');
      assert.equal((imageInfo.Config.Env || []).some(value => /10\.203\.\d+\.2:3128|HOME=\/root|WORKSPACE_PACKAGES_TOKEN/.test(value)), false);
    }
    for (const containerName of [shellName, agentName]) {
      const installed = await execIn(containerName, ['sh', '-lc', 'dpkg-query -W -f=\'${Version}\' tree && tree --version']);
      assert.equal(installed.code, 0, `${containerName} package missing after restart: ${installed.stderr || installed.stdout}`);
    }
    const markerRead = await execIn(shellName, ['sh', '-lc', `cat ${marker}`]);
    assert.equal(markerRead.code, 0, markerRead.stderr);
    assert.equal(markerRead.stdout.trim(), 'live-workspace-data');
    const historyRead = await execIn(agentName, ['sh', '-lc', 'cat /home/dev/.codex/sessions/history.jsonl']);
    assert.equal(historyRead.code, 0, historyRead.stderr);
    assert.equal(historyRead.stdout.trim(), 'live-history-entry');
    const browserSmoke = await execIn(agentName, ['smaartex-browser', '--smoke']);
    assert.equal(browserSmoke.code, 0, browserSmoke.stderr || browserSmoke.stdout);
    const appliedStatus = await request(base, managerKey, `/workspaces/${workspaceId}/packages`);
    assert.equal(appliedStatus.job.state, 'applied');
    assert.deepEqual(appliedStatus.applied, ['tree']);
    const appliedJobId = appliedStatus.job.id;
    const manifest = JSON.parse(await readFile(path.join(dataRoot, 'manager', 'packages', `${workspaceId}.json`), 'utf8'));
    assert.equal(manifest.installedVersions.shell.tree, manifest.installedVersions.agent.tree);
    assert.match(manifest.installedVersions.shell.tree, /^[0-9]/);

    const appliedShellId = shell.Id, appliedAgentId = agent.Id;
    await stopManager(manager); manager = undefined;
    manager = await startManager(managerEnv, logs);
    shell = await docker.getContainer(shellName).inspect(); agent = await docker.getContainer(agentName).inspect();
    assert.equal(shell.Id, appliedShellId, 'startup orphan cleanup must preserve the applied shell container');
    assert.equal(agent.Id, appliedAgentId, 'startup orphan cleanup must preserve the applied agent container');
    const appliedSocket = await execIn(shellName, ['workspace-packages', 'status']);
    assert.equal(appliedSocket.code, 0, appliedSocket.stderr);
    assert.match(appliedSocket.stdout, /"state": "applied"/);

    const duplicate = await execIn(shellName, ['workspace-packages', 'install', 'tree']);
    assert.equal(duplicate.code, 0, duplicate.stderr);
    const duplicateStatus = await request(base, managerKey, `/workspaces/${workspaceId}/packages`);
    assert.equal(duplicateStatus.job.id, appliedJobId, 'duplicate applied request must not create another image job');

    const failedRequest = await execIn(shellName, ['workspace-packages', 'install', `sma-no-such-${runId}`]);
    assert.equal(failedRequest.code, 0, failedRequest.stderr);
    const failedState = await waitFor(async () => {
      const state = await request(base, managerKey, `/workspaces/${workspaceId}/packages`);
      return state.job?.state === 'failed' ? state : false;
    }, 'invalid package failure', 5 * 60_000);
    packageJobIds.add(failedState.job.id);
    assert.match(failedState.job.error, /could not be installed/i);
    assert.deepEqual(failedState.applied, ['tree']);
    assert.equal((await docker.getContainer(shellName).inspect()).Image, shellImageId, 'failed package build must preserve shell image');
    assert.equal((await docker.getContainer(agentName).inspect()).Image, agentImageId, 'failed package build must preserve agent image');
    const finalStatus = await request(base, managerKey, `/workspaces/${workspaceId}/status`);
    assert.equal(finalStatus.status, 'running');
    assert.equal(finalStatus.busy, false);
  } catch (error) {
    error.message = `Isolated workspace capability live test failed (workspace ${workspaceId}, slot ${slot}): ${error.message}${logs.value ? `\nmanager log tail:\n${logs.value}` : ''}`;
    throw error;
  } finally {
    if (manager) await stopManager(manager).catch(() => manager?.kill('SIGKILL'));
    try {
      const packageState = JSON.parse(await readFile(path.join(dataRoot, 'manager', 'packages', `${workspaceId}.json`), 'utf8'));
      if (packageState.jobId) packageJobIds.add(packageState.jobId);
    } catch { /* No package state was persisted. */ }
    try {
      const leftovers = await docker.listContainers({ all: true, filters: { label: [`smaartex.workspace=${workspaceId}`] } });
      for (const item of leftovers) await docker.getContainer(item.Id).remove({ force: true }).catch(() => {});
    } catch { /* Docker cleanup is best effort after an earlier failure. */ }
    for (const name of [shellName, agentName, ...serviceNames]) {
      try {
        const container = docker.getContainer(name), info = await container.inspect();
        const labels = info.Config?.Labels || {};
        if (labels['smaartex.workspace'] === workspaceId || labels[testLabel] === workspaceId) await container.remove({ force: true });
      } catch { /* A failed create or prior cleanup leaves no owned container. */ }
    }
    for (const jobId of packageJobIds) for (const role of ['shell', 'agent']) {
      try { await docker.getImage(`smaartex-workspace-packages-${role}:${jobId}`).remove({ force: true }); } catch { /* Remove only tags carrying this run's exact job id. */ }
    }
    for (const name of [externalNetwork, ...workspaceNetworks]) {
      try {
        const network = docker.getNetwork(name), info = await network.inspect();
        if (info.Labels?.[testLabel] === workspaceId || info.Labels?.['smaartex.workspace'] === workspaceId) await network.remove();
      } catch { /* Network not created or already removed. */ }
    }
    await rm(dataRoot, { recursive: true, force: true });
  }
});

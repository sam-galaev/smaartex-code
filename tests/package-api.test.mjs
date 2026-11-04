import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createPackageSocket } from '../services/workspace-manager/src/package-api.ts';

function call(socketPath, { method = 'GET', path = '/status', token = 'shell-token', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ socketPath, path, method, headers: {
      authorization: `Bearer ${token}`,
      ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    if (payload !== undefined) req.end(payload); else req.end();
  });
}

test('package socket authenticates both scoped roles and dispatches only fixed operations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'package-api-'));
  const installs = [];
  const socket = await createPackageSocket({
    directory,
    tokens: { shell: 'shell-token', agent: 'agent-token' },
    canInstall: role => role === 'shell',
    install: async (packages, role) => { installs.push({ packages, role }); return { status: 'queued', packages }; },
    status: async () => ({ status: 'applied', packages: ['curl'] })
  });
  t.after(async () => { await socket.close(); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'api.sock');
  const stat = await lstat(path);
  assert.equal(stat.isSocket(), true);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(stat.uid, 1000);

  assert.deepEqual(await call(path), { status: 200, body: { status: 'applied', packages: ['curl'] } });
  assert.equal((await call(path, { token: 'bad-token' })).status, 401);
  assert.equal((await call(path, { token: 'agent-token', method: 'POST', path: '/install', body: { packages: ['curl'] } })).status, 403);
  assert.deepEqual(await call(path, { method: 'POST', path: '/install', body: { packages: ['ripgrep', 'foo+bar'] } }), {
    status: 202, body: { status: 'queued', packages: ['ripgrep', 'foo+bar'] }
  });
  assert.deepEqual(installs, [{ packages: ['ripgrep', 'foo+bar'], role: 'shell' }]);
  assert.equal((await call(path, { method: 'POST', path: '/install', body: { packages: ['x'] } })).status, 400);
  assert.equal((await call(path, { method: 'POST', path: '/install', body: { packages: ['curl'], workspaceId: 'other' } })).status, 400);
  assert.equal((await call(path, { method: 'GET', path: '/status?workspaceId=other' })).status, 404);
  assert.equal((await call(path, { method: 'POST', path: '/anything', body: {} })).status, 404);
});

test('package socket rejects malformed and oversized request bodies and contains hook errors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'package-api-'));
  const socket = await createPackageSocket({
    directory, tokens: { shell: 'shell-token', agent: 'agent-token' }, canInstall: () => true,
    install: async () => { throw new Error('private build details'); }, status: async () => { throw new Error('private status details'); }
  });
  t.after(async () => { await socket.close(); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'api.sock');
  const malformed = await call(path, { method: 'POST', path: '/install', body: '{' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.body, { error: 'Invalid request' });
  const oversized = await call(path, { method: 'POST', path: '/install', body: ' '.repeat(16 * 1024 + 1) });
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.body, { error: 'Request too large' });
  assert.deepEqual(await call(path), { status: 503, body: { error: 'Package service unavailable' } });
  const failedInstall = await call(path, { method: 'POST', path: '/install', body: { packages: ['curl'] } });
  assert.deepEqual(failedInstall, { status: 503, body: { error: 'Package service unavailable' } });
});

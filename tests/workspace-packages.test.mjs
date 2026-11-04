import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { PackageJobManager, validatePackageNames } from '../services/workspace-manager/src/packages.ts';
import { DockerPackageBuilder } from '../services/workspace-manager/src/package-builder.ts';

const bases = { shell: 'shell@sha256:base', agent: 'agent@sha256:base' };
class Store {
  data = new Map();
  async load(id) { return this.data.get(id) ?? null; }
  async save(id, state) { this.data.set(id, structuredClone(state)); }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function until(fn) {
  for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await tick(); }
  throw new Error('timed out waiting for package job');
}

test('package names accept only bare Debian names and enforce request bounds', () => {
  assert.deepEqual(validatePackageNames(['ripgrep', 'libc6', 'foo+bar', 'ripgrep']), ['ripgrep', 'libc6', 'foo+bar']);
  for (const bad of ['a', '--no-install-recommends', '../tmp', 'foo=1.2', '/etc/passwd', 'Foo']) {
    assert.throws(() => validatePackageNames([bad]));
  }
  assert.throws(() => validatePackageNames([]));
  assert.throws(() => validatePackageNames(Array(51).fill('curl')));
});

test('success persists build then applied state and subsequent requests retain packages and image lineage', async () => {
  const store = new Store(), builds = [], applies = [];
  const manager = new PackageJobManager(store, {
    async build(input) { builds.push(input); return { images: { shell: 'shell@sha256:new', agent: 'agent@sha256:new' }, installedVersions: { curl: '8.1' } }; },
    async apply(input) { applies.push(input); }
  });
  await manager.request('w1', ['curl'], bases);
  const ready = await until(async () => (await manager.getState('w1'))?.status === 'pending_restart' ? manager.getState('w1') : null);
  assert.deepEqual(ready.packages, ['curl']);
  const applied = await manager.applyPending('w1');
  assert.deepEqual(builds[0].baseImages, bases);
  assert.deepEqual(applied.installedVersions, { curl: '8.1' });
  await manager.request('w1', ['git', 'curl'], bases);
  const secondReady = await until(async () => { const s = await manager.getState('w1'); return s?.status === 'pending_restart' && s.packages.includes('git') ? s : null; });
  const second = await manager.applyPending('w1');
  assert.deepEqual(second.packages, ['curl', 'git']);
  assert.deepEqual(builds[1].baseImages, bases);
  assert.equal(applies.length, 2);
});

test('failed rebase preserves the last successfully applied image, base, and version snapshots', async () => {
  const store = new Store();
  const manager = new PackageJobManager(store, {
    async build({ packages }) { if (packages.includes('broken')) throw Error('private apt output'); return { images: { shell: 's2', agent: 'a2' }, installedVersions: { shell: { curl: '8.1' }, agent: { curl: '8.1' } } }; },
    async apply() {}
  });
  await manager.request('w2', ['curl'], bases);
  await until(async () => (await manager.getState('w2'))?.status === 'pending_restart');
  await manager.applyPending('w2');
  const newBases = { shell: 'shell@sha256:rebased', agent: 'agent@sha256:rebased' };
  await manager.request('w2', ['broken'], newBases);
  const failed = await until(async () => { const s = await manager.getState('w2'); return s?.status === 'failed' ? s : null; });
  assert.equal(failed.error.includes('private'), false);
  assert.deepEqual(failed.previousImages, { shell: 's2', agent: 'a2' });
  assert.deepEqual(failed.baseImages, newBases);
  assert.deepEqual(failed.appliedBaseImages, bases);
  assert.deepEqual(failed.appliedImages, { shell: 's2', agent: 'a2' });
  assert.deepEqual(failed.appliedInstalledVersions, { shell: { curl: '8.1' }, agent: { curl: '8.1' } });
  assert.deepEqual(failed.appliedPackages, ['curl']);
  assert.deepEqual(failed.images, undefined);
});

test('recovery applies a durable pending restart and duplicate active requests do not start another build', async () => {
  const store = new Store(), seen = [];
  await store.save('w3', { workspaceId: 'w3', status: 'pending_restart', requestedPackages: ['curl'], packages: ['curl'], previousImages: bases, images: { shell: 's3', agent: 'a3' }, installedVersions: { curl: '1' }, jobId: 'j', updatedAt: new Date().toISOString() });
  const manager = new PackageJobManager(store, {
    async build(input) { seen.push(input); return { images: bases, installedVersions: {} }; },
    async apply(input) { seen.push(input); }
  });
  await manager.recover(['w3']);
  assert.equal((await manager.getState('w3')).status, 'pending_restart');
  await manager.applyPending('w3');
  assert.equal((await manager.getState('w3')).status, 'applied');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].images, { shell: 's3', agent: 'a3' });
});

test('failed restart remains pending and recovery retries the same immutable image pair', async () => {
  const store = new Store(), deployed = [];
  let fail = true;
  const manager = new PackageJobManager(store, {
    async build() { throw new Error('must not rebuild'); },
    async apply(input) { deployed.push(input.images); if (fail) throw Error('restart failed'); }
  });
  await store.save('w4', { workspaceId: 'w4', status: 'pending_restart', requestedPackages: ['curl'], packages: ['curl'], previousImages: bases, images: { shell: 's4', agent: 'a4' }, jobId: 'j4', updatedAt: new Date().toISOString() });
  await manager.recover(['w4']);
  assert.equal((await manager.getState('w4')).status, 'pending_restart');
  await manager.applyPending('w4');
  assert.equal((await manager.getState('w4')).status, 'pending_restart');
  fail = false;
  await manager.applyPending('w4');
  assert.equal((await manager.getState('w4')).status, 'applied');
  assert.equal((await manager.getState('w4')).error, undefined);
  assert.deepEqual(deployed, [{ shell: 's4', agent: 'a4' }, { shell: 's4', agent: 'a4' }]);
});

test('duplicate requests during a build share the active job, while new packages are rejected explicitly', async () => {
  const store = new Store();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let builds = 0;
  const manager = new PackageJobManager(store, {
    async build() { builds++; await gate; return { images: { shell: 'sx', agent: 'ax' }, installedVersions: {} }; },
    async apply() {}
  });
  await manager.request('w5', ['curl'], bases);
  await until(async () => (await manager.getState('w5'))?.status === 'building');
  const duplicateRequest = manager.request('w5', ['curl'], bases);
  release();
  const duplicate = await duplicateRequest;
  assert.equal(duplicate.status, 'building');
  const ready = await until(async () => (await manager.getState('w5'))?.status === 'pending_restart');
  assert.equal(ready, true);
  assert.equal(builds, 1);
  await assert.rejects(manager.request('w5', ['git'], bases), /already active/);
});

test('startup recovery retries interrupted building state from its pinned role bases', async () => {
  const store = new Store(), built = [];
  await store.save('w6', { workspaceId: 'w6', status: 'building', requestedPackages: ['curl'], packages: ['curl'], baseImages: bases, previousImages: bases, jobId: 'j6', updatedAt: new Date().toISOString() });
  const manager = new PackageJobManager(store, {
    async build(input) { built.push(input); return { images: { shell: 's6', agent: 'a6' }, installedVersions: { curl: '1.0' } }; },
    async apply() {}
  });
  await manager.recover(['w6']);
  const ready = await until(async () => { const state = await manager.getState('w6'); return state?.status === 'pending_restart' ? state : null; });
  assert.deepEqual(built[0].baseImages, bases);
  assert.equal(ready.jobId, 'j6');
});

test('Docker package builder uses root in a mount-free isolated fixed-IP container and commits both immutable roles', async () => {
  const created = [], committed = [], commitOptions = [];
  const docker = {
    getImage(ref) { return { async inspect() { return { Id: ref.startsWith('sha256:') ? ref : `sha256:${'a'.repeat(64)}`, Config: { Entrypoint: ['/usr/bin/tini', '--'], Cmd: ['sleep', 'infinity'], User: '1000:1000', Env: ['BASE_ENV=preserved'], Labels: { 'smaartex.package-builder': 'true' } } }; } }; },
    async createContainer(options) {
      created.push(options);
      const stream = new PassThrough();
      return {
        id: `builder-container-${created.length}`,
        async attach() { return stream; },
        async start() { stream.end(`SMAARTEX_MANIFEST:{"curl":"8.5"}\n`); },
        async wait() { return { StatusCode: 0 }; },
        async commit(options) { commitOptions.push(options); const imageId = `sha256:${String(created.length).padStart(64, '0')}`; committed.push(imageId); return { Id: imageId }; },
        async remove() {}
      };
    },
    modem: { demuxStream(source, stdout, stderr) { source.on('data', chunk => stdout.write(chunk)); source.on('end', () => { stdout.end(); stderr.end(); }); } }
  };
  const builder = new DockerPackageBuilder({ docker, proxyNetwork: 'shell-egress', proxyUrl: 'http://10.203.0.2:3128', builderIp: '10.203.0.6' });
  const result = await builder.build({ workspaceId: 'workspace-1', jobId: 'job-1', packages: ['curl'], baseImages: bases });
  assert.equal(created.length, 2);
  for (const options of created) {
    assert.equal(options.User, '0:0');
    assert.deepEqual(options.Mounts, undefined);
    assert.deepEqual(options.HostConfig.Binds, undefined);
    assert.notEqual(options.HostConfig.Privileged, true);
    assert.deepEqual(options.HostConfig.CapDrop, ['NET_RAW']);
    assert.deepEqual(options.HostConfig.LogConfig, { Type: 'json-file', Config: { 'max-size': '8m', 'max-file': '2' } });
    assert.equal(options.NetworkingConfig.EndpointsConfig['shell-egress'].IPAMConfig.IPv4Address, '10.203.0.6');
    assert.deepEqual(options.Env.filter(value => /token|secret|key/i.test(value)), []);
    assert.ok(options.Env.includes('HOME=/home/dev'));
    assert.ok(options.Env.includes('HTTP_PROXY=http://smaartex-egress:3128'));
    assert.equal(options.Env.some(value => value.includes('10.203.0.2')), false);
  }
  assert.deepEqual(result.images, { shell: committed[0], agent: committed[1] });
  assert.deepEqual(result.installedVersions, { shell: { curl: '8.5' }, agent: { curl: '8.5' } });
  for (const [index, options] of commitOptions.entries()) {
    assert.deepEqual(options._query, { container: `builder-container-${index + 1}`, repo: `smaartex-workspace-packages-${index === 0 ? 'shell' : 'agent'}`, tag: 'job-1' });
    assert.deepEqual(options._body.Entrypoint, ['/usr/bin/tini', '--']);
    assert.deepEqual(options._body.Cmd, ['sleep', 'infinity']);
    assert.equal(options._body.User, '1000:1000');
    assert.deepEqual(options._body.Env, ['BASE_ENV=preserved']);
    assert.equal(options._body.Labels['smaartex.package-builder'], 'false');
    assert.equal(options._body.Labels['smaartex.package-image'], 'true');
  }
});

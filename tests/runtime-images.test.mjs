import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  BROWSER_CAPABILITY, BROWSER_CAPABILITY_LABEL, CODEX_COPY_LABEL, CODEX_COPY_REVISION, CODEX_SOURCE_LABEL,
  RUNTIME_BASE_LABEL, ensureCapabilityImage
} from '../services/workspace-manager/src/runtime-images.ts';

const imageId = n => `sha256:${String(n).repeat(64)}`;
const image = (id, labels = {}) => ({ Id: id, Config: { Labels: labels } });

class FakeDocker {
  images = new Map();
  buildCalls = [];
  listImageFilters = [];
  buildResult = image(imageId('9'));
  modem = {
    followProgress: (stream, callback) => {
      stream.resume();
      stream.once('end', () => callback(null, []));
      stream.once('error', error => callback(error));
    }
  };
  getImage(ref) {
    return { inspect: async () => {
      const found = this.images.get(ref) || [...this.images.values()].find(row => row.Id === ref);
      if (!found) throw new Error(`No such image ${ref}`);
      return structuredClone(found);
    } };
  }
  async listImages({ filters } = {}) {
    const labels = filters?.label || [];
    this.listImageFilters.push(labels);
    return [...this.images.values()]
      .filter(row => labels.every(filter => {
        const separator = filter.indexOf('=');
        return separator >= 0 && row.Config?.Labels?.[filter.slice(0, separator)] === filter.slice(separator + 1);
      }))
      .map(row => ({ Id: row.Id, RepoTags: [] }));
  }
  async buildImage(stream, options) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    this.buildCalls.push({ context: Buffer.concat(chunks), options });
    this.images.set(options.t, structuredClone(this.buildResult));
    return Readable.from([Buffer.from('{"stream":"done"}\n')]);
  }
}

const dockerWith = (runtime, source) => {
  const docker = new FakeDocker();
  docker.images.set('runtime:current', image(runtime, { [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY }));
  docker.images.set('agent:pinned', image(source, { 'smaartex.codex-version': '0.160.2' }));
  return docker;
};

test('runtime equal to source returns its immutable image id without building', async () => {
  const id = imageId('1');
  const docker = dockerWith(id, id);
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), id);
  assert.equal(docker.buildCalls.length, 0);
});

test('derives from the current capability runtime while copying the pinned Codex image', async () => {
  const runtime = imageId('2'), source = imageId('3'), output = imageId('4');
  const docker = dockerWith(runtime, source);
  docker.buildResult = image(output, {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: source,
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  });

  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), output);
  assert.equal(docker.buildCalls.length, 1);
  const { context, options } = docker.buildCalls[0];
  const files = spawnSync('tar', ['-tf', '-'], { input: context, encoding: 'utf8' });
  assert.equal(files.status, 0, files.stderr);
  assert.deepEqual(files.stdout.trim().split('\n'), ['Dockerfile']);
  const extracted = spawnSync('tar', ['-xOf', '-', 'Dockerfile'], { input: context, encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  assert.match(extracted.stdout, new RegExp(`FROM ${source} AS codex`));
  assert.match(extracted.stdout, new RegExp(`FROM ${runtime}\\n`));
  assert.match(extracted.stdout, /RUN rm -rf \/usr\/local\/lib\/node_modules\/@openai \/usr\/local\/bin\/codex/);
  assert.match(extracted.stdout, /COPY --from=codex \/usr\/local\/lib\/node_modules\/@openai \/usr\/local\/lib\/node_modules\/@openai/);
  assert.match(extracted.stdout, /RUN ln -s \.\.\/lib\/node_modules\/@openai\/codex\/bin\/codex\.js \/usr\/local\/bin\/codex/);
  assert.match(extracted.stdout, /USER 1000:1000/);
  assert.equal(options.networkmode, 'none');
  assert.equal(options.dockerfile, 'Dockerfile');
  assert.deepEqual(options.labels, {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: source,
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  });
  assert.deepEqual(docker.images.get('agent:pinned').Config.Labels, { 'smaartex.codex-version': '0.160.2' });
});

test('accepts browser capability as an exact member of a combined runtime label and builds a Codex wrapper', async () => {
  const runtime = imageId('1'), source = imageId('2'), output = imageId('3');
  for (const label of [
    'browser-packages-v1,browser-gateway-worker-v1',
    'browser-gateway-worker-v1,browser-packages-v1',
    ' browser-gateway-worker-v1 , browser-packages-v1 ',
  ]) {
    const docker = dockerWith(runtime, source);
    docker.images.set('runtime:current', image(runtime, { [BROWSER_CAPABILITY_LABEL]: label }));
    docker.buildResult = image(output, {
      [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
      [RUNTIME_BASE_LABEL]: runtime,
      [CODEX_SOURCE_LABEL]: source,
      [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
    });

    assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), output, label);
    assert.equal(docker.buildCalls.length, 1, label);
    assert.equal(docker.images.get('agent:pinned').Config.Labels[BROWSER_CAPABILITY_LABEL], undefined);
  }
});

test('reuses an exact-label cached wrapper when the current base advertises multiple capabilities', async () => {
  const runtime = imageId('4'), source = imageId('5'), cached = imageId('6');
  const docker = dockerWith(runtime, source);
  docker.images.set('runtime:current', image(runtime, {
    [BROWSER_CAPABILITY_LABEL]: 'browser-packages-v1,browser-gateway-worker-v1'
  }));
  docker.images.set('cache:correct', image(cached, {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: source,
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  }));

  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), cached);
  assert.equal(docker.buildCalls.length, 0);
  assert.ok(docker.listImageFilters[0].includes(`${BROWSER_CAPABILITY_LABEL}=${BROWSER_CAPABILITY}`));
  assert.ok(!docker.listImageFilters[0].includes(`${BROWSER_CAPABILITY_LABEL}=browser-packages-v1,browser-gateway-worker-v1`));
});

test('reuses an already derived source only when capability and runtime-base labels match', async () => {
  const runtime = imageId('5'), source = imageId('6');
  const docker = dockerWith(runtime, source);
  docker.images.set('agent:pinned', image(source, {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: imageId('7'),
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  }));
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), source);
  assert.equal(docker.buildCalls.length, 0);
});

test('reuses a cached derived image only when all source and runtime labels match', async () => {
  const runtime = imageId('a'), source = imageId('b'), cached = imageId('c');
  const docker = dockerWith(runtime, source);
  docker.images.set('cache:correct', image(cached, {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: source,
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  }));
  docker.images.set('cache:wrong-source', image(imageId('d'), {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: imageId('e'),
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  }));
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), cached);
  assert.equal(docker.buildCalls.length, 0);
});

test('refuses an unmarked runtime image before building', async () => {
  const docker = dockerWith(imageId('8'), imageId('f'));
  docker.images.set('runtime:current', image(imageId('8'), {}));
  await assert.rejects(ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), /lacks the required browser package capability/);
  assert.equal(docker.buildCalls.length, 0);
});

test('refuses a lookalike capability token before cache lookup or build', async () => {
  const docker = dockerWith(imageId('a'), imageId('b'));
  docker.images.set('runtime:current', image(imageId('a'), {
    [BROWSER_CAPABILITY_LABEL]: 'browser-packages-v1-extra'
  }));
  let cacheQueries = 0;
  const listImages = docker.listImages.bind(docker);
  docker.listImages = async (...args) => { cacheQueries++; return listImages(...args); };

  await assert.rejects(ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), /lacks the required browser package capability/);
  assert.equal(cacheQueries, 0);
  assert.equal(docker.buildCalls.length, 0);
});

test('concurrent resolution of the same immutable pair builds once', async () => {
  const runtime = imageId('1'), source = imageId('2'), output = imageId('3');
  const docker = dockerWith(runtime, source);
  docker.buildResult = image(output, {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: source,
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  });
  const ids = await Promise.all([
    ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'),
    ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned')
  ]);
  assert.deepEqual(ids, [output, output]);
  assert.equal(docker.buildCalls.length, 1);
});

test('repeated resolution avoids image listing and recovers after pruning or retagging', async () => {
  const runtime = imageId('2'), source = imageId('3'), output = imageId('4');
  const docker = dockerWith(runtime, source);
  const labels = {
    [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
    [RUNTIME_BASE_LABEL]: runtime,
    [CODEX_SOURCE_LABEL]: source,
    [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
  };
  docker.images.set('cache:first', image(output, labels));
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), output);
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), output);
  assert.equal(docker.listImageFilters.length, 1);

  docker.images.delete('cache:first');
  docker.buildResult = image(imageId('5'), labels);
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), imageId('5'));
  assert.equal(docker.listImageFilters.length, 2);
  assert.equal(docker.buildCalls.length, 1);

  const nextSource = imageId('6');
  docker.images.set('agent:pinned', image(nextSource));
  docker.buildResult = image(imageId('7'), { ...labels, [CODEX_SOURCE_LABEL]: nextSource });
  assert.equal(await ensureCapabilityImage(docker, 'runtime:current', 'agent:pinned'), imageId('7'));
  assert.equal(docker.buildCalls.length, 2);
});

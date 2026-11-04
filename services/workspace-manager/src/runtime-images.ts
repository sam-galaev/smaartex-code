import Docker from 'dockerode';
import { Readable } from 'node:stream';

export const BROWSER_CAPABILITY = 'browser-packages-v1';
export const BROWSER_CAPABILITY_LABEL = 'smaartex.capabilities';
export const RUNTIME_BASE_LABEL = 'smaartex.runtime-base';
export const CODEX_SOURCE_LABEL = 'smaartex.codex-source';
export const CODEX_COPY_LABEL = 'smaartex.codex-copy';
export const CODEX_COPY_REVISION = '2';

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const ensureLocks = new Map<string, Promise<string>>();
// Scope successful resolutions to the Docker client and immutable source IDs.
// Listing every image on each file/policy request can saturate the manager lock.
const resolvedImages = new WeakMap<RuntimeDocker, Map<string, string>>();

type ImageInfo = { Id: string; Config?: { Labels?: Record<string, string> | null } };
type RuntimeDocker = Pick<Docker, 'getImage' | 'listImages' | 'buildImage'> & { modem: Docker['modem'] };

/** Build a minimal USTAR build context containing just Dockerfile. */
export function runtimeImageContext(dockerfile: string): Buffer {
  const name = Buffer.from('Dockerfile');
  const contents = Buffer.from(dockerfile);
  const size = Math.ceil(contents.length / 512) * 512;
  const header = Buffer.alloc(512);
  name.copy(header, 0);
  Buffer.from('0000644\0').copy(header, 100);
  Buffer.from('0000000\0').copy(header, 108);
  Buffer.from('0000000\0').copy(header, 116);
  Buffer.from(contents.length.toString(8).padStart(11, '0') + '\0').copy(header, 124);
  Buffer.from('00000000000\0').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  Buffer.from('ustar\0').copy(header, 257);
  Buffer.from('00').copy(header, 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  Buffer.from(checksum.toString(8).padStart(6, '0') + '\0 ').copy(header, 148);
  const body = Buffer.alloc(size);
  contents.copy(body);
  return Buffer.concat([header, body, Buffer.alloc(1024)]);
}

function dockerfileFor(runtimeId: string, sourceId: string): string {
  return `FROM ${sourceId} AS codex\nFROM ${runtimeId}\nUSER 0:0\nRUN rm -rf /usr/local/lib/node_modules/@openai /usr/local/bin/codex && mkdir -p /usr/local/lib/node_modules\nCOPY --from=codex /usr/local/lib/node_modules/@openai /usr/local/lib/node_modules/@openai\nRUN ln -s ../lib/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex\nLABEL ${RUNTIME_BASE_LABEL}="${runtimeId}" ${CODEX_SOURCE_LABEL}="${sourceId}" ${BROWSER_CAPABILITY_LABEL}="${BROWSER_CAPABILITY}" ${CODEX_COPY_LABEL}="${CODEX_COPY_REVISION}"\nUSER 1000:1000\n`;
}

async function inspectImmutable(docker: RuntimeDocker, ref: string): Promise<ImageInfo> {
  const info = await docker.getImage(ref).inspect() as ImageInfo;
  if (!IMAGE_ID.test(info.Id)) throw new Error('Workspace image reference did not resolve to an immutable image ID');
  return info;
}

function hasBrowserCapability(info: ImageInfo): boolean {
  return info.Config?.Labels?.[BROWSER_CAPABILITY_LABEL]
    ?.split(',')
    .map(capability => capability.trim())
    .includes(BROWSER_CAPABILITY) ?? false;
}

async function cachedImage(docker: RuntimeDocker, runtimeId: string, sourceId: string): Promise<string | null> {
  const images = await docker.listImages({ all: true, filters: { label: [
    `${BROWSER_CAPABILITY_LABEL}=${BROWSER_CAPABILITY}`,
    `${RUNTIME_BASE_LABEL}=${runtimeId}`,
    `${CODEX_SOURCE_LABEL}=${sourceId}`,
    `${CODEX_COPY_LABEL}=${CODEX_COPY_REVISION}`
  ] } });
  for (const image of images) {
    for (const ref of [image.Id, ...(image.RepoTags ?? [])]) {
      try {
        const info = await inspectImmutable(docker, ref);
        const labels = info.Config?.Labels ?? {};
        if (hasBrowserCapability(info) && labels[RUNTIME_BASE_LABEL] === runtimeId && labels[CODEX_SOURCE_LABEL] === sourceId && labels[CODEX_COPY_LABEL] === CODEX_COPY_REVISION) return info.Id;
      } catch { /* Ignore stale or malformed cache entries. */ }
    }
  }
  return null;
}

async function buildImage(docker: RuntimeDocker, runtimeId: string, sourceId: string): Promise<string> {
  const tag = `smaartex-runtime-codex${CODEX_COPY_REVISION}-${runtimeId.slice(7, 19)}-${sourceId.slice(7, 19)}`;
  const stream = await docker.buildImage(Readable.from(runtimeImageContext(dockerfileFor(runtimeId, sourceId))), {
    t: tag, dockerfile: 'Dockerfile', networkmode: 'none', rm: true, forcerm: true,
    labels: {
      [RUNTIME_BASE_LABEL]: runtimeId,
      [CODEX_SOURCE_LABEL]: sourceId,
      [BROWSER_CAPABILITY_LABEL]: BROWSER_CAPABILITY,
      [CODEX_COPY_LABEL]: CODEX_COPY_REVISION
    }
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      stream.off('error', onStreamError);
      if (error) reject(error); else resolve();
    };
    const onStreamError = (error: Error) => finish(error);
    const timeout = setTimeout(() => {
      (stream as NodeJS.ReadableStream & { destroy?: (error?: Error) => void }).destroy?.(new Error('Runtime capability image build timed out'));
      finish(new Error('Runtime capability image build timed out'));
    }, 2 * 60_000);
    timeout.unref?.();
    stream.once('error', onStreamError);
    docker.modem.followProgress(stream, (error: Error | null) => finish(error));
  });
  const built = await inspectImmutable(docker, tag);
  const labels = built.Config?.Labels ?? {};
  if (!hasBrowserCapability(built) || labels[RUNTIME_BASE_LABEL] !== runtimeId || labels[CODEX_SOURCE_LABEL] !== sourceId || labels[CODEX_COPY_LABEL] !== CODEX_COPY_REVISION) throw new Error('Runtime capability image labels did not match the requested immutable sources');
  return built.Id;
}

/**
 * Resolve the per-workspace agent image onto the current browser-capable runtime
 * while retaining the exact Codex package from its immutable source image.
 */
export async function ensureCapabilityImage(docker: RuntimeDocker, runtimeImageRef: string, agentSourceRef: string): Promise<string> {
  const [runtime, source] = await Promise.all([
    inspectImmutable(docker, runtimeImageRef),
    inspectImmutable(docker, agentSourceRef)
  ]);
  if (!hasBrowserCapability(runtime)) throw new Error('Workspace runtime image lacks the required browser package capability');
  if (runtime.Id === source.Id) return runtime.Id;

  const sourceLabels = source.Config?.Labels ?? {};
  if (hasBrowserCapability(source) && sourceLabels[RUNTIME_BASE_LABEL] === runtime.Id && IMAGE_ID.test(sourceLabels[CODEX_SOURCE_LABEL] ?? '') && sourceLabels[CODEX_COPY_LABEL] === CODEX_COPY_REVISION) return source.Id;

  const key = `${runtime.Id}\n${source.Id}`;
  let resolved = resolvedImages.get(docker);
  if (!resolved) { resolved = new Map(); resolvedImages.set(docker, resolved); }
  const known = resolved.get(key);
  if (known) {
    try { await inspectImmutable(docker, known); return known; }
    catch { resolved.delete(key); } // A pruned image must be resolved again.
  }
  const existing = ensureLocks.get(key);
  if (existing) return existing;
  const work = (async () => {
    const cached = await cachedImage(docker, runtime.Id, source.Id);
    return cached ?? await buildImage(docker, runtime.Id, source.Id);
  })();
  ensureLocks.set(key, work);
  try { const result = await work; resolved.set(key, result); return result; }
  finally { if (ensureLocks.get(key) === work) ensureLocks.delete(key); }
}

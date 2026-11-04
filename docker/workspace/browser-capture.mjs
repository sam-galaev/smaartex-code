import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export const CAPTURE_LIMITS = Object.freeze({ responses: 50, bodyBytes: 2 * 1024 * 1024, totalBodyBytes: 10 * 1024 * 1024, bodyWaitMs: 5000 });

const jsonContentType = value => {
  const mime = String(value || '').split(';', 1)[0].trim().toLowerCase();
  return mime === 'application/json' || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mime) ? mime : null;
};

const secretKey = /token|secret|password|authorization|cookie|session|signature|credential|email|phone|drm|license/i;
function publicJson(value, depth = 0, budget = { nodes: 0 }) {
  budget.nodes += 1;
  if (budget.nodes > 20000 || depth > 12) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 1000).map(item => publicJson(item, depth + 1, budget));
  if (value && typeof value === 'object') {
    const safe = {};
    for (const [key, child] of Object.entries(value).slice(0, 1000)) safe[key] = secretKey.test(key) ? '[REDACTED]' : publicJson(child, depth + 1, budget);
    return safe;
  }
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
    try { const url = new URL(value); url.search = ''; url.hash = ''; return `${url.protocol}//${url.host}${url.pathname}`; } catch { return '[REDACTED_URL]'; }
  }
  return value;
}

export function createResponseCapture(limits = CAPTURE_LIMITS) {
  let observed = 0;
  let totalBodyBytes = 0;
  let chain = Promise.resolve();
  const responses = [];
  let resolveDeadline;
  const deadline = new Promise(resolve => { resolveDeadline = resolve; });
  let deadlineTimer;

  function observe(response) {
    const request = response.request();
    if (!['fetch', 'xhr'].includes(request.resourceType())) return;
    const headers = response.headers();
    const contentType = jsonContentType(headers['content-type']);
    if (!contentType || observed >= limits.responses) return;
    observed += 1;
    let parsedUrl;
    try { parsedUrl = new URL(request.url()); }
    catch { return; }
    const result = { hostname: parsedUrl.hostname, path: parsedUrl.pathname, status: response.status(), content_type: contentType };
    responses.push(result);
    chain = chain.then(async () => {
      const statedLength = Number(headers['content-length']);
      if (Number.isFinite(statedLength) && statedLength > limits.bodyBytes) {
        Object.assign(result, { body_bytes: statedLength, capture_error: 'BodyTooLarge' });
        return;
      }
      const bodyRead = Promise.resolve().then(() => response.body()).then(body => ({ body }), error => ({ error }));
      const outcome = await Promise.race([bodyRead, deadline.then(() => ({ timedOut: true }))]);
      if (outcome.timedOut) {
        Object.assign(result, { capture_error: 'BodyTimeout' });
        return;
      }
      if (outcome.error) {
        Object.assign(result, { capture_error: outcome.error?.name || 'ResponseBodyUnavailable' });
        return;
      }
      const body = outcome.body;
      const bodyBytes = Buffer.byteLength(body);
      if (bodyBytes > limits.bodyBytes) {
        Object.assign(result, { body_bytes: bodyBytes, capture_error: 'BodyTooLarge' });
        return;
      }
      if (totalBodyBytes + bodyBytes > limits.totalBodyBytes) {
        Object.assign(result, { body_bytes: bodyBytes, capture_error: 'TotalBodyLimit' });
        return;
      }
      totalBodyBytes += bodyBytes;
      let json;
      try { json = JSON.parse(body.toString('utf8')); }
      catch {
        Object.assign(result, { body_bytes: bodyBytes, parse_error: 'SyntaxError' });
        return;
      }
      Object.assign(result, { body_bytes: bodyBytes, classification: 'unclassified_json', json: publicJson(json) });
    });
  }

  return {
    observe,
    async finish() {
      deadlineTimer = setTimeout(resolveDeadline, limits.bodyWaitMs ?? CAPTURE_LIMITS.bodyWaitMs);
      try {
        await chain;
        return { responses: responses.map(response => ({ ...response })), observed, total_body_bytes: totalBodyBytes };
      } finally { clearTimeout(deadlineTimer); }
    },
  };
}

function pathParts(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0') || relativePath.includes('\\') || path.posix.isAbsolute(relativePath)) {
    throw new Error('Capture path must be relative to /workspace');
  }
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255)) {
    throw new Error('Capture path must not traverse directories');
  }
  return parts;
}

/** Atomic, private capture write below /workspace; parent traversal refuses symlinks. */
export async function saveCaptureFile(relativePath, contents, root = '/workspace') {
  const parts = pathParts(relativePath);
  const directoryFlags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC;
  let directory = await open(root, directoryFlags);
  let temporaryPath;
  try {
    for (const part of parts.slice(0, -1)) {
      const child = await open(`/proc/self/fd/${directory.fd}/${part}`, directoryFlags);
      await directory.close();
      directory = child;
    }
    const name = parts.at(-1);
    const target = `/proc/self/fd/${directory.fd}/${name}`;
    try {
      const existing = await lstat(target);
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Capture target must be a regular file');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const tempName = `.smaartex-browser-${randomBytes(12).toString('hex')}.tmp`;
    temporaryPath = `/proc/self/fd/${directory.fd}/${tempName}`;
    const file = await open(temporaryPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC, 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporaryPath, target);
    temporaryPath = undefined;
    await directory.sync();
  } finally {
    if (temporaryPath) await unlink(temporaryPath).catch(() => {});
    await directory.close();
  }
}

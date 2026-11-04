#!/usr/bin/env node
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { createResponseCapture, saveCaptureFile } from './browser-capture.mjs';

const playwrightModule = process.env.PLAYWRIGHT_MODULE || '/opt/smaartex-browser/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightModule));

function publicWebUrl(value, {httpsOnly = false} = {}) {
  const url = new URL(value);
  if (!(httpsOnly ? url.protocol === 'https:' : ['http:', 'https:'].includes(url.protocol)) || url.username || url.password) {
    throw new Error('URL must use the permitted web protocol and contain no credentials');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.')) {
    throw new Error('Local and single-label destinations are not allowed');
  }
  if (isIP(host)) {
    const parts = host.split('.').map(Number);
    if (isIP(host) === 4 && (parts[0] === 10 || parts[0] === 127 || parts[0] === 0 || (parts[0] === 169 && parts[1] === 254) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168))) {
      throw new Error('Private or local IP destinations are not allowed');
    }
    if (isIP(host) === 6 && (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:'))) {
      throw new Error('Private or local IP destinations are not allowed');
    }
  }
  return url;
}

function fixedProxy() {
  const value = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!value) throw new Error('Workspace HTTP proxy is not configured');
  const proxy = new URL(value);
  if (proxy.protocol !== 'http:' || proxy.hostname !== 'smaartex-egress' || proxy.port !== '3128' || proxy.username || proxy.password) {
    throw new Error('Workspace proxy configuration is not the managed egress proxy');
  }
  return proxy.origin;
}

function usage() {
  process.stdout.write('Usage: smaartex-browser https://public-host/path [--capture-json RELATIVE_FILE] [--wait-ms N]\n       smaartex-browser --smoke\n');
}

function captureOptions(args) {
  if (!args.length || args[0].startsWith('--')) throw new Error('Missing URL');
  const result = { url: args[0], capturePath: null, waitMs: 0, waitMsSpecified: false };
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--capture-json' && !result.capturePath && args[index + 1] && !args[index + 1].startsWith('--')) {
      result.capturePath = args[++index];
    } else if (flag === '--wait-ms' && /^\d+$/.test(args[index + 1] || '')) {
      result.waitMs = Number(args[++index]);
      result.waitMsSpecified = true;
      if (result.waitMs < 0 || result.waitMs > 30000) throw new Error('Wait time is outside the allowed range');
    } else {
      throw new Error('Invalid browser options');
    }
  }
  if (result.waitMs > 0 && !result.capturePath) throw new Error('--wait-ms requires --capture-json');
  if (result.capturePath && !result.waitMsSpecified) result.waitMs = 3000;
  return result;
}

function errorLabel(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : error?.name || 'Error';
}

export async function runBrowserCapture(urlValue, options = {}, smoke = false) {
  const request = options.request || {};
  const waitMs = options.waitMs ?? request.waitMs ?? 0;
  const scrollSteps = options.scrollSteps ?? request.scrollSteps ?? 0;
  const clickLinks = options.clickLinks ?? request.clickLinks ?? [];
  const startUrl = smoke ? 'https://browser-smoke.invalid/' : publicWebUrl(urlValue, {httpsOnly: options.gateway === true}).href;
  const proxy = smoke && !(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
    ? undefined
    : fixedProxy();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
    ...(proxy ? { proxy: { server: proxy } } : {}),
    args: ['--proxy-bypass-list=<-loopback>'],
  });
  try {
    const context = options.gateway ? await browser.newContext({ serviceWorkers: 'block' }) : null;
    const page = context ? await context.newPage() : await browser.newPage();
    const blockedHosts = [];
    const capture = options.capturePath || options.gateway || smoke ? createResponseCapture() : null;
    if (capture) page.on('response', response => capture.observe(response));
    const routes = context || page;
    if (options.gateway) {
      if (typeof context.routeWebSocket !== 'function') throw new Error('WebSocket filtering is unavailable');
      await context.routeWebSocket('**/*', socket => { blockedHosts.push('blocked'); socket.close(); });
    }
    await routes.route('**/*', async route => {
      try {
        const requestUrl = route.request().url();
        if (options.gateway && !['GET', 'HEAD', 'OPTIONS'].includes(route.request().method().toUpperCase())) {
          blockedHosts.push('blocked');
          await route.abort('blockedbyclient');
          return;
        }
        if (smoke && new URL(requestUrl).hostname === 'browser-smoke.invalid') {
          const mockUrl = new URL(requestUrl);
          if (mockUrl.pathname === '/') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Browser smoke ok</title><a href="/popup" target="_blank">Open popup</a><script>fetch("/api/data?token=must-not-be-captured").catch(()=>{});fetch("/api/mutate",{method:"POST",body:"must-not-run"}).catch(()=>{});try{new WebSocket("wss://browser-smoke.invalid/socket")}catch{}</script>' });
          } else if (mockUrl.pathname === '/api/data') {
            await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: '{"ok":true}' });
          } else if (mockUrl.pathname === '/popup') {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Popup smoke</title><script>fetch("/api/popup-mutate",{method:"POST",body:"must-not-run-popup"}).catch(()=>{});try{new WebSocket("wss://browser-smoke.invalid/popup-socket")}catch{}</script>' });
          } else {
            await route.fulfill({ status: 404, body: '' });
          }
          return;
        }
        if (requestUrl.startsWith('data:') || requestUrl.startsWith('blob:')) { await route.continue(); return; }
        publicWebUrl(requestUrl, {httpsOnly: options.gateway === true});
        await route.continue();
      } catch {
        blockedHosts.push('blocked');
        await route.abort('blockedbyclient');
      }
    });
    let response;
    try {
      response = await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch (error) {
      if (!smoke) throw error;
    }
    if (smoke && options.gateway) {
      await page.getByRole('link', { name: 'Open popup', exact: true }).click();
      await page.waitForTimeout(100);
    }
    let captureSummary = null;
    if (capture) {
      await page.waitForTimeout(waitMs);
      for (let step = 0; step < scrollSteps; step += 1) {
        await page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight, 1)));
        await page.waitForTimeout(250);
      }
      for (const label of clickLinks) {
        const locator = page.getByRole('link', { name: label, exact: true }).first();
        if (await locator.count()) {
          await locator.click({ timeout: 1500 });
          await page.waitForTimeout(500);
        }
      }
      const captured = await capture.finish();
      const parsedCount = captured.responses.filter(item => Object.hasOwn(item, 'json')).length;
      const artifact = {
        format: 'smaartex-browser-json-capture-v1',
        captured_at: new Date().toISOString(),
        source_hostname: new URL(startUrl).hostname,
        responses: captured.responses,
      };
      if (options.gateway) {
        captureSummary = { response_count: captured.responses.length, parsed_count: parsedCount };
        const redirectHosts = [];
        if (response) { let redirected = response.request().redirectedFrom(); while (redirected) { try { redirectHosts.unshift(new URL(redirected.url()).hostname); } catch {} redirected = redirected.redirectedFrom(); } }
        return { status: response?.status() ?? null, contentType: response?.headers()['content-type']?.split(';', 1)[0] || null, redirectHosts, finalHostname: new URL(page.url()).hostname, blockedRequestCount: blockedHosts.length, browserVersion: browser.version(), capture: artifact };
      } else if (options.capturePath) {
        await saveCaptureFile(options.capturePath, JSON.stringify(artifact, null, 2) + '\n');
        captureSummary = { path: options.capturePath, response_count: captured.responses.length, parsed_count: parsedCount };
      } else {
        captureSummary = { response_count: captured.responses.length, parsed_count: parsedCount };
      }
      if (smoke && !(captured.responses.length === 1 && captured.responses[0].path === '/api/data' && captured.responses[0].json?.ok === true)) {
        process.exitCode = 1;
      }
    }
    const redirectHosts = [];
    if (response) {
      let request = response.request().redirectedFrom();
      while (request) {
        try { redirectHosts.unshift(new URL(request.url()).hostname); } catch {}
        request = request.redirectedFrom();
      }
    }
    const finalUrl = page.url();
    let finalHost = null;
    try { finalHost = new URL(finalUrl).hostname || null; } catch {}
    const result = {
      status: response?.status() ?? null,
      content_type: response?.headers()['content-type']?.split(';', 1)[0] || null,
      redirect_hosts: redirectHosts,
      final_hostname: finalHost,
      blocked_request_count: blockedHosts.length,
      browser_version: browser.version(),
      ...(captureSummary ? { capture: captureSummary } : {}),
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (smoke && !(await page.title()).includes('Browser smoke ok')) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

const arg = process.argv[2];
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && arg === '--smoke') {
  await runBrowserCapture('', { waitMs: 100 }, true).catch(error => {
    process.stderr.write(`Browser smoke failed: ${error?.name || 'Error'}\n`);
    process.exitCode = 1;
  });
} else if (isMain && (arg === '--help' || !arg)) {
  usage();
  if (!arg) process.exitCode = 2;
} else if (isMain) {
  try {
    const options = captureOptions(process.argv.slice(2));
    await runBrowserCapture(options.url, options);
  } catch (error) {
    process.stderr.write(`Browser request failed: ${errorLabel(error)}\n`);
    process.exitCode = 1;
  }
}

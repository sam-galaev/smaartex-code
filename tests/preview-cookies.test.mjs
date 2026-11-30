import test from 'node:test';
import assert from 'node:assert/strict';
import { projectRequestCookies,projectResponseCookies } from '../services/preview-gateway/src/cookies.ts';

test('application cookies reach HTTP and WebSocket upstreams without platform credentials',()=>{
  assert.equal(projectRequestCookies('smaartex_preview=grant; csrftoken=csrf; __Host-smaartex=secret; sessionid=session; smaartex_session=legacy; smaartex_other=reserved'),'csrftoken=csrf; sessionid=session');
  assert.equal(projectRequestCookies('smaartex_preview=grant'),undefined);
  assert.equal(projectRequestCookies(undefined),undefined);
});

test('CSRF/session cookies remain separate and scoped to their preview host',()=>{
  assert.deepEqual(projectResponseCookies([
    'csrftoken=csrf; Path=/; SameSite=Lax',
    'sessionid=session; Domain=.smaartex.com; Path=/; HttpOnly; SameSite=Lax',
    'old=; dOmAiN = .preview.smaartex.com; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure',
    'smaartex_preview=overwrite; Path=/',
    '__Host-smaartex=overwrite; Path=/',
    'smaartex_session=overwrite; Path=/'
  ],true),[
    'csrftoken=csrf; Path=/; SameSite=Lax; Secure',
    'sessionid=session; Path=/; HttpOnly; SameSite=Lax; Secure',
    'old=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure'
  ]);
  assert.deepEqual(projectResponseCookies(['csrftoken=csrf; Path=/'],false),['csrftoken=csrf; Path=/']);
  assert.equal(projectResponseCookies(undefined,true),undefined);
});

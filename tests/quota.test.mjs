import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {once} from 'node:events';
import {classifyInferenceLimit, InferenceLimitState, QuotaSseObserver} from '../services/auth-broker/quota.mjs';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');
const isoAfter = seconds => new Date(NOW + seconds * 1000).toISOString();
const usage = retryAt => ({status:'usage_limit', error:'chatgpt_usage_limit', retryAt});
const rate = retryAt => ({status:'rate_limited', error:'chatgpt_rate_limit', retryAt});
const sse = value => `data: ${JSON.stringify(value)}\n\n`;

async function observe(chunks, options = {}) {
  const limits = [], completed = [], output = [];
  const observer = new QuotaSseObserver({now:() => NOW, onLimit:limit => limits.push(limit), onCompleted:() => completed.push(true), ...options});
  await pipeline(Readable.from(chunks), observer, new Writable({write(chunk, _encoding, done) { output.push(Buffer.from(chunk)); done(); }}));
  return {limits, completed, output:Buffer.concat(output)};
}

test('quota classification recognizes provider codes with bounded default retry periods', () => {
  for (const code of ['usage_limit_exceeded', 'usage_limit_reached', 'insufficient_quota']) {
    assert.deepEqual(classifyInferenceLimit({code}, {now:NOW}), usage(isoAfter(300)));
    assert.deepEqual(classifyInferenceLimit({type:code}, {now:NOW}), usage(isoAfter(300)));
  }
  for (const code of ['rate_limit_exceeded', 'rate_limit_reached', 'rate_limit']) {
    assert.deepEqual(classifyInferenceLimit({code}, {now:NOW}), rate(isoAfter(60)));
  }
});

test('quota classification uses explicit error message fallback without classifying unrelated failures', () => {
  for (const message of ["You've hit your usage limit. Try again later.", 'Quota exceeded']) {
    assert.deepEqual(classifyInferenceLimit({message}, {now:NOW}), usage(isoAfter(300)));
  }
  assert.deepEqual(classifyInferenceLimit({message:'Rate limit exceeded. Retry later.'}, {now:NOW}), rate(isoAfter(60)));
  for (const value of [null, undefined, {}, {code:'invalid_api_key'}, {message:'The stream disconnected before completion.'}, {message:'Request timed out'}, {message:'Input exceeds the maximum context length'}, {message:'Unknown field quota'}, {message:'Unable to read quota configuration'}]) {
    assert.equal(classifyInferenceLimit(value, {now:NOW}), null);
  }
});

test('quota reset fields accept epoch seconds, epoch milliseconds and ISO timestamps', () => {
  for (const field of ['reset_at', 'resets_at', 'reset_time']) {
    for (const value of [(NOW + 120000) / 1000, NOW + 120000, isoAfter(120)]) {
      assert.deepEqual(classifyInferenceLimit({code:'usage_limit_exceeded', [field]:value}, {now:NOW}), usage(isoAfter(120)));
    }
  }
});

test('quota retry-after accepts error and HTTP header seconds', () => {
  assert.deepEqual(classifyInferenceLimit({code:'usage_limit_exceeded', retry_after:27}, {now:NOW}), usage(isoAfter(27)));
  assert.deepEqual(classifyInferenceLimit({code:'rate_limit_exceeded'}, {now:NOW, retryAfter:'42'}), rate(isoAfter(42)));
});

test('quota retry windows clamp stale and distant resets and reject malformed reset data', () => {
  assert.deepEqual(classifyInferenceLimit({code:'usage_limit_exceeded', reset_at:NOW - 60000}, {now:NOW}), usage(isoAfter(1)));
  assert.deepEqual(classifyInferenceLimit({code:'usage_limit_exceeded', reset_at:NOW + 7 * 86400000}, {now:NOW}), usage(isoAfter(86400)));
  assert.deepEqual(classifyInferenceLimit({code:'rate_limit_exceeded', retry_after:999999}, {now:NOW}), rate(isoAfter(86400)));
  assert.deepEqual(classifyInferenceLimit({code:'usage_limit_exceeded', reset_at:'not-a-date'}, {now:NOW}), usage(isoAfter(300)));
});

test('limit state exposes defensive snapshots and expires limits', () => {
  let now = NOW;
  const state = new InferenceLimitState({now:() => now});
  assert.equal(state.snapshot(), null);
  const limit = usage(isoAfter(5));
  state.note(limit);
  limit.status = 'mutated';
  const snapshot = state.snapshot();
  assert.deepEqual(snapshot, usage(isoAfter(5)));
  snapshot.retryAt = isoAfter(999);
  assert.deepEqual(state.snapshot(), usage(isoAfter(5)));
  now += 5000;
  assert.equal(state.snapshot(), null);
});

test('a successful older inference cannot erase a newer limit observation', () => {
  const state = new InferenceLimitState({now:() => NOW});
  const earlierRequest = state.revision;
  assert.equal(Number.isInteger(earlierRequest), true);
  state.note(usage(isoAfter(300)));
  assert.ok(state.revision > earlierRequest);
  state.completed(earlierRequest);
  assert.deepEqual(state.snapshot(), usage(isoAfter(300)));
  const laterRequest = state.revision;
  state.completed(laterRequest);
  assert.equal(state.snapshot(), null);
  state.note(rate(isoAfter(60)));
  state.clear();
  assert.equal(state.snapshot(), null);
});

test('concurrent limits retain usage priority and the latest retry deadline', () => {
  const state = new InferenceLimitState({now:() => NOW});
  state.note(usage(isoAfter(300)));
  const olderRequest = state.revision;
  state.note(rate(isoAfter(600)));
  assert.deepEqual(state.snapshot(), usage(isoAfter(600)));
  state.completed(olderRequest);
  assert.deepEqual(state.snapshot(), usage(isoAfter(600)));
  state.note(usage(isoAfter(20)));
  assert.deepEqual(state.snapshot(), usage(isoAfter(600)));
});

test('SSE observes explicit errors while forwarding every byte unchanged', async () => {
  const input = Buffer.from(': heartbeat\n\n' + sse({type:'error', error:{code:'usage_limit_exceeded', reset_at:isoAfter(80)}}) + 'data: [DONE]\n\n');
  const result = await observe([input]);
  assert.deepEqual(result.limits, [usage(isoAfter(80))]);
  assert.deepEqual(result.output, input);
  assert.deepEqual(result.completed, []);
});

test('SSE handles named error events and response.failed nested errors', async () => {
  const input = 'event: error\ndata: {"code":"rate_limit_exceeded","retry_after":15}\n\n' + sse({type:'response.failed', response:{error:{code:'usage_limit_reached'}}});
  const result = await observe([Buffer.from(input)]);
  assert.deepEqual(result.limits, [rate(isoAfter(15)), usage(isoAfter(300))]);
  assert.equal(result.output.toString(), input);
});

test('SSE normal model text and completed output mentioning quota never mark account limited', async () => {
  const input = sse({type:'response.output_text.delta', delta:'Example error: usage_limit_exceeded; your quota exceeded; rate limit reached.'}) +
    sse({type:'response.completed', response:{status:'completed', output:[{content:[{text:'Your usage limit has been reached.'}]}]}});
  const result = await observe([Buffer.from(input)]);
  assert.deepEqual(result.limits, []);
  assert.deepEqual(result.completed, [true]);
  assert.equal(result.output.toString(), input);
});

test('only a verified successful completed response can clear a limit', async () => {
  const input=sse({type:'response.completed',response:{status:'failed',error:{code:'internal_error'}}})+
    sse({type:'response.completed',response:{status:'completed',error:{code:'internal_error'}}})+
    sse({type:'response.completed',response:{status:'completed',error:null}});
  const result=await observe([Buffer.from(input)]);
  assert.deepEqual(result.limits,[]);
  assert.deepEqual(result.completed,[true]);
  assert.equal(result.output.toString(),input);
});

test('SSE parses CRLF, multiline data and UTF-8 across arbitrary chunk boundaries', async () => {
  const input = Buffer.from('event: error\r\ndata: {"code":"usage_limit_exceeded",\r\ndata: "message":"Лимит: 🛑","retry_after":13}\r\n\r\n');
  const chunks = Array.from(input, byte => Buffer.from([byte]));
  const result = await observe(chunks);
  assert.deepEqual(result.limits, [usage(isoAfter(13))]);
  assert.deepEqual(result.output, input);
});

test('SSE tolerates a CRLF blank delimiter split between carriage return and newline', async () => {
  const event = 'data: {"type":"error","error":{"code":"usage_limit_exceeded"}}\r\n\r';
  const completed = 'event: response.completed\r\ndata: {"response":{"status":"completed"}}\r\n\r\n';
  const chunks = [Buffer.from(event), Buffer.from('\n' + completed)];
  const result = await observe(chunks);
  assert.deepEqual(result.limits, [usage(isoAfter(300))]);
  assert.deepEqual(result.completed, [true]);
  assert.deepEqual(result.output, Buffer.concat(chunks));
});

test('SSE ignores conflicting event names rather than treating declared model output as errors', async () => {
  const input = Buffer.from('event: error\n' + sse({type:'response.output_text.delta', message:'A usage limit error example', delta:'usage_limit_exceeded'}) +
    'event: response.failed\n' + sse({type:'response.completed', response:{status:'completed', output:[{error:{code:'usage_limit_exceeded'}}]}}));
  const result = await observe([input]);
  assert.deepEqual(result.limits, []);
  assert.deepEqual(result.output, input);
});

test('SSE cancellation drops a truncated event without inventing completion or a limit', async () => {
  const limits = [], completed = [], output = [];
  const observer = new QuotaSseObserver({now:() => NOW, onLimit:limit => limits.push(limit), onCompleted:() => completed.push(true)});
  observer.on('data', chunk => output.push(Buffer.from(chunk)));
  const input = Buffer.from('data: {"type":"error","error":{"code":"usage_limit_exceeded"}}\n');
  observer.write(input);
  const closed = once(observer, 'close');
  observer.destroy();
  await closed;
  assert.deepEqual(limits, []);
  assert.deepEqual(completed, []);
  assert.deepEqual(Buffer.concat(output), input);
});

test('SSE ignores malformed JSON and unknown errors then continues parsing', async () => {
  const input = Buffer.from('event: error\ndata: {broken JSON\n\n' + sse({type:'error', error:{code:'invalid_api_key'}}) + sse({type:'response.completed', response:{status:'completed'}}));
  const result = await observe([input]);
  assert.deepEqual(result.limits, []);
  assert.deepEqual(result.completed, [true]);
  assert.deepEqual(result.output, input);
});

test('SSE drops oversized observation events and recovers at the next event boundary', async () => {
  const oversized = Buffer.from(sse({type:'error', error:{code:'usage_limit_exceeded', message:'x'.repeat(2048)}}));
  const next = Buffer.from(sse({type:'error', error:{code:'rate_limit_exceeded'}}));
  const input = Buffer.concat([oversized, next]);
  const chunks = [];
  for (let offset = 0; offset < input.length; offset += 17) chunks.push(input.subarray(offset, offset + 17));
  const result = await observe(chunks, {maxEventBytes:256});
  assert.deepEqual(result.limits, [rate(isoAfter(60))]);
  assert.deepEqual(result.output, input);
  const singleChunk = await observe([input], {maxEventBytes:256});
  assert.deepEqual(singleChunk.limits, [rate(isoAfter(60))]);
  assert.deepEqual(singleChunk.output, input);
});

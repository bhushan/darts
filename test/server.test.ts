import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { APIError } from 'openai';
import { explainError, waitWhileStarting } from '../src/server.js';

const api = (status: number, body?: object, message?: string) => APIError.generate(status, body && { error: body }, message, new Headers());
const GOOGLE = '\n<html><head>\n<title>401 Unauthorized</title>\n</head>\n<body text=#000000 bgcolor=#ffffff>\n<h1>Error: Unauthorized</h1>\n</body></html>\n';

describe('explainError', () => {
  it("shows the server's own message and suggested action", () => {
    const text = explainError(api(402, { message: 'The $1000 spending limit is used up.', code: 'spend_limit_reached', action: 'Raise SPEND_CAP_USD.' }));
    assert.equal(text, 'Payment required (402): The $1000 spending limit is used up.\nWhat to do: Raise SPEND_CAP_USD.');
  });

  it('suggests an action when the server gives none', () => {
    assert.match(explainError(api(401, { message: 'Bad key' })), /^Not signed in \(401\): Bad key\nWhat to do: .*OPENAI_API_KEY/);
    assert.match(explainError(api(402, { message: 'No credit' })), /What to do: .*credit/);
    assert.match(explainError(api(403, { message: 'No' })), /^Access denied \(403\): No\nWhat to do: /);
  });

  it('never prints a web page', () => {
    for (const [status, label] of [[401, 'Not signed in'], [403, 'Access denied'], [500, 'Error']] as const) {
      const text = explainError(api(status, undefined, GOOGLE));
      assert.ok(text.startsWith(`${label} (${status})`), text);
      assert.doesNotMatch(text, /<|bgcolor/);
    }
  });

  it('leaves other errors as they are', () => {
    assert.equal(explainError(new Error('socket hang up')), 'socket hang up');
    assert.match(explainError(api(503, { message: 'overloaded' })), /503 overloaded/);
  });
});

describe('waitWhileStarting', () => {
  const reply = (status: number, code: string) => new Response(JSON.stringify({ error: { message: code, code } }), { status, headers: { 'content-type': 'application/json' } });

  it('waits while the server starts, then returns its answer', async () => {
    let calls = 0;
    const told: boolean[] = [];
    const get = waitWhileStarting(async () => (++calls < 4 ? reply(503, 'model_starting') : new Response('ok')), { onWaiting: (w) => told.push(w), everyMs: 1 });
    assert.equal(await (await get('http://x')).text(), 'ok');
    assert.equal(calls, 4);
    assert.deepEqual(told, [true, true, true, false]);
  });

  it('passes every other answer on at once, unread', async () => {
    for (const r of [reply(402, 'spend_limit_reached'), reply(503, 'overloaded'), new Response('<html>', { status: 503 })]) {
      let calls = 0;
      const res = await waitWhileStarting(async () => { calls++; return r; }, { onWaiting: () => assert.fail('not starting'), everyMs: 1 })('http://x');
      assert.equal(calls, 1);
      assert.ok((await res.text()).length > 0);
    }
  });

  it('gives the answer back after the time limit', async () => {
    const res = await waitWhileStarting(async () => reply(503, 'model_starting'), { everyMs: 1, limitMs: 20 })('http://x');
    assert.match(await res.text(), /model_starting/);
  });

  it('stops waiting when the user interrupts', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 10);
    const from = Date.now();
    await assert.rejects(waitWhileStarting(async () => reply(503, 'model_starting'), { everyMs: 60_000 })('http://x', { signal: stop.signal }), { name: 'AbortError' });
    assert.ok(Date.now() - from < 2000);
  });
});

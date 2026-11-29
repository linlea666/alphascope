import assert from 'node:assert/strict';
import test from 'node:test';
import { calls, mem, reset, routes } from './fakechrome.mjs';

const E = await import('../engine.js');
const { Newsroom } = await import('../lib/api.js');
const nr = () => new Newsroom('http://nr.test', 'nrt_x');
const post = (id, extra = {}) => ({ article_id: id, expires_at: new Date(Date.now() + 3600e3).toISOString(),
  account: { handle: 'alphascope_global', post_handles: ['PerpSleuth'], platform: 'x' }, posts: ['hi'], ...extra });
const S = { hourlyCap: 4 };

test('picks the first post for the account logged in here, unless it is paced, skipped or about to expire', async () => {
  const now = Date.now();
  reset({ me: 'PerpSleuth' });
  const cn = post(1, { account: { handle: 'alphascope_cn', post_handles: ['ShuJingHQ'], platform: 'x' } });
  assert.equal((await E.choose([cn, post(2)], S, now)).post.article_id, 2);
  reset({ me: 'PerpSleuth', skip: { 2: { until: now + 1000 } } });
  assert.equal((await E.choose([post(2), post(3)], S, now)).post.article_id, 3);
  reset({ me: 'perpsleuth', pace: { perpsleuth: { next: now + 60e3, times: [] } } });
  const c = await E.choose([post(4)], S, now);
  assert.equal(c.state, 'cooldown');
  reset({ me: 'perpsleuth', pace: { perpsleuth: { next: 0, times: [now - 50e3, now - 40e3, now - 30e3, now - 20e3] } } });
  assert.equal((await E.choose([post(5)], S, now)).state, 'cooldown');  // four this hour already
  reset({ me: 'PerpSleuth' });
  assert.equal((await E.choose([post(6, { expires_at: new Date(now + 60e3).toISOString() })], S, now)).state, 'waiting');
  reset({ me: 'SomeoneElse' });  // the login we remember may be old: one is still tried, the post reads the real one
  assert.equal((await E.choose([post(7)], S, now)).post.article_id, 7);
});

test('the outbox: sent results leave, an unreachable server keeps them, a refused link waits for the account fix', async () => {
  reset({ outbox: [
    { article_id: 1, result: { ok: true, x_url: 'https://x.com/a/status/11' }, tries: 0, last: 0 },
    { article_id: 2, result: { ok: true, x_url: 'https://x.com/a/status/22' }, tries: 0, last: 0 },
    { article_id: 3, result: { ok: true, x_url: 'https://x.com/b/status/33' }, tries: 0, last: 0 },
    { article_id: 4, result: { ok: true, x_url: 'https://x.com/a/status/44' }, tries: 0, last: 0 },
    { article_id: 5, result: { ok: false, error: 'x' }, tries: 0, last: 0 },
  ], history: [{ kind: 'published', article_id: 1, at: 1 }] });
  routes['1/result'] = [200, { ok: true, publication_id: 789 }];
  routes['2/result'] = 'network';
  routes['3/result'] = [422, { detail: 'the post belongs to @b, not to @a' }];
  routes['4/result'] = [409, { detail: 'article is published, only approved articles can be published' }];
  routes['5/result'] = [409, { detail: 'another client holds this post' }];
  await E.flushOutbox(nr());
  assert.deepEqual(mem.outbox.map((o) => o.article_id), [2, 3]);
  assert.equal(mem.history[0].publication_id, 789);
  assert.match(mem.alerts[0].text, /也从这些 X 账号发帖/);
  routes['2/result'] = [200, { ok: true, publication_id: 790 }];
  await E.flushOutbox(nr());  // backing off: not yet
  assert.equal(mem.outbox.length, 2);
  await E.flushOutbox(nr(), true);
  assert.deepEqual(mem.outbox.map((o) => o.article_id), [3]);
});

test('a post the facts guard refuses after it went out is flagged for a person, not retried', async () => {
  reset({ outbox: [{ article_id: 9, result: { ok: true, x_url: 'https://x.com/a/status/99' }, tries: 0, last: 0 }] });
  routes['9/result'] = [409, { detail: 'the facts changed after approval: review again' }];
  await E.flushOutbox(nr());
  assert.equal(mem.outbox.length, 0);
  assert.equal(mem.alerts[0].kind, 'unrecorded');
});

test('interrupted before Post: handed back; interrupted after the post: the reply is left to a person', async () => {
  reset({ job: { article_id: 7, phase: 'composing', post: post(7), tabId: 3 }, paused: { reason: 'stop here' } });
  routes['7/result'] = [200, { ok: true, requeued: true }];
  await E.tick();
  assert.equal(mem.job, null);
  assert.deepEqual(calls.find((c) => c[1] === '7/result')[2].ok, false);
  reset({ job: { article_id: 8, phase: 'posted', url: 'https://x.com/a/status/8', post: post(8, { reply: 'wallet' }) },
    paused: { reason: 'stop here' } });
  await E.tick();
  assert.equal(mem.job, null);
  assert.match(mem.alerts[0].text, /评论请人工补发/);
  assert.ok(!calls.some((c) => c[1] === '8/result'));  // its result was queued when it was posted
});

test('quiet hours across midnight', () => {
  const at = (h) => new Date(2026, 0, 1, h, 0);
  assert.ok(E.quiet({ from: '23:00', to: '07:00' }, at(2)));
  assert.ok(!E.quiet({ from: '23:00', to: '07:00' }, at(12)));
  assert.ok(E.quiet({ from: '12:00', to: '14:00' }, at(13)));
  assert.ok(!E.quiet(null, at(13)));
});

test('a person settles an uncertain post with its link, and the pause lifts', async () => {
  reset({ alerts: [{ id: 'u1', kind: 'uncertain', article_id: 12, at: Date.now(), handles: ['alphascope_global', 'perpsleuth'] }],
    paused: { reason: '有一篇不确定是否发出', uncertain: true } });
  routes['12/result'] = [200, { ok: true, publication_id: 5 }];
  await assert.rejects(E.resolve('u1', { url: 'https://x.com/elon/status/123456' }), /这个账号/);
  await E.resolve('u1', { url: 'https://x.com/PerpSleuth/status/1860000000000000001?s=20' });
  const sent = calls.find((c) => c[1] === '12/result')[2];
  assert.equal(sent.x_url, 'https://x.com/PerpSleuth/status/1860000000000000001');
  assert.equal(mem.paused, null);
  assert.equal(mem.alerts.length, 0);
});

test('an answer that is cut off or is not Newsroom\'s is an error, never data (no "reading filter" crash)', async () => {
  reset();
  routes['ready'] = [200, '{"posts": [{"article_id": 1'];  // the server restarted mid-answer
  const cut = await nr().call('ready');
  assert.equal(cut.ok, false);
  assert.match(cut.detail, /不是 Newsroom 的回复/);
  routes['heartbeat'] = [403, '<html><body>Forbidden by proxy</body></html>'];
  const refused = await nr().call('heartbeat', { method: 'POST', body: {} });
  assert.equal(refused.status, 403);
  assert.match(refused.detail, /Forbidden by proxy/);  // says what answered instead of a bare "403"
  routes['ready?limit=50'] = [200, '{"posts": ['];
  await E.tick('test');
  assert.equal(mem.state.state, 'error');
});

test('a post that went out from here is never taken again, even while Newsroom still lists it', async () => {
  const now = Date.now();
  reset({ me: 'PerpSleuth', posted: { 1: { url: 'https://x.com/PerpSleuth/status/1', at: now } } });
  assert.equal((await E.choose([post(1), post(2)], S, now)).post.article_id, 2);
  reset({ me: 'PerpSleuth', alerts: [{ id: 'a', kind: 'unrecorded', article_id: 3 }], history: [{ kind: 'published', article_id: 4 }] });
  assert.equal((await E.choose([post(3), post(4), post(5)], S, now)).post.article_id, 5);
  reset({ me: 'PerpSleuth', history: [{ kind: 'published', article_id: 6 }] });
  assert.equal((await E.choose([post(6)], S, now)).state, 'waiting');
});

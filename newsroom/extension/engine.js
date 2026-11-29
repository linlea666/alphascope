// The publisher: hears of ready posts, takes one at a time, posts it on X and reports the link to Newsroom.
// Whether a post should go out is Newsroom's decision (its claim answers); this only gets it out, and never twice.
//
// A post moves through job.phase: composing → pressed → posted. Everything is saved before the step it guards, so a
// service worker the browser stopped resumes safely: before "pressed" nothing went out and the post is handed back;
// after "pressed" without a link, the account's own page is searched, and if that does not settle it a person decides.
import { Newsroom } from './lib/api.js';
import { StepError, Tab } from './lib/cdp.js';
import * as store from './lib/store.js';
import * as trace from './lib/trace.js';
import * as X from './lib/xdriver.js';
import { norm, tooLong } from './lib/xtext.js';

export const VERSION = chrome.runtime.getManifest().version;
const MIN = 60e3, HOUR = 60 * MIN;
const POST_TIMEOUT = 60e3;    // how long X may take to answer the Post button
const MIN_LEFT = 2 * MIN;     // a post this close to expiring is left alone

/** Something stopped a post before Post was pressed. `everything`: pause the publisher, not just this post. */
class Stop extends Error {
  constructor(message, { everything = false, holdAccount = null } = {}) {
    super(message);
    this.everything = everything;
    this.holdAccount = holdAccount;
  }
}

const allowed = (p) => [p.account.handle, ...(p.account.post_handles || [])].map((h) => h.replace(/^@/, '').toLowerCase());
const api = async () => {
  const s = await store.settings();
  return [new Newsroom(s.base, s.token), s];
};

// ---- the cycle ------------------------------------------------------------------------------------------------------

let running = null;
/** One look at the work: report what is owed, finish an interrupted post, then post the next one that is due. */
export function tick(why = '') {
  running ??= cycle(why).catch(async (e) => {
    console.error(e);
    await status('error', '内部错误：' + e.message);
  }).finally(() => { running = null; });
  return running;
}

async function cycle() {
  const [nr, s] = await api();
  if (!s.token) return status('error', '还没填写令牌');
  await flushOutbox(nr);
  const { job } = await store.get('job');
  if (job) await resume(nr, s, job);
  const { paused } = await store.get('paused');
  if (paused) return status('paused', paused.reason);
  if (quiet(s.quiet)) return status('waiting', '勿扰时段');
  let r;
  try { r = await nr.call('ready?limit=50'); } catch { return status('error', '连不上 Newsroom'); }
  if (r.status === 401) return status('error', '令牌无效或已停用');
  if (!r.ok || !Array.isArray(r.body.posts)) return status('error', `Newsroom ${r.status} ${r.detail}`);
  const pick = await choose(r.body.posts, s);
  if (!pick.post) return status(pick.state, pick.detail);
  await publish(nr, s, pick.post);
}

/** The first post that may go now: not skipped or held, in time, for the X account logged in here, and paced. */
export async function choose(posts, s, now = Date.now()) {
  const { pace, holds, skip, me, posted: sent, history, alerts, outbox } = await store.get('pace', 'holds', 'skip', 'me',
    'posted', 'history', 'alerts', 'outbox');
  // a post that went out from here (or may have) is never taken again, even while Newsroom still lists it as ready
  // (its record was refused or is still on its way): one post on X, never two
  const out = new Set([...Object.keys(sent).map(Number), ...history.filter((h) => h.kind === 'published').map((h) => h.article_id),
    ...alerts.filter((a) => a.kind === 'uncertain' || a.kind === 'unrecorded').map((a) => a.article_id),
    ...outbox.map((o) => o.article_id)]);  // a result (or a hand-back) Newsroom hasn't heard yet: settle that first
  const live = posts.filter((p) => p.account.platform === 'x' && !out.has(p.article_id) && !(skip[p.article_id]?.until > now)
    && !(holds[p.account.handle]?.until > now) && (!p.expires_at || Date.parse(p.expires_at) - now > MIN_LEFT));
  let mine = me ? live.filter((p) => allowed(p).includes(me.toLowerCase())) : live;
  // what we remember of the login may be old (the account was switched on X): try one, the post reads the real login
  if (!mine.length && live.length) mine = live.slice(0, 1);
  if (!mine.length) {
    const held = Object.entries(holds).find(([, h]) => h.until > now);
    if (held) return { state: 'paused', detail: `@${held[0]} 暂停到 ${clock(held[1].until)}：${held[1].reason}` };
    return { state: 'waiting', detail: '没有待发稿件' };
  }
  let soonest = Infinity;
  for (const p of mine) {
    const pc = pace[(me || p.account.handle).toLowerCase()] || {};
    const recent = (pc.times || []).filter((t) => now - t < HOUR).sort();
    const capFree = recent.length >= s.hourlyCap ? recent[recent.length - s.hourlyCap] + HOUR : 0;
    const at = Math.max(pc.next || 0, capFree);
    if (at <= now) return { post: p };
    soonest = Math.min(soonest, at);
  }
  return { state: 'cooldown', detail: `${mine.length} 篇待发，下一篇 ${clock(soonest)}` };
}

// ---- one post -------------------------------------------------------------------------------------------------------

async function publish(nr, s, ready) {
  const id = ready.article_id;
  const traceAt = await trace.begin(id, { mode: s.mode === 'auto' ? '全自动' : '演练', client: browserName(), version: VERSION,
    account: ready.account.handle });
  let c;
  try { c = await nr.call(`${id}/claim`, { method: 'POST' }); } catch {
    trace.step('领取', '连不上 Newsroom');
    await finish(nr, 'claim_unreachable');
    return status('error', '领取时连不上 Newsroom');
  }
  trace.step('领取', c.ok ? '成功' : `${c.status} ${c.detail}`);
  if (!c.ok) {
    await finish(nr, 'claim_refused');
    return refusedClaim(c, ready);
  }
  const post = c.body.post;
  trace.step('稿件', `${post.posts.length} 条，配图 ${post.image_url ? '有' : '无'}，评论 ${post.reply ? '有' : '无'}；`
    + `第 1 条：${post.posts[0].slice(0, 120)}`);
  const long = tooLong(post.posts, post.account.long_posts);
  if (long) {
    trace.step('超出 X 字数', `第 ${long.index + 1} 条 ${long.length}/${long.limit}`);
    await finish(nr, 'too_long');
    await release(nr, id, `too long for X: part ${long.index + 1} weighs ${long.length}/${long.limit}`);
    await skipFor(id, 6 * HOUR, `第 ${long.index + 1} 条超出 X 字数（${long.length}/${long.limit}）`);
    return notify('稿件超出 X 字数', `#${id} 第 ${long.index + 1} 条 ${long.length}/${long.limit}，已退回 Newsroom`);
  }
  let image = null;
  if (post.image_url) {
    try {
      image = await nr.image(post.image_url);
      trace.step('下载配图', `${Math.round(image.length * 0.75 / 1024)} KB`);
    } catch (e) {
      trace.step('下载配图失败', e.message);
      await finish(nr, 'card_failed');
      await release(nr, id, 'card download failed');
      await skipFor(id, 15 * MIN, e.message);
      return status('error', `#${id} ${e.message}，15 分钟后再试`);
    }
  }
  let job = { article_id: id, post, phase: 'composing', mode: s.mode, at: Date.now(), traceAt };
  await store.set({ job });
  await status('posting', `#${id} 填写中`);
  let tab = null;
  try {
    tab = await openTab(s);
    trace.step('打开 X 标签页', s.foreground ? '前台窗口' : '后台标签页');
    job = { ...job, tabId: tab.id };
    await store.set({ job });
    await X.openComposer(tab);
    const where = await X.whereAmI(tab, allowed(post));
    if (where.login) throw new Stop('X 没有登录或登录已失效', { everything: true });
    if (where.locked) throw new Stop('X 要求验证（人机验证或账号受限），请到 X 页面处理', { everything: true });
    const me = where.handle;
    await store.set({ me });
    if (!allowed(post).includes(me.toLowerCase()))
      throw new Stop(`当前登录的是 @${me}，这篇属于 @${post.account.handle}`, { holdAccount: post.account.handle });
    job = { ...job, me };
    await X.compose(tab, post.posts, image, `AlphaScope-${id}.png`);
    const typed = await X.readBack(tab, post.posts.length);
    const off = typed.findIndex((t, i) => norm(t) !== norm(post.posts[i]));
    if (off >= 0) {
      trace.step('核对正文：不一致', `第 ${off + 1} 条\n稿件：${post.posts[off]}\n框里：${typed[off]}`);
      throw new Stop(`发帖框第 ${off + 1} 条的文字和稿件对不上（输入出错）`);
    }
    trace.step('核对正文：一致');

    if (s.mode !== 'auto') return await dryRunDone(nr, tab, job);

    // the last word is Newsroom's: claiming again checks the post and the account once more, just before posting
    const again = await nr.call(`${id}/claim`, { method: 'POST' });
    trace.step('发布前再次领取（最后检查）', again.ok ? '通过' : `${again.status} ${again.detail}`);
    if (!again.ok) {
      await closeTab(tab);
      await store.set({ job: null });
      await finish(nr, 'claim_refused');
      return refusedClaim(again, post);
    }
    job = { ...job, phase: 'pressed', pressedAt: Date.now() };
    await store.set({ job });
    await X.pressPost(tab);
  } catch (e) {
    if (job.phase === 'pressed') return uncertain(nr, job, tab, '按下发布后出错：' + e.message);
    return notPosted(nr, job, tab, e);
  }
  return afterPress(nr, s, job, tab);
}

/** Post was pressed: read X's answers and report. Nothing here ever presses Post again. */
async function afterPress(nr, s, job, tab) {
  const first = await tab.created_(0, POST_TIMEOUT);
  trace.step('X 的发帖返回', !first ? '一分钟内没有回应' : first.id ? `帖子编号 ${first.id}（${first.via}）`
    : first.error || JSON.stringify(first));
  if (!first || first.unknown) return uncertain(nr, job, tab, first ? first.error : 'X 一分钟内没有回应');
  if (first.duplicate) return uncertain(nr, job, tab, 'X 说这条内容之前发过');
  if (!first.id) {  // X refused: nothing went out
    await release(nr, job.article_id, first.error);
    await closeTab(tab);
    await store.set({ job: null });
    await pause(`X 拒绝了发帖：${first.error}`);
    await store.log({ kind: 'refused', article_id: job.article_id, note: first.error });
    await finish(nr, 'x_refused');
    return notify('X 拒绝了发帖，已暂停', first.error);
  }
  const url = `https://x.com/${first.handle || job.me}/status/${first.id}`;
  await posted(nr, job, url, job.pressedAt);
  job = { ...job, phase: 'posted', url };
  await store.set({ job });

  const notes = [];
  for (let i = 1; i < job.post.posts.length; i++) {
    const part = await tab.created_(i, 30e3);
    trace.step(`串推第 ${i} 条`, part?.id ? `帖子编号 ${part.id}` : part?.error || '没有回应');
    if (!part?.id) notes.push(`串推第 ${i} 条可能没发出（${part?.error || '没有回应'}）`);
  }
  if (job.post.reply) {
    try {
      const n = tab.created.length;
      await X.composeReply(tab, url, job.post.reply);
      const [typed] = await X.readBack(tab, 1);
      if (norm(typed) !== norm(job.post.reply)) throw new Error('评论框文字和稿件对不上');
      await X.pressPost(tab);
      const r = await tab.created_(n, 30e3);
      trace.step('评论的发帖返回', r?.id ? `帖子编号 ${r.id}（${r.via}）` : r?.error || '没有回应');
      if (!r?.id) notes.push(`评论可能没发出（${r?.error || '没有回应'}）`);
    } catch (e) {
      trace.step('评论没发出', e.message);
      notes.push('评论没发出：' + e.message);
    }
  }
  await closeTab(tab);
  await store.set({ job: null, fails: 0 });
  await finish(nr, notes.length ? 'published_with_gaps' : 'published', { url, ui: tab.ui });
  if (notes.length) {
    await store.alert({ kind: 'note', article_id: job.article_id, text: notes.join('；'), url });
    await notify(`#${job.article_id} 主帖已发，但有遗漏`, notes.join('；'));
  }
  await status('idle', `#${job.article_id} 已发布`);
}

async function dryRunDone(nr, tab, job) {
  await tab.detach();  // the filled composer stays open for a look
  trace.step('演练：填好未发布');
  await finish(nr, 'dry_run', { ui: tab.ui });
  await release(nr, job.article_id, 'dry run: filled in, not posted');
  await store.set({ job: null, fails: 0 });
  await skipFor(job.article_id, 30 * MIN, '演练过');
  await pause('演练完成：请看新开的 X 标签页里填好的内容（不要在那里手动点发布，关掉即可）。没问题就切到「全自动」再继续。');
  await store.log({ kind: 'dry_run', article_id: job.article_id, note: '已填好未发布' });
  await notify('演练完成', `#${job.article_id} 已在 X 标签页填好，没有发布。请查看后关闭该标签页。`);
}

/** Before Post was pressed: nothing went out, so the post goes back to Newsroom. */
async function notPosted(nr, job, tab, e) {
  trace.step('没发出，退回 Newsroom', e.message);
  await finish(nr, 'not_posted', { ui: tab?.ui });
  await closeTab(tab);
  await release(nr, job.article_id, e.message);
  await store.set({ job: null });
  const stop = e instanceof Stop ? e : null;
  if (stop?.holdAccount) await holdAccount(stop.holdAccount, 30 * MIN, e.message);
  else await skipFor(job.article_id, 15 * MIN, e.message);
  let { fails } = await store.get('fails');
  if (!stop?.holdAccount) fails += 1;  // the wrong login is a setting to fix, not a failure of the publisher
  await store.set({ fails });
  await store.log({ kind: 'failed', article_id: job.article_id, note: e.message });
  const why = e instanceof StepError ? `X 页面操作失败（可能改版了）：${e.message}` : e.message;
  if (stop?.everything || fails >= 2) {
    await pause(fails >= 2 && !stop?.everything ? `连续 ${fails} 次失败，已暂停：${why}` : why);
    return notify('发布已暂停', why);
  }
  await status('error', why);
  return notify(`#${job.article_id} 没发出，已退回`, why);
}

/** Post was pressed but we do not know what happened. Look on the account's page; never post again. */
async function uncertain(nr, job, tab, why) {
  trace.step('不确定是否发出，去账号主页核对', why);
  let url = null;
  try {
    if (!tab || tab.detached) tab = await openTab(await store.settings());
    if (!job.me) {
      await tab.navigate('https://x.com/home');
      job.me = (await X.whereAmI(tab, allowed(job.post))).handle;
    }
    if (!job.me) throw new Error('读不到登录的 X 账号');
    url = await X.findOwnPost(tab, job.me, job.post.posts[0]);
  } catch (e) { why += '；核对主页时出错：' + e.message; }
  await closeTab(tab);
  if (url) {
    await posted(nr, job, url, job.pressedAt, '在账号主页核对到已发出');
    await finish(nr, 'published_found_on_profile', { url, ui: tab?.ui });
    await store.set({ job: null });
    await store.alert({ kind: 'note', article_id: job.article_id, url,
      text: `发布过程有异常（${why}），已在主页找到这条并回传；串推和评论请人工看一眼` });
    return status('idle', `#${job.article_id} 已核对发出`);
  }
  await finish(nr, 'uncertain', { ui: tab?.ui });
  await store.alert({ kind: 'uncertain', article_id: job.article_id, text: why, preview: job.post.posts[0].slice(0, 120),
    me: job.me, handles: allowed(job.post) });
  await store.set({ job: null });
  await pause('有一篇不确定是否发出，请到侧边栏处理后再继续');
  await notify('需要你确认：这篇发出去了吗？', `#${job.article_id}：${why}`);
}

/** The browser stopped us mid-post: pick up safely. */
async function resume(nr, s, job) {
  await trace.begin(job.article_id, {}, job.traceAt);
  trace.step('插件被浏览器中断后恢复', `当时在：${job.phase}`);
  if (job.phase !== 'pressed') await finish(nr, job.phase === 'composing' ? 'interrupted_before_post' : 'interrupted_after_post');
  if (job.tabId) await chrome.debugger.detach({ tabId: job.tabId }).catch(() => {});
  if (job.phase === 'composing') {
    if (job.tabId) await chrome.tabs.remove(job.tabId).catch(() => {});
    await release(nr, job.article_id, 'interrupted before posting');
    await store.set({ job: null });
    return store.log({ kind: 'failed', article_id: job.article_id, note: '发布前被中断，已退回' });
  }
  if (job.phase === 'pressed') {
    if (job.tabId) await chrome.tabs.remove(job.tabId).catch(() => {});
    return uncertain(nr, job, null, '按下发布后插件被中断');
  }
  // posted: the link is already in the outbox; the thread check and the reply are not redone
  if (job.tabId) await chrome.tabs.remove(job.tabId).catch(() => {});
  await store.set({ job: null });
  if (job.post.reply) await store.alert({ kind: 'note', article_id: job.article_id, url: job.url,
    text: '主帖已发并回传，但插件在发评论前被中断：评论请人工补发' });
}

// ---- reporting ------------------------------------------------------------------------------------------------------

async function posted(nr, job, url, pressedAt, note = '') {
  const result = { ok: true, x_url: url, published_at: new Date(pressedAt || Date.now()).toISOString(), final_text: null };
  const { posted: sent } = await store.get('posted');
  const keep = Object.entries(sent).sort((a, b) => b[1].at - a[1].at).slice(0, 499);
  await store.set({ posted: { ...Object.fromEntries(keep), [job.article_id]: { url, at: Date.now() } } });
  await enqueue({ article_id: job.article_id, result, tries: 0, last: 0 });
  const { pace } = await store.get('pace');
  const h = (job.me || job.post.account.handle).toLowerCase();
  const s = await store.settings();
  const [lo, hi] = s.jitterSec;
  const now = Date.now();
  pace[h] = { next: now + s.gapMin * MIN + (lo + Math.random() * (hi - lo)) * 1e3,
    times: [...(pace[h]?.times || []).filter((t) => now - t < HOUR), now] };
  await store.set({ pace });
  await store.log({ kind: 'published', article_id: job.article_id, url, note });
  trace.step('主帖已发出，回传 Newsroom', url);
  await flushOutbox(nr);
}

async function release(nr, id, error) {
  await enqueue({ article_id: id, result: { ok: false, error: String(error).slice(0, 900) }, tries: 0, last: 0 });
  await flushOutbox(nr);
}

// every change to the outbox goes through this one queue, so the side panel and the publisher never overwrite it
let outboxLock = Promise.resolve();
function locked(fn) {
  const p = outboxLock.then(fn);
  outboxLock = p.catch(() => {});
  return p;
}
const enqueue = (item) => locked(async () => {
  const { outbox } = await store.get('outbox');
  await store.set({ outbox: [...outbox, item] });
});

/** Sends every result still owed. A post that went out is only ever reported again, never posted again. */
export const flushOutbox = (nr, force = false) => locked(() => flush(nr, force));

async function flush(nr, force) {
  const { outbox } = await store.get('outbox');
  if (!outbox.length) return;
  const keep = [];
  for (const item of outbox) {
    const wait = Math.min(2 ** item.tries * 15e3, 10 * MIN);
    if (item.tries && !force && Date.now() - item.last < wait) { keep.push(item); continue; }
    let r;
    try { r = await nr.call(`${item.article_id}/result`, { method: 'POST', body: item.result }); }
    catch { keep.push({ ...item, tries: item.tries + 1, last: Date.now(), error: '网络错误' }); continue; }
    const mine = trace.active()?.article_id === item.article_id && item.result.ok;
    if (r.ok) {
      if (mine) trace.step('Newsroom 已登记', `发布记录 ${r.body.publication_id}，检查 ${r.body.guard || ''}`);
      if (item.result.ok) await markHistory(item.article_id, { publication_id: r.body.publication_id });
      continue;
    }
    const d = r.detail;
    if (mine) trace.step('Newsroom 没登记', `${r.status} ${d}`);
    if (!item.result.ok) continue;  // a hand-back nobody can take any more: nothing to do
    if (r.status === 409 && /article is published/.test(d)) continue;  // recorded already (by hand, say)
    if (r.status === 404 || r.status === 409) {  // facts changed, guard failed: a person decides
      await store.alert({ kind: 'unrecorded', article_id: item.article_id, url: item.result.x_url, result: item.result,
        text: `帖子已发出，但 Newsroom 不登记：${d}。可以点「重新回传」再试一次；还不行请到 Newsroom 处理` });
      await notify('已发出但未登记', `#${item.article_id}：${d}`);
      continue;
    }
    const first = !item.error || item.status !== r.status;
    keep.push({ ...item, tries: item.tries + 1, last: Date.now(), status: r.status, error: `${r.status} ${d}` });
    if (r.status === 422 && first) {
      await store.alert({ kind: 'note', article_id: item.article_id, url: item.result.x_url,
        text: `回传被拒：${d}。请到 Newsroom「账号 → 也从这些 X 账号发帖」加上这个用户名，插件会自动重试` });
      await notify('回传被拒，需要改账号设置', d);
    }
  }
  await store.set({ outbox: keep });
}

async function markHistory(article_id, extra) {
  const { history } = await store.get('history');
  const i = history.findIndex((h) => h.article_id === article_id && h.kind === 'published');
  if (i >= 0) history[i] = { ...history[i], ...extra };
  await store.set({ history });
}

async function refusedClaim(r, post) {
  const id = post.article_id;
  if (r.status === 401) return pause('令牌无效或已停用');
  if (r.status === 423) {
    await holdAccount(post.account.handle, 30 * MIN, r.detail);
    return status('paused', `@${post.account.handle} 暂不能发：${r.detail}`);
  }
  await skipFor(id, r.status === 403 ? 6 * HOUR : 15 * MIN, `Newsroom 不让领取：${r.detail}`);
  await store.log({ kind: 'skipped', article_id: id, note: `${r.status} ${r.detail}` });
  return status('idle', `#${id} 跳过：${r.detail}`);
}

// ---- a person's answers (from the side panel) ------------------------------------------------------------------------

export async function resolve(alertId, { url, notPosted: none }) {
  const [nr] = await api();
  const { alerts } = await store.get('alerts');
  const a = alerts.find((x) => x.id === alertId);
  if (!a) return;
  if (url) {
    const m = /^https:\/\/(?:x|twitter)\.com\/(\w{1,15})\/status\/(\d{5,25})/.exec(url.trim());
    if (!m || (a.handles && !a.handles.includes(m[1].toLowerCase()))) throw new Error('请粘贴这个账号的帖子链接（x.com/用户名/status/数字）');
    await posted(nr, { article_id: a.article_id, me: m[1], post: { account: { handle: m[1] } } },
      `https://x.com/${m[1]}/status/${m[2]}`, a.at, '人工确认已发出');
  } else if (none) {
    await release(nr, a.article_id, 'operator confirmed nothing was posted');
  }
  const rest = alerts.filter((x) => x.id !== alertId);
  await store.set({ alerts: rest });
  const { paused } = await store.get('paused');
  if (paused?.uncertain && !rest.some((x) => x.kind === 'uncertain')) await store.set({ paused: null });
}

// ---- state, pace, notifications --------------------------------------------------------------------------------------

async function pause(reason) {
  await store.set({ paused: { reason, at: Date.now(), uncertain: /不确定/.test(reason) } });
  await status('paused', reason);
}
async function skipFor(id, ms, reason) {
  const { skip } = await store.get('skip');
  const now = Date.now();
  for (const k of Object.keys(skip)) if (skip[k].until < now) delete skip[k];
  skip[id] = { until: now + ms, reason };
  await store.set({ skip });
}
async function holdAccount(handle, ms, reason) {
  const { holds } = await store.get('holds');
  holds[handle] = { until: Date.now() + ms, reason };
  await store.set({ holds });
}

export async function status(state, detail = '') {
  const { state: old } = await store.get('state');
  await store.set({ state: { state, detail, at: Date.now() } });
  const badge = { posting: '…', error: '!', paused: '||' }[state] || '';
  chrome.action.setBadgeText({ text: badge }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: state === 'error' ? '#c0392b' : state === 'paused' ? '#b9770e' : '#21483e' }).catch(() => {});
  if (old.state !== state || old.detail !== detail) heartbeat().catch(() => {});
}

export async function heartbeat() {
  const [nr, s] = await api();
  if (!s.token) return;
  const { state, outbox, history, me, paused } = await store.get('state', 'outbox', 'history', 'me', 'paused');
  const midnight = new Date().setHours(0, 0, 0, 0);
  const st = paused ? 'paused' : s.mode !== 'auto' && state.state === 'idle' ? 'dry_run' : state.state;
  const r = await nr.call('heartbeat', { method: 'POST', body: {
    client: s.client || browserName(), version: VERSION, x_handle: me, state: st, detail: (paused?.reason || state.detail || '').slice(0, 300),
    posted_today: history.filter((h) => h.kind === 'published' && h.at >= midnight).length,
    pending_results: outbox.filter((o) => o.result.ok).length } });
  if (r.ok) await store.set({ accounts: r.body.accounts, tokenName: r.body.token, othersReady: r.body.others_ready || [] });
}

export function browserName() {
  return (globalThis.navigator?.userAgentData?.brands || []).some((b) => /edge/i.test(b.brand)) ? 'edge' : 'chrome';
}

async function notify(title, message) {
  try {
    await chrome.notifications.create({ type: 'basic', iconUrl: 'icons/128.png', title, message: String(message).slice(0, 300),
      priority: 2, requireInteraction: /暂停|确认|未登记/.test(title) });
  } catch { /* notifications are switched off for the browser */ }
}

async function openTab(s) {
  let tabId;
  if (s.foreground) {
    const w = await chrome.windows.create({ url: 'about:blank', focused: true, width: 1100, height: 900 });
    tabId = w.tabs[0].id;
  } else {
    tabId = (await chrome.tabs.create({ url: 'about:blank', active: false })).id;
  }
  try { return await Tab.attach(tabId); } catch (e) {
    await chrome.tabs.remove(tabId).catch(() => {});
    throw new Stop('无法控制标签页：' + e.message);
  }
}

async function closeTab(tab) {
  if (!tab) return;
  // closed while still attached, so a leave prompt the page managed to set anyway is answered (cdp.js), then let go
  await chrome.tabs.remove(tab.id).catch(() => {});
  await tab.detach();
}

export function quiet(q, d = new Date()) {
  if (!q?.from || !q?.to) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  const [a, b] = [q.from, q.to].map((t) => { const [h, mm] = t.split(':').map(Number); return h * 60 + mm; });
  return a <= b ? m >= a && m < b : m >= a || m < b;
}

const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

// ---- hearing of new posts at once -------------------------------------------------------------------------------------

let polling = false;
/** Chained long polls (GET /feed/wait): a new ready post wakes the publisher within seconds. Each answer also
 *  touches extension storage, which keeps the service worker alive while the browser runs. */
export async function listen() {
  if (polling) return;
  polling = true;
  try {
    let known = [];
    for (;;) {
      const [nr, s] = await api();
      if (!s.token) return;
      let r;
      try { r = await nr.call(`wait?timeout=25&known=${known.join(',')}`, { timeout: 40e3 }); } catch {
        await new Promise((ok) => setTimeout(ok, 15e3));
        continue;
      }
      if (r.status === 401) return status('error', '令牌无效或已停用');
      if (!r.ok) { await new Promise((ok) => setTimeout(ok, 15e3)); continue; }
      known = r.body.posts.map((p) => p.article_id);
      await store.set({ readyCount: known.length, readyAt: Date.now() });
      if (r.body.new.length) tick('new post');
    }
  } finally { polling = false; }
}

/** Sends an unrecorded post's result again (Newsroom refused it before; it may take it now). */
export async function rereport(nr, alertId) {
  const { alerts } = await store.get('alerts');
  const a = alerts.find((x) => x.id === alertId);
  if (!a) return;
  const result = a.result || { ok: true, x_url: a.url, published_at: new Date(a.at).toISOString(), final_text: null };
  await store.set({ alerts: alerts.filter((x) => x.id !== alertId) });
  await enqueue({ article_id: a.article_id, result, tries: 0, last: 0 });
  await flushOutbox(nr, true);
}

/** Ends the post's log and sends it to Newsroom (best effort: a log never holds up a post). */
async function finish(nr, outcome, extra = {}) {
  const tr = await trace.end(outcome, extra);
  if (!tr) return;
  await nr.call(`${tr.article_id}/trace`, { method: 'POST', body: { outcome, client: browserName(), version: VERSION,
    ui: extra.ui || null, started_at: new Date(tr.at).toISOString(), meta: tr.meta || {}, steps: tr.steps } }).catch(() => {});
}

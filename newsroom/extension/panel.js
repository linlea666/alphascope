// The side panel: what the publisher is doing, what needs a person, and its settings. All work happens in the
// worker; this only shows storage and sends commands.
import * as store from './lib/store.js';
import { asText } from './lib/trace.js';

const $ = (id) => document.getElementById(id);
const STATES = { idle: '空闲', waiting: '等稿中', cooldown: '间隔等待', posting: '正在发布', paused: '已暂停', error: '出错' };
const OUTCOMES = { published: '已发布', published_with_gaps: '已发布（有遗漏）', published_found_on_profile: '主页核对到已发出',
  dry_run: '演练', not_posted: '没发出', uncertain: '不确定是否发出', claim_refused: '领取被拒', claim_unreachable: '连不上 Newsroom',
  too_long: '超出字数', card_failed: '配图下载失败', x_refused: 'X 拒绝发帖', interrupted_before_post: '中断（未发出）',
  interrupted_after_post: '中断（已发出）' };
const KINDS = { published: '已发布', failed: '没发出', refused: 'X 拒绝', skipped: '跳过', dry_run: '演练' };
const time = (ms) => new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

function el(parent, tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  parent.append(n);
  return n;
}
function link(parent, url, text) {
  const a = el(parent, 'a', text || url);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}
const note = (s) => { $('msg').textContent = s || ''; };

async function send(cmd, extra = {}) {
  const r = await chrome.runtime.sendMessage({ cmd, ...extra });
  if (!r?.ok) throw new Error(r?.error || '插件后台没有回应');
  return r;
}
function act(btn, fn) {
  btn.onclick = async () => {
    btn.disabled = true;
    try { note(''); await fn(); } catch (e) { note(e.message); } finally { btn.disabled = false; }
  };
}

async function render() {
  const d = await store.get('state', 'paused', 'job', 'outbox', 'alerts', 'history', 'me', 'readyCount', 'accounts', 'tokenName',
    'othersReady', 'traces');
  const s = await store.settings();
  const st = d.paused ? 'paused' : d.state.state;
  $('state').textContent = STATES[st] || st;
  $('dot').className = { posting: 'good', idle: 'good', waiting: 'good', cooldown: 'good', paused: 'warn', error: 'bad' }[st] || '';
  $('detail').textContent = d.paused?.reason || d.state.detail || '';
  $('mode').textContent = s.mode === 'auto' ? '全自动' : '演练';
  $('mode').className = 'chip' + (s.mode === 'auto' ? ' auto' : '');
  const midnight = new Date().setHours(0, 0, 0, 0);
  $('facts').textContent = [d.me ? `X 登录：@${d.me}` : 'X 登录：还没读到', `可发 ${d.readyCount ?? '—'} 篇`,
    `今天已发 ${d.history.filter((h) => h.kind === 'published' && h.at >= midnight).length} 篇`,
    d.tokenName ? `令牌：${d.tokenName}` : null].filter(Boolean).join(' · ')
    // ready posts of accounts this token can't post for: the other browser's, so "0" here isn't a stall
    + (d.othersReady?.length ? `\n另外 ${d.othersReady.map((o) => `@${o.handle} 有 ${o.n} 篇`).join('、')}可发，由另一个浏览器（另一个令牌）发` : '');
  const access = await chrome.permissions.contains({ origins: sites() }).catch(() => true);
  $('access').hidden = access;
  $('toggle').textContent = d.paused ? '继续发布' : '暂停';
  $('toggle').className = d.paused ? '' : 'danger';
  document.querySelectorAll('input[name=mode]').forEach((r) => { r.checked = r.value === s.mode; });

  const alerts = $('alerts');
  alerts.replaceChildren();
  if (d.alerts.length) el(alerts, 'h2', `需要你处理（${d.alerts.length}）`);
  for (const a of d.alerts) {
    const box = el(alerts, 'div', null, 'alert' + (a.kind === 'uncertain' ? ' uncertain' : ''));
    el(box, 'b', `#${a.article_id} · ${a.kind === 'uncertain' ? '不确定是否发出' : a.kind === 'unrecorded' ? '已发出但未登记' : '提醒'}`);
    el(box, 'p', a.text);
    if (a.preview) el(box, 'blockquote', a.preview);
    if (a.url) link(el(box, 'p'), a.url);
    el(box, 'p', time(a.at), 'muted');
    if (a.kind === 'uncertain') {
      if (a.me) link(el(box, 'p'), `https://x.com/${a.me}`, `打开 @${a.me} 主页核对`);
      const input = el(el(box, 'label', '已经发出：粘贴主帖链接'), 'input');
      input.placeholder = 'https://x.com/用户名/status/…';
      const row = el(box, 'div', null, 'row');
      act(el(row, 'button', '已发出，回传这个链接'), () => send('resolve', { id: a.id, url: input.value }));
      act(el(row, 'button', '确认没发出，退回 Newsroom', 'quiet'), async () => {
        if (confirm('请先在 X 上确认这篇确实没有发出。确定吗？')) await send('resolve', { id: a.id, notPosted: true });
      });
    } else {
      if (a.kind === 'unrecorded' && a.url) act(el(box, 'button', '重新回传'), () => send('rereport', { id: a.id }));
      act(el(box, 'button', '知道了', 'quiet'), () => send('dismiss', { id: a.id }));
    }
  }

  const job = $('job');
  job.replaceChildren();
  if (d.job) {
    el(job, 'h2', `正在处理 #${d.job.article_id}`);
    el(job, 'p', `${d.job.post.account.handle} · ${{ composing: '填写中', pressed: '已点发布，等待 X 确认', posted: '主帖已发，处理串推和评论' }[d.job.phase] || d.job.phase}`);
    el(job, 'blockquote', d.job.post.posts[0].slice(0, 160));
  }

  const out = $('outbox');
  out.replaceChildren();
  const owed = d.outbox.filter((o) => o.result.ok);
  if (owed.length) {
    el(out, 'h2', `待回传（${owed.length}）：帖子已发出，正在补登记`);
    const ol = el(out, 'ol');
    for (const o of owed) {
      const li = el(ol, 'li', `#${o.article_id} `);
      link(li, o.result.x_url, '帖子');
      if (o.error) el(li, 'span', ` · 第 ${o.tries} 次失败：${o.error}`, 'muted');
    }
    act(el(out, 'button', '立即重试回传', 'quiet'), () => send('retry'));
  }

  const hist = $('history');
  hist.replaceChildren();
  if (!d.history.length) el(hist, 'li', '还没有记录', 'muted');
  for (const h of d.history.slice(0, 25)) {
    const li = el(hist, 'li', `${time(h.at)} · #${h.article_id} · ${KINDS[h.kind] || h.kind}`);
    if (h.url) { li.append(' · '); link(li, h.url, '帖子'); }
    if (h.publication_id) el(li, 'span', ` · 已登记 #${h.publication_id}`, 'muted');
    if (h.note) el(li, 'span', ` · ${h.note}`, 'muted');
  }

  const tr = $('traces');
  const open = new Set([...tr.querySelectorAll('details[open]')].map((x) => x.dataset.key));  // keep what is unfolded
  tr.replaceChildren();
  if (!d.traces.length) el(tr, 'p', '还没有记录', 'muted');
  for (const t of d.traces.slice(0, 15)) {
    const box = el(tr, 'details');
    box.dataset.key = `${t.article_id}-${t.at}`;
    box.open = open.has(box.dataset.key);
    const last = t.steps[t.steps.length - 1];
    el(box, 'summary', `${time(t.at)} · #${t.article_id} · ${OUTCOMES[t.outcome] || t.outcome || '进行中'}`
      + (t.ui ? ` · ${t.ui === 'classic' ? '旧版页面' : '新版页面'}` : '') + (last && !t.outcome ? ` · ${last.s}` : ''));
    el(box, 'pre', asText(t), 'trace');
    act(el(box, 'button', '复制这次的过程', 'quiet'), async () => {
      await navigator.clipboard.writeText(asText(t));
      note(`已复制 #${t.article_id} 的发布过程`);
    });
  }

  if (document.activeElement?.closest('#settings')) return;  // do not overwrite what is being typed
  $('base').value = s.base;
  $('client').value = s.client;
  $('gapMin').value = s.gapMin;
  $('hourlyCap').value = s.hourlyCap;
  [$('jitterLo').value, $('jitterHi').value] = s.jitterSec;
  $('quietFrom').value = s.quiet?.from || '';
  $('quietTo').value = s.quiet?.to || '';
  $('foreground').checked = s.foreground;
  if (!s.token) $('settings').open = true;
  $('who').textContent = d.accounts?.length
    ? '这个令牌能发：' + d.accounts.map((a) => `@${a.handle}${a.post_handles?.length ? `（从 @${a.post_handles.join(' / @')} 发）` : ''}${a.status === 'active' ? '' : ' · 已暂停'}`).join('，')
    : '';
}

act($('toggle'), async () => {
  const { paused } = await store.get('paused');
  await send(paused ? 'resume' : 'pause');
});
act($('now'), () => send('tick'));
document.querySelectorAll('input[name=mode]').forEach((r) => {
  r.onchange = async () => {
    if (r.value === 'auto' && !confirm('切到全自动后，插件会自己点「发布」，把可发稿件逐篇发到当前登录的 X 账号。确定吗？')) {
      await render();
      return;
    }
    try { await send('settings', { settings: { mode: r.value } }); note(r.value === 'auto' ? '已切到全自动。如果之前暂停了，请点「继续发布」。' : '已切到演练。'); }
    catch (e) { note(e.message); }
  };
});
act($('save'), async () => {
  const num = (id, lo, hi) => Math.min(hi, Math.max(lo, Number($(id).value) || lo));
  const lo = num('jitterLo', 0, 600);
  const settings = { base: $('base').value.trim().replace(/\/+$/, ''), client: $('client').value.trim().slice(0, 40),
    gapMin: num('gapMin', 1, 240), hourlyCap: num('hourlyCap', 1, 30), jitterSec: [lo, Math.max(lo, num('jitterHi', 0, 900))],
    quiet: $('quietFrom').value && $('quietTo').value ? { from: $('quietFrom').value, to: $('quietTo').value } : null,
    foreground: $('foreground').checked };
  const token = $('token').value.trim();
  if (token) settings.token = token;
  await send('settings', { settings });
  $('token').value = '';
  note('已保存。');
  $('settings').querySelector('input')?.blur();
  await render();
});
// the sites the publisher has to reach: Newsroom and X. Edge can install an unpacked extension with site access
// switched off; asking here (a click) turns it back on
function sites() {
  let origin = null;
  try { const u = new URL($('base').value.trim() || store.DEFAULTS.settings.base); origin = `${u.protocol}//${u.hostname}/*`; }
  catch { /* the save button reports a malformed address */ }
  return [...(origin ? [origin] : []), 'https://x.com/*'];
}
act($('check'), async () => {
  // asked first and synchronously in the click, before anything else is awaited, so the browser counts it as the user's
  const granted = await chrome.permissions.request({ origins: sites() }).catch(() => false);
  try {
    const r = await send('check');
    note(`连接正常：令牌「${r.token}」，能发 ${r.accounts.map((a) => '@' + a.handle).join('、') || '所有账号'}`);
  } catch (e) {
    throw new Error(granted ? e.message : `${e.message}。插件没有访问 Newsroom / X 的权限：在扩展详情的「站点访问」里把 `
      + `${sites().join('、')} 打开，再点「测试连接」`);
  }
  await render();
});

chrome.storage.onChanged.addListener(() => render());
setInterval(render, 30000);
render();

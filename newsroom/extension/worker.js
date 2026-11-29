// Wakes the publisher: when the browser starts, every 30 seconds (the shortest alarm a browser allows), and through
// the long poll in between. The browser may stop this worker whenever it is idle; all state is in storage.
import { browserName, flushOutbox, heartbeat, listen, rereport, resolve, tick } from './engine.js';
import { DEFAULT_BASE, Newsroom, OLD_BASES } from './lib/api.js';
import * as store from './lib/store.js';

if (chrome.sidePanel?.setPanelBehavior) chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
else chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: 'panel.html' }));  // a browser without side panels
chrome.alarms.create('beat', { periodInMinutes: 0.5 });

function wake(why) {
  listen();
  tick(why);
  heartbeat().catch(() => {});
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  const s = await store.settings();
  if (!s.client) s.client = browserName();
  if (OLD_BASES.includes(s.base.replace(/\/+$/, ''))) s.base = DEFAULT_BASE;  // Newsroom moved to HTTPS (0.3.0)
  await store.set({ settings: s });
  if (reason === 'install') chrome.tabs.create({ url: 'panel.html' });
  wake('installed');
});
chrome.runtime.onStartup.addListener(() => wake('browser start'));
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'beat') wake('beat'); });

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  handle(msg).then((r) => reply({ ok: true, ...r }), (e) => reply({ ok: false, error: e.message }));
  return true;
});

async function handle(m) {
  switch (m.cmd) {
    case 'settings': {
      const s = { ...(await store.settings()), ...m.settings };
      if (s.token && !/^nrt_[\w-]{20,}$/.test(s.token)) throw new Error('令牌格式不对（应以 nrt_ 开头）');
      if (!/^https?:\/\/[\w.-]+(:\d+)?$/.test(s.base)) throw new Error('服务器地址格式不对');
      await store.set({ settings: s });
      wake('settings');
      return {};
    }
    case 'check': {
      const s = await store.settings();
      const r = await new Newsroom(s.base, s.token).call('heartbeat', { method: 'POST',
        body: { client: s.client || browserName(), state: 'idle', detail: '连接测试' } });
      if (!r.ok) throw new Error(`${r.status} ${r.detail}`);
      await store.set({ accounts: r.body.accounts, tokenName: r.body.token });
      return { token: r.body.token, accounts: r.body.accounts };
    }
    case 'pause':
      await store.set({ paused: { reason: m.reason || '手动暂停', at: Date.now() } });
      await heartbeat().catch(() => {});
      return {};
    case 'resume':
      await store.set({ paused: null, fails: 0, holds: {} });
      wake('resume');
      return {};
    case 'tick':
      wake('panel');
      return {};
    case 'resolve':
      await resolve(m.id, m);
      wake('resolved');
      return {};
    case 'dismiss': {
      const { alerts } = await store.get('alerts');
      await store.set({ alerts: alerts.filter((a) => a.id !== m.id) });
      return {};
    }
    case 'rereport': {
      const s = await store.settings();
      await rereport(new Newsroom(s.base, s.token), m.id);
      return {};
    }
    case 'retry': {
      const s = await store.settings();
      await flushOutbox(new Newsroom(s.base, s.token), true);
      return {};
    }
    default:
      throw new Error('unknown command ' + m.cmd);
  }
}

wake('worker start');

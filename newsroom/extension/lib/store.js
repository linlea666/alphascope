// Everything the extension remembers lives in chrome.storage.local, so a service worker that the browser stopped
// picks up where it was: the settings, the post in progress, results not yet reported, and what needs a person.
export const DEFAULTS = {
  settings: {
    base: 'https://k.kolcue.com', token: '', client: '',
    mode: 'dry_run',          // dry_run: fill the composer, never press Post · auto: post
    gapMin: 5, jitterSec: [30, 90], hourlyCap: 4,
    quiet: null,              // {from: 'HH:MM', to: 'HH:MM'} local time, or null
    foreground: false,        // open X in a focused window instead of a background tab
  },
  paused: null,               // {reason, at} when stopped until a person resumes
  job: null,                  // the post in progress (see engine.js)
  outbox: [],                 // results to report: [{article_id, result, tries, last}]
  alerts: [],                 // what needs a person: [{id, kind, article_id, text, at, ...}]
  history: [],                // newest first, at most 60
  pace: {},                   // per X handle: {next: ms, times: [ms...]}
  holds: {},                  // per account handle: {until: ms, reason}
  skip: {},                   // per article id: {until: ms, reason}
  posted: {},                 // article id -> {url, at}: went out from here, never taken again whatever the server says
  traces: [],                 // the last 30 posts' logs, newest first (lib/trace.js)
  me: null,                   // the X handle logged in here, as last read
  fails: 0,                   // failures in a row; two pause everything
  accounts: [],               // the accounts this token posts for, from the last heartbeat
  state: { state: 'idle', detail: '' },
};

export async function get(...keys) {
  const got = await chrome.storage.local.get(keys);
  return Object.fromEntries(keys.map((k) => [k, got[k] ?? structuredClone(DEFAULTS[k])]));
}
export const set = (obj) => chrome.storage.local.set(obj);

export async function settings() {
  const { settings } = await get('settings');
  return { ...DEFAULTS.settings, ...settings };
}

export async function log(entry) {
  const { history } = await get('history');
  await set({ history: [{ at: Date.now(), ...entry }, ...history].slice(0, 60) });
}

export async function alert(a) {
  const { alerts } = await get('alerts');
  const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: Date.now(), ...a };
  await set({ alerts: [item, ...alerts].slice(0, 30) });
  return item;
}

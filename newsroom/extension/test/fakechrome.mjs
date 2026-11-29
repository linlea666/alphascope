// Just enough of the extension APIs to run engine.js under node.
export const mem = {};
export const calls = [];
const ev = () => ({ addListener() {} });
globalThis.chrome = {
  runtime: { getManifest: () => ({ version: 'test' }) },
  storage: { local: {
    get: async (keys) => Object.fromEntries(keys.filter((k) => k in mem).map((k) => [k, structuredClone(mem[k])])),
    set: async (o) => { Object.assign(mem, structuredClone(o)); },
  } },
  debugger: { onEvent: ev(), onDetach: ev(), detach: async () => {}, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { remove: async () => {}, create: async () => ({ id: 1 }) },
  windows: { create: async () => ({ tabs: [{ id: 1 }] }) },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  notifications: { create: async (o) => { calls.push(['notify', o.title]); } },
};
/** Answers fetch() by path: routes[path] = [status, body] or a function of the request body. */
export const routes = {};
globalThis.fetch = async (url, opts = {}) => {
  const path = new URL(url).pathname.replace('/api/feed/', '');
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push([opts.method || 'GET', path, body]);
  let r = routes[path] ?? [404, { detail: 'no route' }];
  if (typeof r === 'function') r = r(body);
  if (r === 'network') throw new TypeError('fetch failed');
  const text = typeof r[1] === 'string' ? r[1] : JSON.stringify(r[1]);  // a string body is a non-JSON answer
  return { status: r[0], ok: r[0] < 300, headers: new Headers({ 'content-type': 'text/html' }), text: async () => text };
};
export function reset(state = {}) {
  for (const k of Object.keys(mem)) delete mem[k];
  for (const k of Object.keys(routes)) delete routes[k];
  calls.length = 0;
  Object.assign(mem, { settings: { token: 'nrt_' + 'x'.repeat(30), base: 'http://nr.test' } }, structuredClone(state));
}

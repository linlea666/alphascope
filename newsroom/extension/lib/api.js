// The Newsroom publish API (newsroom/docs/15-publish-api.md). Never throws on an HTTP status; throws only when the
// server could not be reached, so a caller can tell "refused" from "unknown".
export const DEFAULT_BASE = 'https://k.kolcue.com';
// where Newsroom was before it had HTTPS: a saved address still pointing here moves to DEFAULT_BASE
export const OLD_BASES = ['http://194.163.135.37:3300'];

export class Newsroom {
  constructor(base, token) {
    this.base = (base || DEFAULT_BASE).replace(/\/+$/, '');
    this.token = token;
  }

  async call(path, { method = 'GET', body, timeout = 20000 } = {}) {
    const res = await fetch(`${this.base}/api/feed/${path}`, {
      method, credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { Authorization: `Bearer ${this.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
    });
    // a body cut off mid-way (the server restarting during a long poll) or a page that isn't Newsroom's (a proxy,
    // the browser itself) is not an answer: never ok, and the detail says what came back instead
    let raw = '', data = null;
    try {
      raw = await res.text();
      data = raw ? JSON.parse(raw) : {};
    } catch { data = null; }
    if (data === null || typeof data !== 'object') {
      return { status: res.status, ok: false, body: {}, detail: notNewsroom(res, raw) };
    }
    return { status: res.status, ok: res.ok, body: data, detail: detailOf(data) || (res.ok ? '' : notNewsroom(res, raw)) };
  }

  async image(path) {
    const res = await fetch(this.base + path, { headers: { Authorization: `Bearer ${this.token}` },
      credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`配图下载失败 ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
}

function notNewsroom(res, raw) {
  const type = res.headers?.get('content-type') || '无类型';
  const server = res.headers?.get('server');
  const text = (raw || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `不是 Newsroom 的回复（${type}${server ? '，' + server : ''}）${text ? '：' + text : '，内容为空或不完整'}`;
}

export function detailOf(data) {
  const d = data && data.detail;
  if (!d) return '';
  return typeof d === 'string' ? d : d.message || JSON.stringify(d);
}

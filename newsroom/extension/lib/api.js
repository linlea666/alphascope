// The Newsroom publish API (newsroom/docs/15-publish-api.md). Never throws on an HTTP status; throws only when the
// server could not be reached, so a caller can tell "refused" from "unknown".
export const DEFAULT_BASE = 'http://194.163.135.37:3300';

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
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, body: data, detail: detailOf(data) };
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

export function detailOf(data) {
  const d = data && data.detail;
  if (!d) return '';
  return typeof d === 'string' ? d : d.message || JSON.stringify(d);
}

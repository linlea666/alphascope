// Drives one X tab through the browser's debugger protocol. Clicks and typing arrive as real input, which X's editor
// accepts, and the page is told it is focused and active, so it works in a background tab too. While attached, the
// browser shows its "is debugging this browser" bar: that bar means a post is being prepared.
import { step as log } from './trace.js';
import { parseCreated } from './xparse.js';

const tabs = new Map();  // tabId -> Tab

chrome.debugger.onEvent.addListener((source, method, params) => tabs.get(source.tabId)?.event(method, params));
// why the browser let go of the tab, in words a person can act on
const DETACHED = {
  canceled_by_user: '浏览器顶部「正在调试此浏览器」提示条被点了「取消」，或 X 标签页被关掉了（发布中不要点取消、不要关那个标签页）',
  target_closed: 'X 标签页被关掉了',
};
chrome.debugger.onDetach.addListener((source, reason) => {
  const t = tabs.get(source.tabId);
  if (t) { t.detached = DETACHED[reason] || reason || 'detached'; tabs.delete(source.tabId); }
});

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NO_LEAVE_PROMPT = `(() => {
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, ...rest) {
    if (type === 'beforeunload') return undefined;
    return add.call(this, type, ...rest);
  };
  Object.defineProperty(window, 'onbeforeunload', { configurable: true, get: () => null, set: () => {} });
})();`;
const CREATE = /\/graphql\/[^/]+\/(CreateTweet|CreateNoteTweet)\b/;

export class Tab {
  constructor(tabId) {
    this.id = tabId;
    this.detached = null;
    this.created = [];        // CreateTweet answers in order: {reply: bool, id, handle, error}
    this.pending = new Map(); // requestId -> {reply}
    this.caught = new Set();  // Network requestIds whose answer Fetch already read
  }

  static async attach(tabId) {
    await chrome.debugger.attach({ tabId }, '1.3');
    const t = new Tab(tabId);
    tabs.set(tabId, t);
    await t.send('Page.enable');
    await t.send('Network.enable');
    // X's answer to a new post, read as it arrives (reading it after the page got it can fail: "No resource with
    // given identifier found"); Network events stay as the fallback
    await t.send('Fetch.enable', { patterns: [{ urlPattern: '*/graphql/*Create*Tweet*', requestStage: 'Response' }] }).catch(() => {});
    await t.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await t.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    // this tab is ours to leave: X never gets to hold it with "leave this site? changes may not be saved" (an unsent
    // reply asked it when the tab was closed, and the browser waited for a person), on every page it loads here
    await t.send('Page.addScriptToEvaluateOnNewDocument', { source: NO_LEAVE_PROMPT }).catch(() => {});
    // no emulated window size: clicks are placed in the emulated page but delivered to the real window, and a button
    // outside the real one (a side panel narrows it) was never pressed (2026-11-29, Edge)
    return t;
  }

  async detach() {
    tabs.delete(this.id);
    if (!this.detached) await chrome.debugger.detach({ tabId: this.id }).catch(() => {});
    this.detached = 'done';
  }

  send(method, params = {}) {
    if (this.detached) return Promise.reject(new Error(`标签页已断开（${this.detached}）`));
    return chrome.debugger.sendCommand({ tabId: this.id }, method, params);
  }

  /** Runs fn(...args) in the page and returns its JSON result. */
  async eval(fn, ...args) {
    const r = await this.send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`,
      awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }

  /** Runs fn(helper, ...args) in the page: a page function can't import, so a shared helper is passed in. */
  async evalWith(helper, fn, ...args) {
    const r = await this.send('Runtime.evaluate', { expression: `((h) => (${fn})(h, ...${JSON.stringify(args)}))(${helper})`,
      awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }

  /** Polls fn in the page until it returns something truthy (fn(helper, ...args) when a helper is given). */
  async waitFor(fn, args = [], { timeout = 30000, every = 500, what = '页面元素', helper = null } = {}) {
    const until = Date.now() + timeout;
    for (;;) {
      const v = await (helper ? this.evalWith(helper, fn, ...args) : this.eval(fn, ...args))
        .catch((e) => { if (this.detached) throw e; return null; });
      if (v) return v;
      if (Date.now() > until) throw new StepError(`等待超时：${what}`);
      await sleep(every);
    }
  }

  async navigate(url) {
    await this.send('Page.navigate', { url });
    await sleep(1500);
  }

  /** A real mouse click in the middle of the element, once the element is still and nothing covers that point. A
   *  click placed from a position the page was still scrolling to landed on the composer's backdrop and closed it
   *  (#190): the point is checked to be the element's own before anything is pressed. */
  async click(selector) {
    let box = null;
    for (let k = 0; k < 10; k++) {
      box = await this.eval((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const at = document.elementFromPoint(x, y);
        return { x, y, inside: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight,
          mine: !!at && (el === at || el.contains(at) || at.contains(el)), key: `${Math.round(x)},${Math.round(y)}` };
      }, selector);
      if (!box || !box.inside) break;
      // the same point twice in a row (nothing moving) and it is the element's own: press it
      if (box.mine && box.key === this.lastPoint) break;
      this.lastPoint = box.key;
      await sleep(200);
    }
    this.lastPoint = null;
    if (!box) throw new StepError(`找不到可点的元素：${selector}`);
    // a click outside the window is dropped without a word: say so instead of waiting for what never happens
    if (!box.inside) throw new StepError(`要点的按钮在窗口外面，点不到（${selector}）：把浏览器窗口拉宽一些，或关掉侧边栏`);
    if (!box.mine) throw new StepError(`要点的地方被别的东西挡住了（${selector}），没有点`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  /** Pastes text into the focused editor, as a person pasting from the clipboard: one step, newlines and emoji kept,
   *  and no autocomplete popup (a line ending in $BTC or @name) can swallow an Enter. */
  async paste(text) {
    return this.eval((t) => {
      const el = document.activeElement;
      if (!el || !el.isContentEditable) return false;
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return true;
    }, text);
  }

  /** Empties the focused editor. */
  async clear() {
    const a = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...a, commands: ['selectAll'] });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...a });
    const b = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...b });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...b });
  }

  /** Types into the focused editor line by line, pressing Enter between lines as a person would. */
  async type(text) {
    const lines = text.split('\n');
    for (const [i, line] of lines.entries()) {
      if (line) await this.send('Input.insertText', { text: line });
      if (i < lines.length - 1) {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
        await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: '\r' });
        await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      }
      await sleep(40);
    }
  }

  // ---- what X answered when we posted ----

  event(method, p) {
    if (method === 'Fetch.requestPaused') return this.paused(p);
    // "leave this site? your changes may not be saved" when we navigate away from a composer: we mean to leave, and
    // the browser's own dialog would pull the window to the front and wait for a person
    if (method === 'Page.javascriptDialogOpening' && p.type === 'beforeunload') {
      this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      return;
    }
    if (method === 'Network.requestWillBeSent' && CREATE.test(p.request.url) && p.request.method === 'POST'
        && !this.caught.has(p.requestId)) {
      let reply = false;
      try { reply = !!JSON.parse(p.request.postData || '{}').variables?.reply; } catch { /* body not shown */ }
      this.pending.set(p.requestId, { reply });
    } else if (method === 'Network.loadingFinished' && this.pending.has(p.requestId) && !this.caught.has(p.requestId)) {
      const req = this.pending.get(p.requestId);
      this.pending.delete(p.requestId);
      this.send('Network.getResponseBody', { requestId: p.requestId })
        .then((b) => this.created.push({ ...req, via: '返回后补读', ...parseCreated(b.base64Encoded ? atob(b.body) : b.body) }))
        .catch((e) => this.created.push({ ...req, error: '读不到 X 的返回：' + e.message, unknown: true }));
    } else if (method === 'Network.loadingFailed' && this.pending.has(p.requestId)) {
      const req = this.pending.get(p.requestId);
      this.pending.delete(p.requestId);
      log('X 的发帖请求失败', p.errorText);
      this.created.push({ ...req, error: '网络失败：' + p.errorText, unknown: true });
    }
  }

  /** A GraphQL answer held for us: a new post's is read, then every answer goes on to the page unchanged. */
  async paused(p) {
    try {
      // only the post itself: a cross-site preflight (OPTIONS, empty) is not X's answer (2026-11-29, the redesigned
      // page posts to another host and its preflight was read as "not JSON")
      if (CREATE.test(p.request.url) && p.request.method === 'POST' && p.responseStatusCode) {
        let reply = false;
        try { reply = !!JSON.parse(p.request.postData || '{}').variables?.reply; } catch { /* body not shown */ }
        // never hold X's page for long: an answer not read in 5 s is let through and read from Network instead
        const b = await Promise.race([this.send('Fetch.getResponseBody', { requestId: p.requestId }).catch(() => null),
          sleep(5000).then(() => null)]);
        log('截到 X 的发帖请求', `${p.request.method} ${p.responseStatusCode} ${new URL(p.request.url).host}`
          + (b ? `，返回 ${b.body.length} 字节` : '，5 秒内没读到返回，交给备用方法'));
        if (b) {
          if (p.networkId) { this.caught.add(p.networkId); this.pending.delete(p.networkId); }
          this.created.push({ reply, via: '返回到达前截获', ...parseCreated(b.base64Encoded ? atob(b.body) : b.body) });
        }
      }
    } finally {
      await this.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
    }
  }

  /** The n-th CreateTweet answer (0-based) once it arrives, or null after the timeout. */
  async created_(n, timeout) {
    const until = Date.now() + timeout;
    while (this.created.length <= n) {
      if (this.detached || Date.now() > until) return null;
      await sleep(300);
    }
    return this.created[n];
  }
}

/** A step that failed in a way we understand (an element missing, a wait that ran out). */
export class StepError extends Error {}

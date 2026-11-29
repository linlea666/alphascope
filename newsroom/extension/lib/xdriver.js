// What we do on x.com. X's pages carry data-testid attributes that its own tests use; they are the steadiest handles
// there are. When one goes missing (X changed its page), every step stops with a StepError before anything is posted.
import { StepError, sleep } from './cdp.js';
import { norm } from './xtext.js';

const D = '[role="dialog"]';
export const SEL = {
  box: (i) => `${D} [data-testid="tweetTextarea_${i}"]`,
  add: `${D} [data-testid="addButton"]`,
  post: `${D} [data-testid="tweetButton"]`,
  file: `${D} input[data-testid="fileInput"]`,
  replyIcon: 'article[data-testid="tweet"] [data-testid="reply"]',
};

/** Where the page stands: logged out, locked, or logged in as whom. */
export async function whereAmI(tab) {
  try {
    return await tab.waitFor(() => {
      const url = location.href;
      if (/\/(login|i\/flow\/login|logout)/.test(url) || document.querySelector('[data-testid="loginButton"]'))
        return { login: true, url };
      if (/\/account\/access|\/i\/flow\/(?!login)|captcha|arkose/i.test(url)) return { locked: true, url };
      // the profile link in the side bar; else the account switcher's "@handle"; else the narrow layout's avatar link
      const me = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      let handle = me && (me.getAttribute('href') || '').replace(/^\//, '').split(/[/?]/)[0];
      if (!handle) {
        const sw = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
        handle = ((sw && sw.textContent) || '').match(/@(\w{1,15})/)?.[1];
      }
      if (!handle) {
        const a = document.querySelector('a[data-testid="DashButton_ProfileIcon_Link"]');
        handle = a && /^\/\w{1,15}$/.test(a.getAttribute('href') || '') ? a.getAttribute('href').slice(1) : null;
      }
      return handle ? { handle, url } : null;
    }, [], { timeout: 40000, what: 'X 页面加载（读取登录账号）' });
  } catch (e) {
    if (tab.detached) throw e;
    const page = await tab.eval(() => JSON.stringify({ url: location.href.slice(0, 80), title: document.title.slice(0, 40),
      width: innerWidth, visible: document.visibilityState, nav: !!document.querySelector('nav[role="navigation"]'),
      ids: [...new Set([...document.querySelectorAll('[data-testid]')].map((n) => n.dataset.testid))].slice(0, 12) }))
      .catch(() => '');
    throw new StepError(`${e.message} ${page}`);
  }
}

/** The composer's text, read back as it is: text nodes plus the alt text of emoji drawn as images. */
const readBox = (sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  let out = '';
  const walk = (n) => {
    if (n.nodeType === 3) out += n.nodeValue;
    else if (n.nodeName === 'IMG') out += n.getAttribute('alt') || '';
    else if (n.nodeName === 'BR') out += '\n';
    else {
      const block = n.nodeType === 1 && n.getAttribute('data-block') === 'true';
      if (block && out && !out.endsWith('\n')) out += '\n';
      n.childNodes.forEach(walk);
    }
  };
  walk(el);
  return out;
};

// X keeps Post disabled while a picture uploads or the text is too long. (The character-count ring is a progressbar
// too, always there: only a progressbar inside the attachments means an upload.)
const buttonReady = (sel) => {
  const b = document.querySelector(sel);
  return !!b && b.getAttribute('aria-disabled') !== 'true' && !b.disabled
    && !document.querySelector('[role="dialog"] [data-testid="attachments"] [role="progressbar"]');
};

/** What the composer looks like, for the error message when Post never becomes ready. */
const composerState = (sel) => {
  const b = document.querySelector(sel);
  const d = document.querySelector('[role="dialog"]');
  return JSON.stringify({ button: b ? (b.getAttribute('aria-disabled') === 'true' || b.disabled ? 'disabled' : 'enabled') : 'missing',
    uploading: d ? d.querySelectorAll('[data-testid="attachments"] [role="progressbar"]').length : null,
    images: d ? d.querySelectorAll('[data-testid="attachments"] img').length : null, visible: document.visibilityState });
};

async function waitReady(tab, timeout, what) {
  try {
    await tab.waitFor(buttonReady, [SEL.post], { timeout, what });
  } catch (e) {
    const state = await tab.eval(composerState, SEL.post).catch(() => '');
    throw new StepError(`${e.message} ${state}`);
  }
}

/** Opens the composer; whereAmI() can read the login from the page behind it. */
export async function openComposer(tab) {
  await tab.navigate('https://x.com/compose/post');
}

/** Fills the open composer: every part of the thread and the card. Posts nothing. */
export async function compose(tab, parts, imageB64, name) {
  await tab.waitFor((s) => !!document.querySelector(s), [SEL.box(0)], { what: '发帖框' });
  await fill(tab, 0, parts[0]);
  if (imageB64) {
    const ok = await tab.eval((sel, box, b64, fname) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], fname, { type: 'image/png' }));
      const input = document.querySelector(sel);
      if (input) {
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      const ed = document.querySelector(box);  // no file input: paste the image instead
      if (!ed) return false;
      ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return true;
    }, SEL.file, SEL.box(0), imageB64, name);
    if (!ok) throw new StepError('找不到上传配图的入口');
    await tab.waitFor((s) => !!document.querySelector(s), [`${D} [data-testid="attachments"]`], { what: '配图上传' });
  }
  for (let i = 1; i < parts.length; i++) {
    await tab.click(SEL.add);
    await tab.waitFor((s) => !!document.querySelector(s), [SEL.box(i)], { what: `串推第 ${i} 条的输入框` });
    await fill(tab, i, parts[i]);
  }
  await waitReady(tab, 60000, '「发布」按钮可用（配图上传完、字数没超）');
}

async function fill(tab, i, text) {
  await tab.click(SEL.box(i));
  await sleep(300);
  if (await tab.paste(text)) {
    await sleep(600);
    if (norm(await tab.eval(readBox, SEL.box(i))) === norm(text)) return;
    await tab.clear();
    await sleep(300);
  }
  await tab.type(text);
  await sleep(500);
}

/** What the composer holds now, one string per part. */
export async function readBack(tab, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await tab.eval(readBox, SEL.box(i)));
  return out;
}

/** Presses Post. Nothing on the page tells reliably what happened; the CreateTweet answers do (see cdp.js). */
export async function pressPost(tab) {
  await tab.click(SEL.post);
}

/** Opens the reply composer under a post we just made and types the reply. Posts nothing. */
export async function composeReply(tab, url, text) {
  await tab.navigate(url);
  await tab.waitFor((s) => !!document.querySelector(s), [SEL.replyIcon], { what: '主帖页面' });
  await tab.click(SEL.replyIcon);
  await tab.waitFor((s) => !!document.querySelector(s), [SEL.box(0)], { what: '评论输入框' });
  await fill(tab, 0, text);
  await waitReady(tab, 20000, '评论的「回复」按钮可用');
}

/** Looks on the account's own page for a post that starts like `text`; its link, or null. */
export async function findOwnPost(tab, handle, text) {
  await tab.navigate(`https://x.com/${handle}`);
  await tab.waitFor(() => document.querySelectorAll('article[data-testid="tweet"]').length > 0, [],
    { timeout: 40000, what: '账号主页的帖子' }).catch(() => null);
  await sleep(1500);
  return tab.eval((h, head) => {
    const n = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    for (const a of document.querySelectorAll('article[data-testid="tweet"]')) {
      const t = a.querySelector('[data-testid="tweetText"]');
      const link = a.querySelector('a[href*="/status/"] time')?.closest('a');
      if (!t || !link) continue;
      let s = '';
      const walk = (x) => { if (x.nodeType === 3) s += x.nodeValue; else if (x.nodeName === 'IMG') s += x.alt || ''; else x.childNodes.forEach(walk); };
      walk(t);
      const href = link.getAttribute('href');
      if (n(s).startsWith(head) && href.toLowerCase().startsWith(`/${h.toLowerCase()}/status/`))
        return 'https://x.com' + href.split('?')[0].replace(/\/(analytics|photo\/\d+)$/, '');
    }
    return null;
  }, handle, norm(text).slice(0, 50));
}

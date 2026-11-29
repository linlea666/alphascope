// What we do on x.com. X's pages carry data-testid attributes that its own tests use; they are the steadiest handles
// there are, and they come first. Some accounts get a redesigned page without most of them (2026-11, @ShuJingHQ in
// Edge), so every element also has a fallback by what any version of the page has: an editable box, a button by its
// words, the link to the account in the side bar. The element found is tagged (data-asp) and every step then uses the
// tag. When nothing is found, every step stops with a StepError, with an outline of the page, before anything is posted.
import { StepError, sleep } from './cdp.js';
import { norm } from './xtext.js';

export const SEL = {
  box: (i) => `[data-asp="box${i}"]`,
  add: '[data-asp="add"]',
  post: '[data-asp="post"]',
  file: '[data-asp="file"]',
};

/** Page side: finds the element for `kind` (the i-th box), tags it data-asp="<kind><i>" and says whether it did. */
export const tagEl = (kind, i = '') => {
  // the open dialog (the composer); without one, the page's main column (a post page's own reply box)
  const scope = document.querySelector('[role="dialog"]') || document.querySelector('main') || document;
  const byId = (id) => scope.querySelector(`[data-testid="${id}"]`);
  // a button by the words it shows; only a button without words by its label (a post's reply icon is labelled
  // "回复" but shows a count, so it is never taken for the reply box's "回复" button)
  const byWords = (re) => [...scope.querySelectorAll('button, [role="button"]')].filter((b) => re.test((b.innerText || '').trim()));
  const byLabel = (re) => [...scope.querySelectorAll('button, [role="button"]')]
    .filter((b) => !(b.innerText || '').trim() && re.test(b.getAttribute('aria-label') || ''));
  let el = null;
  // an editor of any kind (a rich-text box, a plain-text one, a textarea), the innermost and visible ones in order
  const boxes = () => [...scope.querySelectorAll('textarea, [contenteditable], [role="textbox"]')]
    .filter((e) => e.getAttribute('contenteditable') !== 'false' && e.getClientRects().length > 0
      && (e.tagName === 'TEXTAREA' || e.isContentEditable || e.getAttribute('role') === 'textbox'))
    .filter((e, _, all) => !all.some((o) => o !== e && e.contains(o)));
  if (kind === 'box') el = byId(`tweetTextarea_${i}`) || boxes()[i];
  else if (kind === 'post') el = byId('tweetButton') || byId('tweetButtonInline')
    || byWords(/^(发帖|全部发帖|发布|回复|Post|Post all|Reply)$/i).pop();
  else if (kind === 'add') el = byId('addButton') || byWords(/^(添加帖子|Add post)$/i)[0] || byLabel(/^(添加帖子|添加|Add post|Add)$/i)[0];
  else if (kind === 'file') el = scope.querySelector('input[data-testid="fileInput"]') || scope.querySelector('input[type="file"]');
  else if (kind === 'attach') el = byId('attachments') || scope.querySelector('img[src^="blob:"], video[src^="blob:"]');
  const tag = `${kind}${i}`;
  document.querySelectorAll(`[data-asp="${tag}"]`).forEach((n) => n !== el && n.removeAttribute('data-asp'));
  if (!el) return false;
  el.setAttribute('data-asp', tag);
  return true;
};

const has = (tag, kind, i = '') => tag(kind, i);

/** Page side: an outline of what the page has, for an error message when an element can't be found. */
const outline = () => {
  const d = document.querySelector('[role="dialog"]');
  const list = (root, sel, n) => (root ? [...root.querySelectorAll(sel)].slice(0, n).map((e) => [e.tagName.toLowerCase(),
    e.getAttribute('data-testid'), e.getAttribute('role'), e.getAttribute('aria-label'),
    e.isContentEditable && e.getAttribute('contenteditable') ? 'edit' : null, e.getAttribute('href'),
    (e.innerText || '').trim().slice(0, 10)].filter(Boolean).join(':')) : null);
  return JSON.stringify({ url: location.href.slice(0, 60), w: innerWidth, visible: document.visibilityState, dialog: !!d,
    edit: list(d || document, 'textarea, [contenteditable], [role="textbox"]', 4),
    buttons: [...new Set(list(d, 'button, [role="button"]', 40) || [])].slice(0, 16),
    side: list(document, 'header a[href], [role="banner"] a[href], nav a[href]', 12) });
};

/** A step that timed out, with what the page looked like. */
async function withOutline(tab, step) {
  try {
    return await step();
  } catch (e) {
    if (tab.detached || !(e instanceof StepError)) throw e;
    throw new StepError(`${e.message} ${await tab.eval(outline).catch(() => '')}`);
  }
}

/** Where the page stands: logged out, locked, or logged in as whom. `expected`: the handles this post may go from. */
export async function whereAmI(tab, expected = []) {
  return withOutline(tab, () => tab.waitFor((want) => {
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
    if (!handle) {
      // a page without those: the side bar's link to the account itself. Posts, dialogs and the "who to follow" column
      // link to other people and never count
      const links = [...document.querySelectorAll('a[href]')].filter((a) => /^\/\w{1,15}$/.test(a.getAttribute('href'))
        && !a.closest('article, [role="dialog"], aside, [role="complementary"], [data-testid="sidebarColumn"], [data-testid="primaryColumn"]'));
      const own = links.find((a) => want.includes(a.getAttribute('href').slice(1).toLowerCase()));
      const reserved = /^\/(home|explore|notifications|messages|i|settings|compose|search|jobs|premium|premium_sign_up|communities|lists|bookmarks|grok|tos|privacy|login|logout|signup|verified-choose)$/i;
      const side = links.filter((a) => !reserved.test(a.getAttribute('href')) && a.closest('header, [role="banner"], nav'));
      const pick = own || (new Set(side.map((a) => a.getAttribute('href').toLowerCase())).size === 1 ? side[0] : null);
      handle = pick && pick.getAttribute('href').slice(1);
    }
    return handle ? { handle, url } : null;
  }, [expected.map((h) => h.toLowerCase())], { timeout: 40000, what: 'X 页面加载（读取登录账号）' }));
}

/** Post is pressable: enabled, and no picture still uploading (X's character ring is a progressbar too, outside it). */
const buttonReady = (tag) => {
  if (!tag('post')) return false;
  const b = document.querySelector('[data-asp="post"]');
  return !!b && b.getAttribute('aria-disabled') !== 'true' && !b.disabled
    && !document.querySelector('[role="dialog"] [data-testid="attachments"] [role="progressbar"]');
};

/** What the composer looks like, for the error message when Post never becomes ready. */
const composerState = (tag) => {
  const b = tag('post') && document.querySelector('[data-asp="post"]');
  const d = document.querySelector('[role="dialog"]');
  return JSON.stringify({ button: b ? (b.getAttribute('aria-disabled') === 'true' || b.disabled ? 'disabled' : 'enabled') : 'missing',
    uploading: d ? d.querySelectorAll('[data-testid="attachments"] [role="progressbar"]').length : null,
    images: d ? d.querySelectorAll('[data-testid="attachments"] img, img[src^="blob:"]').length : null,
    visible: document.visibilityState });
};

async function waitReady(tab, timeout, what) {
  try {
    await tab.waitFor(buttonReady, [], { timeout, what, helper: tagEl });
  } catch (e) {
    const state = await tab.evalWith(tagEl, composerState).catch(() => '');
    throw new StepError(`${e.message} ${state}`);
  }
}

/** Waits until the element for `kind` is there and tagged. */
const find = (tab, kind, i, what, timeout = 30000) => withOutline(tab,
  () => tab.waitFor(has, [kind, i], { what, timeout, helper: tagEl }));

/** Opens the composer; whereAmI() can read the login from the page behind it. */
export async function openComposer(tab) {
  await tab.navigate('https://x.com/compose/post');
}

/** Fills the open composer: every part of the thread and the card. Posts nothing. */
export async function compose(tab, parts, imageB64, name) {
  await find(tab, 'box', 0, '发帖框');
  await fill(tab, 0, parts[0]);
  if (imageB64) {
    await tab.evalWith(tagEl, has, 'file', '');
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
    await find(tab, 'attach', '', '配图上传');
  }
  for (let i = 1; i < parts.length; i++) {
    await find(tab, 'add', '', '「添加帖子」按钮');
    await tab.click(SEL.add);
    await find(tab, 'box', i, `串推第 ${i} 条的输入框`);
    await fill(tab, i, parts[i]);
  }
  await waitReady(tab, 60000, '「发布」按钮可用（配图上传完、字数没超）');
}

/** The composer's text, read back as it is: text nodes plus the alt text of emoji drawn as images. */
const readBox = (sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value;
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

async function fill(tab, i, text) {
  await find(tab, 'box', i, i ? `串推第 ${i} 条的输入框` : '发帖框');
  await tab.click(SEL.box(i));
  await sleep(300);
  // a plain textarea takes the whole text, newlines and all, as typed input in one step
  if (await tab.eval((sel) => document.querySelector(sel)?.tagName === 'TEXTAREA', SEL.box(i))) {
    await tab.send('Input.insertText', { text });
    await sleep(500);
    return;
  }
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
  for (let i = 0; i < n; i++) {
    await tab.evalWith(tagEl, has, 'box', i);
    out.push(await tab.eval(readBox, SEL.box(i)));
  }
  return out;
}

/** Presses Post. Nothing on the page tells reliably what happened; the CreateTweet answers do (see cdp.js). */
export async function pressPost(tab) {
  await find(tab, 'post', '', '「发布」按钮');
  await tab.click(SEL.post);
}

/** Opens X's own reply composer for a post we just made, with the reply already in it (X's Web Intent:
 *  x.com/intent/post?in_reply_to=…&text=…, the same on every version of the page), and checks the text. Posts nothing.
 *  (The post page's reply icon opened its dialog late, and its inline box kept Reply disabled.) */
export async function composeReply(tab, url, text) {
  const id = (url.match(/\/status\/(\d+)/) || [])[1];
  if (!id) throw new StepError(`主帖链接里读不到帖子编号：${url}`);
  await tab.navigate(`https://x.com/intent/post?in_reply_to=${id}&text=${encodeURIComponent(text)}`);
  await find(tab, 'box', 0, '评论输入框（X 的回复窗口）');
  await sleep(800);
  if (norm(await tab.eval(readBox, SEL.box(0))) !== norm(text)) {  // the intent did not fill it: type it ourselves
    await tab.click(SEL.box(0));
    await tab.clear();
    await fill(tab, 0, text);
  }
  await waitReady(tab, 20000, '评论的「回复」按钮可用');
}

/** Looks on the account's own page for a post that starts like `text`; its link, or null. */
export async function findOwnPost(tab, handle, text) {
  await tab.navigate(`https://x.com/${handle}`);
  await tab.waitFor((h) => document.querySelectorAll(`article, a[href*="/${h}/status/" i]`).length > 0, [handle],
    { timeout: 40000, what: '账号主页的帖子' }).catch(() => null);
  await sleep(1500);
  return tab.eval((h, head) => {
    const n = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    // a redesigned page may not use <article>: the block around each link to one of this account's posts
    const cards = document.querySelectorAll('article').length ? [...document.querySelectorAll('article')]
      : [...document.querySelectorAll(`a[href^="/${h}/status/" i]`)].map((l) => {
        let b = l;
        for (let k = 0; k < 8 && b.parentElement && !n(b.innerText).includes(head); k++) b = b.parentElement;
        return b;
      });
    for (const a of cards) {
      // the post's text; a redesigned page without the testid: the whole card, so the text is somewhere inside it
      const t = a.querySelector('[data-testid="tweetText"]');
      const link = a.querySelector('a[href*="/status/"] time')?.closest('a')
        || [...a.querySelectorAll('a[href*="/status/"]')].find((l) => /^\/\w+\/status\/\d+$/.test(l.getAttribute('href')));
      if (!link) continue;
      let s = '';
      const walk = (x) => { if (x.nodeType === 3) s += x.nodeValue; else if (x.nodeName === 'IMG') s += x.alt || ''; else x.childNodes.forEach(walk); };
      walk(t || a);
      const href = link.getAttribute('href');
      if ((t ? n(s).startsWith(head) : n(s).includes(head)) && href.toLowerCase().startsWith(`/${h.toLowerCase()}/status/`))
        return 'https://x.com' + href.split('?')[0].replace(/\/(analytics|photo\/\d+)$/, '');
    }
    return null;
  }, handle, norm(text).slice(0, 50));
}

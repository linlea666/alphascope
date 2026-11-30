// What we do on x.com. X serves two versions of its page, per account (2026-11: @PerpSleuth the classic one,
// @ShuJingHQ a redesign), and each has its own rules here, so a fix for one can't break the other:
//   classic     the data-testid attributes X's own tests use, the steadiest handles there are;
//   redesigned  what the page shows, having almost none of them: an editor, a button by its words, the side bar's link.
// whereAmI() tells which page it is (tab.ui); a page it can't place gets both, the classic rules first. The element
// found is tagged (data-asp) and every later step uses the tag; each find is logged with the rule that matched. When
// nothing matches, the step stops with a StepError and an outline of the page, before anything is posted.
import { StepError, sleep } from './cdp.js';
import { step as log } from './trace.js';
import { norm } from './xtext.js';

export const SEL = {
  box: (i) => `[data-asp="box${i}"]`,
  add: '[data-asp="add"]',
  post: '[data-asp="post"]',
  file: '[data-asp="file"]',
};

/** Page side: finds the element for `kind` (the i-th box) by the rules of page version `ui`, tags it
 *  data-asp="<kind><i>" and returns the rule that matched, or false. */
export const tagEl = (kind, i = '', ui = '') => {
  // the open dialog (the composer); without one, the page's main column
  const scope = document.querySelector('[role="dialog"]') || document.querySelector('main') || document;
  const classic = ui !== 'redesigned', redesigned = ui !== 'classic';
  const byId = (id) => scope.querySelector(`[data-testid="${id}"]`);
  // a button by the words it shows; one without words only by its label (a post's reply icon is labelled "回复")
  const buttons = () => [...scope.querySelectorAll('button, [role="button"]')];
  const byWords = (re) => buttons().filter((b) => re.test((b.innerText || '').trim()));
  const byLabel = (re) => buttons().filter((b) => !(b.innerText || '').trim() && re.test(b.getAttribute('aria-label') || ''));
  // an editor of any kind (a rich-text box, a plain-text one, a textarea), the innermost and visible ones in order
  const boxes = () => [...scope.querySelectorAll('textarea, [contenteditable], [role="textbox"]')]
    .filter((e) => e.getAttribute('contenteditable') !== 'false' && e.getClientRects().length > 0
      && (e.tagName === 'TEXTAREA' || e.isContentEditable || e.getAttribute('role') === 'textbox'))
    .filter((e, _, all) => !all.some((o) => o !== e && e.contains(o)));
  let el = null, via = '';
  const take = (e, how) => { if (!el && e) { el = e; via = how; } };
  const words = (e) => e && `「${(e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 12)}」`;
  if (kind === 'box') {
    if (classic) take(byId(`tweetTextarea_${i}`), `testid tweetTextarea_${i}`);
    if (redesigned) { const b = boxes()[i]; take(b, b && `编辑框 #${i}（${b.tagName.toLowerCase()}）`); }
  } else if (kind === 'post') {
    if (classic) { take(byId('tweetButton'), 'testid tweetButton'); take(byId('tweetButtonInline'), 'testid tweetButtonInline'); }
    if (redesigned) { const b = byWords(/^(发帖|全部发帖|发布|回复|Post|Post all|Reply)$/i).pop(); take(b, b && '按钮文字' + words(b)); }
  } else if (kind === 'add') {
    if (classic) take(byId('addButton'), 'testid addButton');
    if (redesigned) {
      const b = byWords(/^(添加帖子|Add post)$/i)[0] || byLabel(/^(添加帖子|添加|Add post|Add)$/i)[0];
      take(b, b && '按钮' + words(b));
    }
  } else if (kind === 'file') {
    if (classic) take(scope.querySelector('input[data-testid="fileInput"]'), 'testid fileInput');
    if (redesigned) take(scope.querySelector('input[type="file"]'), 'input[type=file]');
  } else if (kind === 'attach') {
    if (classic) take(byId('attachments'), 'testid attachments');
    if (redesigned) take(scope.querySelector('img[src^="blob:"], video[src^="blob:"]'), '上传中的图片（blob）');
  }
  const tag = `${kind}${i}`;
  document.querySelectorAll(`[data-asp="${tag}"]`).forEach((n) => n !== el && n.removeAttribute('data-asp'));
  if (!el) return false;
  el.setAttribute('data-asp', tag);
  return via || kind;
};

const has = (tag, kind, i, ui) => tag(kind, i, ui);

/** Page side: an outline of what the page has, for an error message when an element can't be found. */
const outline = () => {
  const d = document.querySelector('[role="dialog"]');
  const list = (root, sel, n) => (root ? [...root.querySelectorAll(sel)].slice(0, n).map((e) => [e.tagName.toLowerCase(),
    e.getAttribute('data-testid'), e.getAttribute('role'), e.getAttribute('aria-label'),
    e.isContentEditable && e.getAttribute('contenteditable') ? 'edit' : null, e.getAttribute('href'),
    (e.innerText || '').trim().slice(0, 10)].filter(Boolean).join(':')) : null);
  return JSON.stringify({ url: location.href.slice(0, 60), w: innerWidth, visible: document.visibilityState, dialog: !!d,
    edit: list(d || document, 'textarea, [contenteditable], [role="textbox"]', 4),
    buttons: [...new Set(list(d || document.querySelector('main'), 'button, [role="button"]', 40) || [])].slice(0, 16),
    side: list(document, 'header a[href], [role="banner"] a[href], nav a[href]', 12),
    avatars: [...document.querySelectorAll('[data-testid^="UserAvatar-Container-"]')].slice(0, 4).map((e) => e.dataset.testid) });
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
  const where = await withOutline(tab, () => tab.waitFor((want) => {
    const url = location.href;
    if (/\/(login|i\/flow\/login|logout)/.test(url) || document.querySelector('[data-testid="loginButton"]'))
      return { login: true, url };
    if (/\/account\/access|\/i\/flow\/(?!login)|captcha|arkose/i.test(url)) return { locked: true, url };
    // the profile link in the side bar; else the account switcher's "@handle"; else the narrow layout's avatar link
    // which version of the page: the classic one carries X's test ids in its frame
    const ui = document.querySelector('[data-testid="AppTabBar_Profile_Link"], [data-testid="primaryColumn"], '
      + '[data-testid="SideNav_AccountSwitcher_Button"]') ? 'classic' : 'redesigned';
    const me = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    let handle = me && (me.getAttribute('href') || '').replace(/^\//, '').split(/[/?]/)[0];
    let via = handle && 'testid AppTabBar_Profile_Link';
    if (!handle) {
      const sw = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
      handle = ((sw && sw.textContent) || '').match(/@(\w{1,15})/)?.[1];
      via = handle && 'testid SideNav_AccountSwitcher_Button';
    }
    if (!handle) {
      const a = document.querySelector('a[data-testid="DashButton_ProfileIcon_Link"]');
      handle = a && /^\/\w{1,15}$/.test(a.getAttribute('href') || '') ? a.getAttribute('href').slice(1) : null;
      via = handle && 'testid DashButton_ProfileIcon_Link';
    }
    if (!handle) {
      // the composer's own avatar: X names it after the account (UserAvatar-Container-<handle>), and it is there when
      // the side bar has tucked the profile link away under "More" (2026-11-30, Chrome)
      let box = document.querySelector('[data-testid="tweetTextarea_0"]');
      for (let k = 0; k < 14 && box && !box.querySelector('[data-testid^="UserAvatar-Container-"]'); k++) box = box.parentElement;
      const av = box && box.querySelector('[data-testid^="UserAvatar-Container-"]');
      const h = av && av.getAttribute('data-testid').slice('UserAvatar-Container-'.length);
      if (h && /^\w{1,15}$/.test(h)) { handle = h; via = 'testid UserAvatar-Container（发帖框旁的头像）'; }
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
      via = handle && (own ? '侧栏里指向本账号的链接' : '侧栏里唯一的账号链接');
    }
    return handle ? { handle, url, via, ui } : null;
  }, [expected.map((h) => h.toLowerCase())], { timeout: 40000, what: 'X 页面加载（读取登录账号）' }));
  if (where.handle) {
    tab.ui = where.ui;
    log('读到登录账号', `@${where.handle}（${where.via}）· 页面版本 ${where.ui === 'classic' ? '旧版' : '新版'}`);
  } else log('X 页面状态', where.login ? '没有登录' : '要求验证');
  return where;
}

/** Post is pressable: enabled, and no picture still uploading (X's character ring is a progressbar too, outside it). */
const buttonReady = (tag, ui) => {
  if (!tag('post', '', ui)) return false;
  const b = document.querySelector('[data-asp="post"]');
  return !!b && b.getAttribute('aria-disabled') !== 'true' && !b.disabled
    && !document.querySelector('[role="dialog"] [data-testid="attachments"] [role="progressbar"]');
};

/** What the composer looks like, for the error message when Post never becomes ready. */
const composerState = (tag, ui) => {
  const b = tag('post', '', ui) && document.querySelector('[data-asp="post"]');
  const d = document.querySelector('[role="dialog"]');
  return JSON.stringify({ button: b ? (b.getAttribute('aria-disabled') === 'true' || b.disabled ? 'disabled' : 'enabled') : 'missing',
    uploading: d ? d.querySelectorAll('[data-testid="attachments"] [role="progressbar"]').length : null,
    images: d ? d.querySelectorAll('[data-testid="attachments"] img, img[src^="blob:"]').length : null,
    boxes: [...document.querySelectorAll('[data-asp^="box"]')].map((x) => (x.value ?? x.innerText ?? '').length),
    visible: document.visibilityState });
};

async function waitReady(tab, timeout, what) {
  try {
    await tab.waitFor(buttonReady, [tab.ui || ''], { timeout, what, helper: tagEl });
    log(`${what}：可以按了`);
  } catch (e) {
    const state = await tab.evalWith(tagEl, composerState, tab.ui || '').catch(() => '');
    throw new StepError(`${e.message} ${state}`);
  }
}

/** Waits until the element for `kind` is there and tagged. */
async function find(tab, kind, i, what, timeout = 30000) {
  const via = await withOutline(tab, () => tab.waitFor(has, [kind, i, tab.ui || ''], { what, timeout, helper: tagEl }));
  log(`找到${what}`, via);
  return via;
}

/** Opens the composer; whereAmI() can read the login from the page behind it. */
export async function openComposer(tab) {
  await tab.navigate('https://x.com/compose/post');
}

/** Fills the open composer: every part of the thread and the card. Posts nothing. */
export async function compose(tab, parts, imageB64, name) {
  await find(tab, 'box', 0, '发帖框');
  await fill(tab, 0, parts[0]);
  if (imageB64) {
    log('上传配图的入口', await tab.evalWith(tagEl, has, 'file', '', tab.ui || '') || '没有，改为粘贴到发帖框');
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
    log('配图已放入', `${name}，${Math.round(imageB64.length * 0.75 / 1024)} KB`);
    await find(tab, 'attach', '', '配图上传');
  }
  for (let i = 1; i < parts.length; i++) {
    await find(tab, 'add', '', '「添加帖子」按钮');
    await tab.click(SEL.add);
    await sleep(700);  // X adds the box and scrolls to it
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
  const inDialog = await tab.eval(() => !!document.querySelector('[role="dialog"]'));
  // X puts the cursor in a box it has just added: no click is needed there, and none can go astray
  const focused = await tab.eval((sel) => { const b = document.querySelector(sel); return !!b && b.contains(document.activeElement); },
    SEL.box(i));
  if (!focused) await tab.click(SEL.box(i));
  await sleep(300);
  if (inDialog && !(await tab.eval(() => !!document.querySelector('[role="dialog"]'))))
    throw new StepError(`点第 ${i + 1} 条输入框时发帖窗口被关掉了`);
  // X may bring back a draft that never went out: the first box is emptied before anything is put in (text added to
  // a leftover went past the limit and kept Post disabled, #200). Only the first: emptying a thread part removes it
  const before = await tab.eval(readBox, SEL.box(i)) || '';
  if (i === 0 && norm(before)) {
    log('发帖框里已经有文字（X 恢复的草稿），先清空', before.slice(0, 80));
    await tab.eval((sel) => { const b = document.querySelector(sel); if (b?.select) b.select(); }, SEL.box(i));
    if (!(await tab.eval((sel) => document.querySelector(sel)?.tagName === 'TEXTAREA', SEL.box(i)))) await tab.clear();
  }
  // a plain textarea takes the whole text, newlines and all, as typed input in one step (replacing what is selected)
  if (await tab.eval((sel) => document.querySelector(sel)?.tagName === 'TEXTAREA', SEL.box(i))) {
    await tab.send('Input.insertText', { text });
    await sleep(500);
    return log(`第 ${i + 1} 条文字已输入`, '文本框，一次输入');
  }
  if (await tab.paste(text)) {
    // X may take a moment to show what was pasted: look a few times before deciding it didn't take
    let got = '';
    for (let k = 0; k < 6; k++) {
      await sleep(400);
      got = await tab.eval(readBox, SEL.box(i)) || '';
      if (norm(got) === norm(text)) return log(`第 ${i + 1} 条文字已输入`, '粘贴');
    }
    // something half in the box is not cleared and typed over: select-all + Backspace once deleted a thread part and
    // closed the composer (#190); stop before posting instead
    if (norm(got)) throw new StepError(`第 ${i + 1} 条粘贴后框里的文字不对：${got.slice(0, 80)}`);
  }
  await tab.type(text);
  await sleep(500);
  log(`第 ${i + 1} 条文字已输入`, '粘贴没生效（框是空的），逐行输入');
  if (inDialog && !(await tab.eval(() => !!document.querySelector('[role="dialog"]'))))
    throw new StepError(`输入第 ${i + 1} 条时发帖窗口被关掉了`);
}

/** What the composer holds now, one string per part. */
export async function readBack(tab, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    await tab.evalWith(tagEl, has, 'box', i, tab.ui || '');
    out.push(await tab.eval(readBox, SEL.box(i)));
  }
  return out;
}

/** Presses Post. Nothing on the page tells reliably what happened; the CreateTweet answers do (see cdp.js). */
export async function pressPost(tab) {
  await find(tab, 'post', '', '「发布」按钮');
  await tab.click(SEL.post);
  log('已按下「发布」');
}

/** Opens X's own reply composer for a post we just made, with the reply already in it (X's Web Intent:
 *  x.com/intent/post?in_reply_to=…&text=…, the same on every version of the page), and checks the text. Posts nothing.
 *  (The post page's reply icon opened its dialog late, and its inline box kept Reply disabled.) */
export async function composeReply(tab, url, text) {
  const id = (url.match(/\/status\/(\d+)/) || [])[1];
  if (!id) throw new StepError(`主帖链接里读不到帖子编号：${url}`);
  await tab.navigate(`https://x.com/intent/post?in_reply_to=${id}&text=${encodeURIComponent(text)}`);
  log('打开回复窗口', `intent in_reply_to=${id}`);
  await find(tab, 'box', 0, '评论输入框（X 的回复窗口）');
  await sleep(800);
  const pre = await tab.eval(readBox, SEL.box(0));
  if (norm(pre) !== norm(text)) {  // the intent did not fill it: type it ourselves
    log('回复窗口没有预填好评论，自己输入', `框里原有：${(pre || '').slice(0, 80)}`);
    await tab.click(SEL.box(0));
    await tab.clear();
    await fill(tab, 0, text);
  } else log('回复窗口已预填好评论');
  await waitReady(tab, 20000, '评论的「回复」按钮可用');
}

/** Looks on the account's own page for a post that starts like `text`; its link, or null. */
export async function findOwnPost(tab, handle, text) {
  await tab.navigate(`https://x.com/${handle}`);
  await tab.waitFor((h) => document.querySelectorAll(`article, a[href*="/${h}/status/" i]`).length > 0, [handle],
    { timeout: 40000, what: '账号主页的帖子' }).catch(() => null);
  await sleep(1500);
  const found = await tab.eval((h, head) => {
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
  log('在账号主页核对', found || '没找到这条');
  return found;
}

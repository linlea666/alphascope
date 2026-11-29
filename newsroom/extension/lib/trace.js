// One post's log: every step with its time and what was decided, so a failure can be read instead of guessed at.
// The last 30 are kept in storage (the panel shows them and copies one as text), and each is sent to Newsroom when
// its post is done (docs/15 §3.8). A worker the browser stopped picks its post's log up again (job.traceAt).
import * as store from './store.js';

const KEEP = 30;
const MAX_DETAIL = 1500;
let current = null;
let saving = Promise.resolve();

/** Starts the log of a post (or picks up the one a stopped worker left). */
export async function begin(articleId, meta = {}, at = null) {
  const { traces } = await store.get('traces');
  current = (at && traces.find((x) => x.article_id === articleId && x.at === at))
    || { article_id: articleId, at: Date.now(), meta, steps: [] };
  await save();
  return current.at;
}

/** One step: what happened, and the detail that explains it (a rule that matched, a text that differed, an error). */
export function step(what, detail = '') {
  if (!current) return;
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  current.steps.push({ t: Date.now() - current.at, s: what, ...(d ? { d: d.slice(0, MAX_DETAIL) } : {}) });
  save();
}

/** Ends the log with how the post ended; returns it (for sending), or null when no post was being logged. */
export async function end(outcome, extra = {}) {
  if (!current) return null;
  Object.assign(current, { outcome, ended: Date.now(), ...extra });
  await save();
  const done = current;
  current = null;
  return done;
}

export const active = () => current;

function save() {
  const snap = current && structuredClone(current);
  saving = saving.then(async () => {
    if (!snap) return;
    const { traces } = await store.get('traces');
    const rest = traces.filter((x) => !(x.article_id === snap.article_id && x.at === snap.at));
    await store.set({ traces: [snap, ...rest].slice(0, KEEP) });
  }).catch(() => {});
  return saving;
}

/** A log as plain text, for pasting into a message. */
export function asText(tr) {
  const head = `#${tr.article_id} · ${tr.outcome || '进行中'} · ${new Date(tr.at).toLocaleString('zh-CN')}`
    + (tr.meta ? ` · ${JSON.stringify(tr.meta)}` : '');
  return [head, ...tr.steps.map((x) => `+${(x.t / 1000).toFixed(1)}s ${x.s}${x.d ? '：' + x.d : ''}`)].join('\n');
}

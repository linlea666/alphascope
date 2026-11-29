// X's weighted length (twitter-text v3): Latin script and common punctuation count 1, CJK and emoji count 2,
// any link counts 23. A post may weigh 280; an account with long posts may post up to 25,000.
const LIGHT = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];
const LINK = /https?:\/\/\S+/g;
const EMOJI = /\p{Extended_Pictographic}/u;
export const LIMIT = 280;
export const LONG_LIMIT = 25000;

export function weightedLength(text) {
  let n = 0;
  const rest = text.normalize('NFC').replace(LINK, () => { n += 23; return ' '; });
  n -= (text.normalize('NFC').match(LINK) || []).length;  // the space left in each link's place
  for (const { segment } of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(rest)) {
    if (EMOJI.test(segment)) { n += 2; continue; }
    for (const ch of segment) {
      const c = ch.codePointAt(0);
      n += LIGHT.some(([a, b]) => c >= a && c <= b) ? 1 : 2;
    }
  }
  return n;
}

/** The first part that is too long for the account, as {index, length, limit}, or null. */
export function tooLong(parts, longPosts) {
  const limit = longPosts ? LONG_LIMIT : LIMIT;
  for (const [index, text] of parts.entries()) {
    const length = weightedLength(text);
    if (length > limit) return { index, length, limit };
  }
  return null;
}

/** Text as compared between what we meant to post and what the editor holds: whitespace does not count. */
export const norm = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();

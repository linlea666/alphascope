// What X's CreateTweet call answered: the new post's id, or why nothing was posted.
export function parseCreated(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { error: 'X 返回的不是 JSON', unknown: true }; }
  const r = j?.data?.create_tweet?.tweet_results?.result;
  const tweet = r?.tweet || r;  // a "TweetWithVisibilityResults" wraps the tweet
  if (tweet?.rest_id) {
    const user = tweet.core?.user_results?.result;
    return { id: tweet.rest_id, handle: user?.core?.screen_name || user?.legacy?.screen_name || null };
  }
  const e = (j?.errors || [])[0];
  // 187: the same text was posted before. Everything else X refuses (limits, "looks automated") posts nothing.
  return { error: e ? `X 拒绝：${e.message} (${e.code ?? e.extensions?.code ?? ''})` : 'X 没有返回帖子编号',
    duplicate: e?.code === 187, refused: !!e, unknown: !e };
}

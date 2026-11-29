# 15 发布接口（RPA / 浏览器插件）对接说明

浏览器插件、RPA 或其他程序通过这组接口完成发布：

1. 拿到已通过的稿件；
2. 在 X（或广场）网页上发出；
3. 把帖子链接回传给 Newsroom。

回传后，Newsroom 记下这次发布，稿件变成「已发布」，并据此统计渠道和回填表现数据。人工发布走网页「稿件管理」，和插件共用同一套记录。

> 本文写给对接的开发者或 AI。按「2. 一次发布的完整流程」实现即可；「4. 错误和处理」列出了每种返回该怎么做。

## 0. 地址

所有接口都通过网页的地址访问：

```
BASE = https://k.kolcue.com
```

例如 `GET ${BASE}/api/feed/ready`。全程 HTTPS，令牌不会明文经过网络或代理节点；旧的 `http://194.163.135.37:3300` 在过渡期还能用，关掉明文访问后就不能用了。

- 网页服务把带令牌的 `/api/feed/*` 请求原样转给后端。
- 不需要登录 cookie，也不需要 SSH 登录服务器，可以跨域调用。

## 1. 令牌

**创建**：在「系统管理 → 接口令牌 → 新建」中创建：

- 起个名字，例如「我的 Chrome 插件」；
- 用途选「浏览器插件」；
- 可以只勾选允许的账号，不勾表示全部账号。

令牌形如 `nrt_xxxxxxxx`，只显示一次。每个请求都要带上：

```
Authorization: Bearer nrt_xxxxxxxx
```

停用后立即失效。每次调用都写入审计日志，令牌记录下的发布会标明渠道和令牌名。

## 2. 一次发布的完整流程

```
列出可发稿件 → 领取一篇 → 下载配图 → 确认当前登录的 X 账号可以发这篇
→ 发主帖（正文 + 配图，串推依次回复）→ 在主帖下发评论（reply）→ 回传结果
```

**1. 列出**：`GET /api/feed/ready`，见 3.1。

**2. 领取**：`POST /api/feed/{article_id}/claim`。

- 领取后 15 分钟内，别的令牌拿不到这篇。
- 返回 409 就跳过这篇。

**3. 下载配图**：`image_url` 不为空时，用同一个令牌下载 PNG，附在主帖上。

**4. 确认账号**：读取页面上当前登录的 X 用户名，必须是下面两者之一（不区分大小写）：

- `post.account.handle`
- `post.account.post_handles` 里的某一个

两者都不是时，**不要发**。提示用户「当前登录的是 @xxx，这篇属于 @handle」，等用户切换 X 账号，或者到 Newsroom 账号页把 @xxx 加进「也从这些 X 账号发帖」。

**5. 发主帖**：发 `posts[0]` 加配图。如果 `posts` 有多条，依次回复在上一条下面，形成串推。

**6. 发评论**：`reply` 不为空时，在主帖下回复这段文字，内容是完整钱包地址，可能附浏览器链接。

**7. 回传结果**：`POST /api/feed/{article_id}/result`，见 3.4。

- **成功**：带上主帖链接 `x_url`。
- **发帖失败**：报 `ok: false`，稿件回到待发布。

**8. 保存 `publication_id`**：回传成功后保存它，之后用它回填表现数据（3.5）。

**关键规则：**

- **帖子发出去了，就只回传，不要重发。** 回传失败时，把 `article_id`、`x_url`、`reply_url` 存在本地，修好问题后再回传同一个结果。同一个结果重复回传是安全的，系统会返回已有记录，并带上 `"already": true`。
- **只有确定帖子没发出去，才报 `ok: false`。** 报了以后稿件会回到待发布，可能被再发一次。
- 正文、串推、评论**按原文发**，不要改写、不要加话题标签。如果确实改了文字，回传时把实际发出的全文放进 `final_text`，系统会重新做事实检查。

## 3. 接口

### 3.1 列出可发的稿件

`GET /api/feed/ready?language=en&account=alphascope_global&limit=20`

**参数**（都可选）：

- `language`：`zh` 或 `en`。
- `account`：账号 id、账号 handle，或 `post_handles` 里的某个 X 用户名（例如 `PerpSleuth`）。
- `limit`：默认 20，最多 100。

**只返回同时满足以下条件的稿件**：

- 已通过（AI 审稿或人工）；
- 没过期；
- 没被别的令牌领走；
- 账号处于启用状态。

按到期时间排序，最早到期的在前。

```json
{"as_of": "2026-11-29T08:00:00Z",
 "posts": [{"article_id": 139,
            "account": {"id": 2, "handle": "alphascope_global", "post_handles": ["PerpSleuth"], "platform": "x"},
            "language": "en",
            "posts": ["🚨 Whale alert\n\n0x048…cd87d just added to a $36.9M BTC short …"],
            "reply": "Wallet: 0x04889bbfa46fcf754ba06b1ca6d3e83265dcd87d",
            "image_url": "/api/feed/assets/456",
            "expires_at": "2026-11-29T13:23:00Z",
            "style": "en_whale_alert",
            "event": {"class": "whale_add", "coin": "BTC"}}]}
```

| 字段 | 含义 |
|---|---|
| `account.handle` | Newsroom 账号的 X 用户名 |
| `account.post_handles` | 这个账号还允许用哪些 X 账号发；空数组表示只能用 `handle` |
| `account.platform` | `x`、`okx_square` 或 `binance_square` |
| `posts` | 第一条是正文，后面是串推（没有串推就只有一条） |
| `reply` | 主帖发出后，作为第一条评论发出；为 `null` 时不发 |
| `image_url` | 配图下载路径，前面拼上 `BASE`；为 `null` 时没有配图 |
| `expires_at` | 过了这个时间就不要再发 |
| `account.long_posts` | `true` 表示这个账号能发长帖；否则每条按 X 规则不超过 280（中文和 emoji 算 2，链接算 23） |

### 3.2 领取

`POST /api/feed/{article_id}/claim`

返回：

```json
{"ok": true, "post": {/* 同 3.1 的单篇 */}, "claim_expires_at": "2026-11-29T08:15:00Z"}
```

- 领取 15 分钟内别的令牌拿不到这篇；超时没回传，会自动释放给别人。
- 同一个令牌可以重复领取同一篇，用来续期。
- **领取时就检查能不能发**：账号暂停、紧急停止、授权撤销、今天已达上限（423），审过后事实有变（409）。领取成功就可以发；自动发布的程序应在按「发布」前**再领取一次**，作为最后一次检查。
- **领取时还会把正文在最新事实上完整检查一遍**（和回传时同一个检查）：
  - 只是「刚刚 / just now」过了时效（观测后超过 6 小时），系统把它换成「最近 / recently」（句子保持通顺），生成新版本后交出，领取照常成功；返回的 `posts` 就是改过的正文；
  - 其他问题返回 409 `the text no longer holds: …`，稿件转给人处理（「需要你处理」里写着原因），插件跳过这篇。
- 领取成功、发出之后，回传**一律登记**（帖子已经在 X 上了）：账号恰好被暂停、上限已满、事实又变了、正文这时不过检查，都照样记录，检查结果附在发布记录上（返回里的 `guard`），不会再出现「已发出但未登记」、稿件还留在可发布清单里被重复发的情况。

### 3.3 下载配图

`GET /api/feed/assets/{asset_id}`

返回 PNG，尺寸 1200×675。

### 3.4 回传结果

`POST /api/feed/{article_id}/result`，`Content-Type: application/json`

**发布成功：**

```json
{"ok": true,
 "x_url": "https://x.com/PerpSleuth/status/1860000000000000001",
 "reply_url": "https://x.com/PerpSleuth/status/1860000000000000002",
 "published_at": "2026-11-29T08:03:00Z",
 "final_text": null}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `ok` | 是 | `true` 表示发出去了 |
| `x_url` | 建议填 | 主帖链接，格式 `https://x.com/<用户名>/status/<数字id>`，也接受 `twitter.com`。用户名必须是 `handle` 或 `post_handles` 里的一个 |
| `reply_url` | 否 | 评论帖的链接 |
| `published_at` | 否 | ISO 8601 时间，不填就按现在算 |
| `final_text` | 否 | 只在实际发出的文字和稿件不同时填，内容是实际发出的全文 |

成功返回：

```json
{"ok": true, "publication_id": 789, "matches_version": true, "guard": "pass"}
```

- `matches_version`：发出的文字是否和审过的版本一致，只差空白也算一致。
- `guard`：对实际发出文字的事实检查结果，`pass` 或 `warn`。
- 重复回传同一个结果时，会多一个 `"already": true`，`publication_id` 和第一次相同。

**这个令牌领取过的稿件**，如果正好在发出前后到期，回传仍然会被记录。

**发布失败**（例如登录失效、发帖按钮报错，并且确定帖子没发出去）：

```json
{"ok": false, "error": "login wall"}
```

返回 `{"ok": true, "requeued": true}`，稿件回到待发布，原因写入记录。

### 3.5 回填表现数据

`POST /api/feed/publications/{publication_id}/metrics`

```json
{"impressions": 1200, "likes": 31, "reposts": 4, "quotes": 1, "replies": 2, "bookmarks": 6,
 "profile_visits": 9, "follows": 1, "link_clicks": 3, "captured_at": "2026-11-30T08:00:00Z"}
```

字段都可选。建议在发布后 1 小时、24 小时各回填一次。数据会进入发布记录的表现栏和每周质量报告。

### 3.6 等待新稿件（长轮询）

`GET /api/feed/wait?known=139,140&timeout=25`

- `known`：调用方已经知道的稿件 id（逗号分隔）。
- 有一篇**不在 `known` 里**的可发稿件出现时立即返回；否则最多等 `timeout` 秒（最多 25）再返回。
- 也接受 `account`、`language`，含义同 3.1。

返回 `{"posts": [...], "new": [141], "as_of": "..."}`，`posts` 同 3.1。插件把一次次 `wait` 接起来，稿件一通过几秒内就能知道。

### 3.7 心跳

`POST /api/feed/heartbeat`

```json
{"client": "chrome", "version": "0.2.0", "x_handle": "PerpSleuth", "state": "idle",
 "detail": "没有待发稿件", "posted_today": 3, "pending_results": 0}
```

- `state`：`idle`、`waiting`、`cooldown`、`posting`、`dry_run`、`paused`、`error`。
- 「发布中心」和「接口令牌」页据此显示插件是否在线（2 分钟内有心跳）、登录的 X 账号和状态。
- 返回 `{"ok": true, "token": "令牌名", "accounts": [{"id", "handle", "post_handles", "platform", "language", "status"}], "others_ready": [{"handle": "alphascope_cn", "n": 2}]}`：
  - `accounts`：这个令牌能发的账号；
  - `others_ready`：这个令牌**不能发**的账号各有几篇可发（由另一个插件发）。插件据此显示「另外 @alphascope_cn 有 2 篇可发，由另一个浏览器发」，不会显得卡住。令牌不限账号时是空列表。
- 「发布中心」的机器人一行也会给每个令牌算出它的账号有几篇可发；插件不在线又有稿件在等时，标红「有 N 篇等它发，插件不在线」。

### 3.8 发布过程

`POST /api/feed/{article_id}/trace`：插件处理完一篇（发出、没发出、演练、不确定）后，把这篇的每一步发上来，方便排查。

```json
{"outcome": "published_with_gaps", "client": "edge", "version": "0.4.0", "ui": "redesigned",
 "started_at": "2026-11-29T15:20:00Z", "meta": {"mode": "全自动", "account": "alphascope_cn"},
 "steps": [{"t": 0, "s": "领取", "d": "成功"}, {"t": 5200, "s": "找到发帖框", "d": "编辑框 #0（textarea）"}]}
```

- `t`：从开始处理这篇算起的毫秒数；`s`：哪一步（最长 200 字）；`d`：细节（最长 2000 字，例如按哪条规则找到的元素、对不上的文字、报错和页面结构快照）。
- `outcome`：`published`、`published_with_gaps`（主帖发了，串推或评论有遗漏）、`published_found_on_profile`、`dry_run`、`not_posted`、`uncertain`、`claim_refused`、`x_refused` 等。
- 存在 `publish_trace` 表（迁移 0020）；编辑可以用 `GET /api/articles/{article_id}/traces` 看最近 20 次。记录只用于排查，不影响发布。

## 4. 错误和处理

错误返回的格式是 `{"detail": "..."}`。

| 状态码 | `detail` 例子 | 原因 | 插件该怎么做 |
|---|---|---|---|
| 401 | `missing token`、`unknown or disabled token` | 没带令牌、令牌写错或已停用 | 停下，提示用户检查令牌 |
| 403 | `this token is not allowed for that account` | 这个令牌没被允许用于这个账号 | 跳过这篇 |
| 409 | `another client has taken this post` | 已被别的令牌领取 | 跳过这篇 |
| 409 | `not ready: approved and in time posts only` | 领取时稿件已过期、已作废或不是已通过 | 跳过这篇，不要发 |
| 409 | `article is published, ...` | 已经被记录为发布（例如人工在网页上记过了） | 不要重发；当作已完成 |
| 409 | `the facts changed after approval: review again` | 审过之后事实有变化 | 未发：跳过。已发：提示用户到 Newsroom 处理，可能需要删帖 |
| 409 | `the posted text fails the claims guard` | `final_text` 没通过事实检查 | 提示用户到 X 上改正或删帖，不记录 |
| 422 | `the post belongs to @PerpSleuth, not to @alphascope_global (...)` | 链接里的 X 用户名既不是 `handle`，也不在 `post_handles` 里 | **不要重发。** 提示用户到「账号 → 编辑 → 也从这些 X 账号发帖」填上这个用户名并保存，然后回传同一个结果 |
| 422 | `not an X post URL (...)` | `x_url` 格式不对 | 改用主帖的真实链接再回传 |
| 423 | 领取时：例如 `account is paused`、`account authorization is revoked`、`daily post budget reached (5/5)` | 账号暂停、授权被撤销或过期、紧急停止中，或今天的发布已达上限 | 未发：停止发布。已发：保存结果，等用户处理后再回传 |
| 网络错误或 5xx | — | 网络或服务器问题 | 稍后用同一个结果重试，不要重发帖子 |

## 5. 账号对应（handle 和 post_handles）

- Newsroom 的每个账号有一个 `handle`，也就是账号页的「X 用户名」。
- 实际发帖的 X 账号如果不是它，例如英文账号 alphascope_global 实际用 @PerpSleuth 发，就在账号页「也从这些 X 账号发帖」里填上 `PerpSleuth`。
- 回传的链接只接受这两类用户名，防止把别人的帖子记到我们账号上。
- 插件拿到稿件时，`account.post_handles` 里就能看到允许的名单，**发帖前就能判断**当前登录的账号对不对。

## 6. 最小示例（JavaScript）

```js
const BASE = "https://k.kolcue.com";
const H = { Authorization: `Bearer ${TOKEN}` };
const J = { ...H, "content-type": "application/json" };
const api = async (path, opts = {}) => {
  const r = await fetch(BASE + path, { headers: H, ...opts });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, body };
};

async function publishOne(p) {
  const claim = await api(`/api/feed/${p.article_id}/claim`, { method: "POST" });
  if (!claim.ok) return;                                   // taken by someone else, or no longer ready

  const me = (await currentXHandle()).toLowerCase();       // read from the X page
  const allowed = [p.account.handle, ...p.account.post_handles].map((h) => h.toLowerCase());
  if (!allowed.includes(me)) {
    await api(`/api/feed/${p.article_id}/result`, { method: "POST", headers: J,
      body: JSON.stringify({ ok: false, error: `logged in as @${me}, post belongs to @${p.account.handle}` }) });
    return alertUser(`当前登录 @${me}，这篇属于 @${p.account.handle}`);
  }

  const image = p.image_url && await (await fetch(BASE + p.image_url, { headers: H })).blob();
  let url;
  try {
    url = await postThreadOnX(p.posts, image);             // main post, then each thread part as a reply
  } catch (e) {
    // only when sure nothing was posted
    await api(`/api/feed/${p.article_id}/result`, { method: "POST", headers: J,
      body: JSON.stringify({ ok: false, error: String(e) }) });
    return;
  }
  const replyUrl = p.reply ? await replyOnX(url, p.reply) : null;
  const result = { ok: true, x_url: url, reply_url: replyUrl, published_at: new Date().toISOString() };
  savePending(p.article_id, result);                       // keep it until Newsroom has it

  const r = await api(`/api/feed/${p.article_id}/result`, { method: "POST", headers: J, body: JSON.stringify(result) });
  if (r.ok) {
    clearPending(p.article_id);
    savePublication(r.body.publication_id);                // for the metrics later
  } else {
    // posted but not recorded: never post again; show r.body.detail and offer a "回传发布结果" retry
    alertUser(`已发布，但 Newsroom 未登记：${r.status} ${JSON.stringify(r.body.detail)}`);
  }
}

const { body } = await api("/api/feed/ready?language=en");
for (const p of body.posts) await publishOne(p);
```

## 7. AlphaScope 发布助手（官方插件）

仓库 `newsroom/extension/` 是按本文实现的 Chrome / Edge 插件，安装和使用见那里的 README。

## 8. 旧接口

`GET /api/rpa/next` 和 `POST /api/rpa/plans/{id}/result` 是按排期发布的单令牌接口，仍然可用。它们也返回评论区内容 `reply`，配图只返回这篇稿件对应的那一张。

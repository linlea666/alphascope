"""The outbound API for RPA and browser extensions (docs/15-publish-api.md): named tokens list ready posts, take one,
fetch its card, report the result and send back how the post did. Every publication they record carries the token's
channel; an expired or killed post is never handed out."""

import hashlib
import json
import secrets
import time
from datetime import datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from nr import audit
from nr.api.common import now, one, rows
from nr.auth.deps import active_user, check_account, require_roles
from nr.auth.sessions import CurrentUser
from nr.db import get_session
from nr.desk import examples
from nr.publish import service as pub

router = APIRouter(prefix="/api", tags=["outbound"])
ADMIN = require_roles("admin")
CLAIM_FOR = timedelta(minutes=15)  # a claim nobody reported back on is released after this
WAIT_FOR = 25  # seconds a /feed/wait call may hold, under the web proxy's timeouts
WAIT_STEP = 2.0  # how often a waiting call looks again


def hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def token_of(s: Session, authorization: str | None) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "missing token")
    t = one(s, "SELECT * FROM api_token WHERE token_hash = :h AND active",
            {"h": hash_token(authorization.removeprefix("Bearer ").strip())})
    if t is None:
        raise HTTPException(401, "unknown or disabled token")
    s.execute(text("UPDATE api_token SET last_used_at = now() WHERE id = :i"), {"i": t["id"]})
    return t


def scoped(t: dict, account_id: int) -> None:
    if t["account_ids"] and account_id not in t["account_ids"]:
        raise HTTPException(403, "this token is not allowed for that account")


READY = """
    SELECT a.id AS article_id, a.expires_at, a.claimed_by_token, a.claimed_at, acc.id AS account_id, acc.handle,
           acc.post_handles, acc.long_post_allowed,
           acc.platform, a.language, v.body, v.thread, v.reply_text, v.style_key, ne.event_class, ne.coin,
           -- the card drawn from this version's facts, else the newest one of the same card for the event
           (SELECT m.id FROM media_asset m JOIN fact_packet mp ON mp.id = m.fact_packet_id
              WHERE mp.news_event_id = a.news_event_id AND m.template_key = v.card_template AND m.language = a.language
                AND m.kind = 'card_png' ORDER BY (m.fact_packet_id = v.fact_packet_id) DESC, m.id DESC LIMIT 1) AS asset_id
    FROM article a JOIN article_version v ON v.id = a.current_version_id JOIN editorial_account acc ON acc.id = a.account_id
    JOIN news_event ne ON ne.id = a.news_event_id
    WHERE a.status = 'approved' AND a.deleted_at IS NULL AND acc.status = 'active'
      AND (a.expires_at IS NULL OR a.expires_at > :now)"""


def post(r: dict) -> dict:
    return {"article_id": r["article_id"], "account": {"id": r["account_id"], "handle": r["handle"],
                                                       "post_handles": r["post_handles"], "platform": r["platform"],
                                                       "long_posts": r["long_post_allowed"]},
            "language": r["language"], "posts": [r["body"], *(r["thread"] or [])], "reply": r["reply_text"],
            "image_url": f"/api/feed/assets/{r['asset_id']}" if r["asset_id"] else None,
            "expires_at": r["expires_at"], "style": r["style_key"], "event": {"class": r["event_class"], "coin": r["coin"]}}


def ready_for(s: Session, t: dict, account: str | None, language: str | None, limit: int) -> list[dict]:
    t_now = now()
    out = rows(s, READY + """
        AND (a.claimed_by_token IS NULL OR a.claimed_by_token = :tok OR a.claimed_at < :stale)
        AND (cardinality(CAST(:scope AS bigint[])) = 0 OR acc.id = ANY(:scope))
        AND (CAST(:acc AS text) IS NULL OR lower(acc.handle) = lower(:acc) OR CAST(acc.id AS text) = :acc
             OR lower(:acc) = ANY(SELECT lower(h) FROM unnest(acc.post_handles) h))
        AND (CAST(:lang AS text) IS NULL OR a.language = :lang)
        ORDER BY a.expires_at NULLS LAST LIMIT :n""",
        {"now": t_now, "tok": t["id"], "stale": t_now - CLAIM_FOR, "scope": t["account_ids"] or [], "acc": account,
         "lang": language, "n": limit})
    return [post(r) for r in out]


@router.get("/feed/ready")
def ready_posts(account: str | None = Query(None, max_length=64), language: Literal["zh", "en"] | None = None,
                limit: int = Query(20, ge=1, le=100), authorization: str | None = Header(None),
                s: Session = Depends(get_session)):
    """Approved posts still in time and not taken by another token, soonest to expire first."""
    t = token_of(s, authorization)
    posts = ready_for(s, t, account, language, limit)
    s.commit()
    return {"posts": posts, "as_of": now()}


@router.get("/feed/wait")
def wait_for_posts(known: str = Query("", max_length=2000), account: str | None = Query(None, max_length=64),
                   language: Literal["zh", "en"] | None = None, timeout: int = Query(WAIT_FOR, ge=0, le=WAIT_FOR),
                   authorization: str | None = Header(None), s: Session = Depends(get_session)):
    """A long poll: answers as soon as a post is ready that is not among `known` (the ids the caller already has), or
    after `timeout` seconds with whatever is ready. An extension chains these calls to hear of a new post at once."""
    t = token_of(s, authorization)
    seen = {int(k) for k in known.split(",") if k.strip().isdigit()}
    until = time.monotonic() + timeout
    while True:
        posts = ready_for(s, t, account, language, 100)
        s.commit()  # no transaction held open while waiting
        fresh = [p["article_id"] for p in posts if p["article_id"] not in seen]
        if fresh or time.monotonic() >= until:
            return {"posts": posts, "new": fresh, "as_of": now()}
        time.sleep(WAIT_STEP)


class HeartbeatIn(BaseModel):
    client: str = Field("extension", max_length=40)
    version: str | None = Field(None, max_length=20)
    x_handle: str | None = Field(None, max_length=30)
    state: str = Field(max_length=20)
    detail: str | None = Field(None, max_length=300)
    posted_today: int | None = Field(None, ge=0)
    pending_results: int | None = Field(None, ge=0)


@router.post("/feed/heartbeat")
def heartbeat(body: HeartbeatIn, authorization: str | None = Header(None), s: Session = Depends(get_session)):
    """What the extension is doing, for the publish center; answers with the accounts this token may post for, so the
    extension stops for an account that was paused."""
    t = token_of(s, authorization)
    s.execute(text("UPDATE api_token SET client_state = CAST(:j AS jsonb), heartbeat_at = now() WHERE id = :i"),
              {"j": body.model_dump_json(), "i": t["id"]})
    accounts = rows(s, """SELECT id, handle, post_handles, platform, language, status FROM editorial_account
                          WHERE cardinality(CAST(:scope AS bigint[])) = 0 OR id = ANY(:scope) ORDER BY id""",
                    {"scope": t["account_ids"] or []})
    s.commit()
    return {"ok": True, "as_of": now(), "token": t["name"], "accounts": accounts, "others_ready": others_ready(s, t)}


def others_ready(s: Session, t: dict) -> list[dict]:
    """Ready posts for accounts outside this token's scope, per account: another browser posts those, and an
    extension showing "nothing to post" says so instead of looking stuck."""
    if not t["account_ids"]:
        return []
    return rows(s, f"""SELECT r.handle, count(*) AS n FROM ({READY}) r
                       WHERE NOT r.account_id = ANY(:scope) GROUP BY r.handle ORDER BY r.handle""",
                {"now": now(), "scope": t["account_ids"]})


@router.post("/feed/{article_id}/claim")
def claim(article_id: int, authorization: str | None = Header(None), s: Session = Depends(get_session)):
    """Take a post so no other robot sends it too. The claim lapses after 15 minutes without a result."""
    t = token_of(s, authorization)
    t_now = now()
    r = one(s, READY + " AND a.id = :a", {"now": t_now, "a": article_id})
    if r is None:
        raise HTTPException(409, "not ready: approved and in time posts only")
    scoped(t, r["account_id"])
    if r["claimed_by_token"] not in (None, t["id"]) and r["claimed_at"] and r["claimed_at"] > t_now - CLAIM_FOR:
        raise HTTPException(409, "another client has taken this post")
    # everything that would refuse the result is checked now, before anything is posted
    blockers = pub.publish_blockers(s, r["account_id"], t_now)
    if blockers:
        raise HTTPException(423, "; ".join(blockers))
    fresh = one(s, """SELECT ne.gate_status = 'pass' AND v.fact_packet_id IS NOT DISTINCT FROM ne.current_fact_packet_id AS ok
                      FROM article a JOIN article_version v ON v.id = a.current_version_id
                      JOIN news_event ne ON ne.id = a.news_event_id WHERE a.id = :a""",
                {"a": article_id})
    if not fresh["ok"]:
        raise HTTPException(409, "the facts changed after approval: review again")
    # the text itself, checked now: a stale "just now" is dropped; anything else sends the post to a person
    if failed := pub.ready_to_post(s, article_id):
        s.commit()
        raise HTTPException(409, "the text no longer holds: " + "; ".join(
            f"{f['code']} {f.get('text') or ''}".strip() for f in failed[:4]))
    r = one(s, READY + " AND a.id = :a", {"now": t_now, "a": article_id})  # the text it posts, as checked
    s.execute(text("UPDATE article SET claimed_by_token = :t, claimed_at = :n WHERE id = :a"),
              {"t": t["id"], "n": t_now, "a": article_id})
    audit.record(s, "feed.claim", "article", article_id, actor_kind="system", account_id=r["account_id"],
                 after={"token": t["name"]})
    s.commit()
    return {"ok": True, "post": post(r), "claim_expires_at": t_now + CLAIM_FOR}


class ResultIn(BaseModel):
    ok: bool
    x_url: str | None = Field(None, max_length=300)
    reply_url: str | None = Field(None, max_length=300)
    published_at: datetime | None = None
    final_text: str | None = Field(None, max_length=8000)
    error: str | None = Field(None, max_length=1000)


@router.post("/feed/{article_id}/result")
def result(article_id: int, body: ResultIn, authorization: str | None = Header(None), s: Session = Depends(get_session)):
    """Success records the publication (channel from the token); failure frees the post for another try."""
    t = token_of(s, authorization)
    a = one(s, "SELECT account_id, claimed_by_token FROM article WHERE id = :a", {"a": article_id})
    if a is None:
        raise HTTPException(404, "article not found")
    scoped(t, a["account_id"])
    if a["claimed_by_token"] not in (None, t["id"]):
        raise HTTPException(409, "another client holds this post")
    if not body.ok:
        s.execute(text("UPDATE article SET claimed_by_token = NULL, claimed_at = NULL WHERE id = :a"), {"a": article_id})
        audit.record(s, "feed.failed", "article", article_id, actor_kind="system", account_id=a["account_id"],
                     reason=(body.error or "")[:500], after={"token": t["name"]})
        s.commit()
        return {"ok": True, "requeued": True}
    done = one(s, """SELECT id, matches_version, guard_report->>'status' AS guard FROM publication_record
                     WHERE article_id = :a AND status = 'published' AND api_token_id = :t
                       AND (CAST(:u AS text) IS NULL OR x_url = :u)""",
               {"a": article_id, "t": t["id"], "u": (body.x_url or "").strip() or None})
    if done:  # the same result sent again (a retry after a timeout): it is already recorded
        s.commit()
        return {"ok": True, "publication_id": done["id"], "matches_version": done["matches_version"],
                "guard": done["guard"], "already": True}
    # a post this token took while it was ready may have gone out just as it expired: it is still recorded
    pid = pub.mark_published(s, article_id, t["created_by"], body.x_url, body.published_at or now(), now(),
                             body.final_text, channel=t["channel"], reply_url=body.reply_url, api_token_id=t["id"],
                             allow_expired=a["claimed_by_token"] == t["id"], claimed=a["claimed_by_token"] == t["id"])
    s.execute(text("UPDATE article SET claimed_by_token = NULL, claimed_at = NULL WHERE id = :a"), {"a": article_id})
    check = one(s, "SELECT matches_version, guard_report->>'status' AS guard FROM publication_record WHERE id = :p",
                {"p": pid})
    s.commit()
    return {"ok": True, "publication_id": pid, **check}


class TraceStep(BaseModel):
    t: int = Field(ge=0)  # milliseconds since the post was started
    s: str = Field(max_length=200)
    d: str | None = Field(None, max_length=2000)


class TraceIn(BaseModel):
    outcome: str = Field(max_length=40)
    client: str | None = Field(None, max_length=40)
    version: str | None = Field(None, max_length=20)
    ui: str | None = Field(None, max_length=20)
    started_at: datetime | None = None
    meta: dict = Field(default_factory=dict)
    steps: list[TraceStep] = Field(default_factory=list, max_length=300)


@router.post("/feed/{article_id}/trace")
def trace(article_id: int, body: TraceIn, authorization: str | None = Header(None), s: Session = Depends(get_session)):
    """A robot's log of one post, step by step: what it found on X's page, by which rule, what X answered."""
    t = token_of(s, authorization)
    a = one(s, "SELECT account_id FROM article WHERE id = :a", {"a": article_id})
    if a is None:
        raise HTTPException(404, "article not found")
    scoped(t, a["account_id"])
    tid = s.execute(text("""
        INSERT INTO publish_trace (article_id, api_token_id, outcome, client, version, ui, started_at, meta, steps)
        VALUES (:a, :t, :o, :c, :v, :u, :st, CAST(:m AS jsonb), CAST(:s AS jsonb)) RETURNING id"""),
        {"a": article_id, "t": t["id"], "o": body.outcome, "c": body.client, "v": body.version, "u": body.ui,
         "st": body.started_at, "m": json.dumps(body.meta, ensure_ascii=False)[:4000] if body.meta else "{}",
         "s": json.dumps([x.model_dump(exclude_none=True) for x in body.steps], ensure_ascii=False)}).scalar_one()
    s.commit()
    return {"ok": True, "id": tid}


@router.get("/articles/{article_id}/traces")
def article_traces(article_id: int, s: Session = Depends(get_session), user: CurrentUser = Depends(active_user)):
    """The robots' logs for one post, newest first (what each try did on X)."""
    a = one(s, "SELECT account_id FROM article WHERE id = :a", {"a": article_id})
    if a is None:
        raise HTTPException(404, "article not found")
    check_account(s, user, a["account_id"], "draft")
    return rows(s, """SELECT p.id, p.outcome, p.client, p.version, p.ui, p.started_at, p.created_at, p.meta, p.steps,
                             k.name AS token FROM publish_trace p LEFT JOIN api_token k ON k.id = p.api_token_id
                      WHERE p.article_id = :a ORDER BY p.created_at DESC LIMIT 20""", {"a": article_id})


@router.get("/feed/assets/{asset_id}")
def asset(asset_id: int, authorization: str | None = Header(None), s: Session = Depends(get_session)):
    """A card image, for posts this token may see."""
    t = token_of(s, authorization)
    # a card is shared by the event's posts in every language: any post this token may take lets it fetch the card
    m = one(s, """SELECT m.file_path, m.template_key, a.account_id FROM media_asset m
                  JOIN fact_packet mp ON mp.id = m.fact_packet_id JOIN article a ON a.news_event_id = mp.news_event_id
                  WHERE m.id = :i AND m.kind = 'card_png' AND a.status IN ('approved', 'published')
                  ORDER BY (cardinality(CAST(:scope AS bigint[])) = 0 OR a.account_id = ANY(:scope)) DESC LIMIT 1""",
            {"i": asset_id, "scope": t["account_ids"] or []})
    if m is None:
        raise HTTPException(404, "image not found")
    scoped(t, m["account_id"])
    s.commit()
    return FileResponse(m["file_path"], media_type="image/png", filename=f"{m['template_key']}-{asset_id}.png")


class MetricsIn(BaseModel):
    impressions: int | None = Field(None, ge=0)
    likes: int | None = Field(None, ge=0)
    reposts: int | None = Field(None, ge=0)
    quotes: int | None = Field(None, ge=0)
    replies: int | None = Field(None, ge=0)
    bookmarks: int | None = Field(None, ge=0)
    profile_visits: int | None = Field(None, ge=0)
    follows: int | None = Field(None, ge=0)
    link_clicks: int | None = Field(None, ge=0)
    captured_at: datetime | None = None


@router.post("/feed/publications/{publication_id}/metrics")
def metrics(publication_id: int, body: MetricsIn, authorization: str | None = Header(None),
            s: Session = Depends(get_session)):
    """How a post did, read off the page by an extension: feeds the weekly quality report (GET /api/reports/weekly)."""
    t = token_of(s, authorization)
    p = one(s, "SELECT account_id FROM publication_record WHERE id = :p", {"p": publication_id})
    if p is None:
        raise HTTPException(404, "publication not found")
    scoped(t, p["account_id"])
    d = body.model_dump(exclude={"captured_at"})
    s.execute(text(f"""INSERT INTO performance_snapshot (publication_id, captured_at, {", ".join(d)}, source)
                       VALUES (:p, :c, {", ".join(":" + k for k in d)}, 'api')"""),
              {"p": publication_id, "c": body.captured_at or now(), **d})
    examples.from_metrics(s, publication_id)
    s.commit()
    return {"ok": True}


# ---- token management ----------------------------------------------------------------------------------------------

class TokenIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    channel: Literal["rpa", "extension", "api"] = "extension"
    account_ids: list[int] = Field(default_factory=list)


@router.get("/api-tokens")
def list_tokens(s: Session = Depends(get_session), user: CurrentUser = Depends(ADMIN)):
    return rows(s, """SELECT id, name, channel, account_ids, active, created_at, last_used_at, client_state, heartbeat_at,
                             (SELECT count(*) FROM publication_record p WHERE p.api_token_id = t.id) AS publications
                      FROM api_token t ORDER BY id DESC""")


@router.post("/api-tokens")
def create_token(body: TokenIn, s: Session = Depends(get_session), user: CurrentUser = Depends(ADMIN)):
    """The token is shown once; only its hash is stored."""
    raw = "nrt_" + secrets.token_urlsafe(32)
    tid = s.execute(text("""INSERT INTO api_token (name, token_hash, channel, account_ids, created_by)
                            VALUES (:n, :h, :c, :a, :u) RETURNING id"""),
                    {"n": body.name, "h": hash_token(raw), "c": body.channel, "a": body.account_ids, "u": user.id}).scalar_one()
    audit.record(s, "token.create", "api_token", tid, user_id=user.id, after=body.model_dump())
    s.commit()
    return {"id": tid, "token": raw}


@router.post("/api-tokens/{token_id}/disable")
def disable_token(token_id: int, s: Session = Depends(get_session), user: CurrentUser = Depends(ADMIN)):
    s.execute(text("UPDATE api_token SET active = false WHERE id = :i"), {"i": token_id})
    audit.record(s, "token.disable", "api_token", token_id, user_id=user.id)
    s.commit()
    return {"ok": True}

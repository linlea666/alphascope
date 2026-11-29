"""Drafts expire with their news: a whale alert is worth posting for a few hours after the move was seen, a column for
a day. Expired drafts leave the ready list and the publishing API; a rewrite from fresh facts can bring one back."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import text
from sqlalchemy.orm import Session, sessionmaker

from nr import audit, settings_store

LIVE = ("drafting", "draft_ready", "in_review", "changes_requested", "approved", "stale")


def expires_at(s: Session, event_id: int) -> datetime | None:
    """When the last observation of this event plus its class's shelf life runs out."""
    ev = s.execute(text("""
        SELECT ne.event_class, ne.column_key, coalesce(se.observed_at, ne.detected_at) AS seen
        FROM news_event ne LEFT JOIN source_event se ON se.id = ne.last_source_event_id WHERE ne.id = :e"""),
        {"e": event_id}).mappings().first()
    if ev is None:
        return None
    rule = settings_store.get(s, "expiry")
    hours = rule["column_hours"] if ev["column_key"] else rule["hours"].get(ev["event_class"], rule["default_hours"])
    return ev["seen"] + timedelta(hours=hours)


def for_draft(s: Session, article_id: int, event_id: int, current: datetime | None) -> datetime | None:
    """A draft's shelf life: never shorter than it was, its event's, and expiry.draft_hours from its first version,
    so writing, review and one revision round cannot run it out. Whether to write at all still follows the event."""
    hours = settings_store.get(s, "expiry").get("draft_hours", 0)
    first = s.execute(text("SELECT min(created_at) FROM article_version WHERE article_id = :a"), {"a": article_id}).scalar()
    out = [x for x in (current, expires_at(s, event_id)) if x is not None]
    if hours:
        out.append((first or datetime.now(UTC)) + timedelta(hours=hours))
    return max(out) if out else None


def extend_for_ready(s: Session, article_id: int) -> None:
    """An approved draft stays on the ready list at least expiry.ready_hours from now, however old its event: the
    17 drafts approved in the four days to 2026-11-29 all expired within one to three hours with no one there to post."""
    hours = settings_store.get(s, "expiry").get("ready_hours", 0)
    if hours:
        s.execute(text("""UPDATE article SET expires_at = greatest(expires_at, now() + make_interval(hours => :h))
                          WHERE id = :a"""), {"h": int(hours), "a": article_id})


def expire_due(sf: sessionmaker, now: datetime) -> int:
    from nr.articles.stale import recover
    with sf() as s:
        recover(s, now)
        # drafts written before expiry existed get their shelf life from their event, once
        for aid, eid in s.execute(text(f"""SELECT id, news_event_id FROM article WHERE expires_at IS NULL
                                          AND status IN ({", ".join(f"'{x}'" for x in LIVE)}) LIMIT 500""")).all():
            s.execute(text("UPDATE article SET expires_at = :x WHERE id = :a"), {"x": expires_at(s, eid), "a": aid})
        gone = s.execute(text(f"""
            UPDATE article SET status = 'expired', updated_at = now(), claimed_by_token = NULL, claimed_at = NULL
            WHERE expires_at < :n AND status IN ({", ".join(f"'{x}'" for x in LIVE)}) AND deleted_at IS NULL
            RETURNING id, account_id"""), {"n": now}).mappings().all()
        for a in gone:
            s.execute(text("""UPDATE publication_plan SET status = 'cancelled', note = 'expired'
                              WHERE article_id = :a AND status IN ('planned', 'claimed')"""), {"a": a["id"]})
            audit.record(s, "article.expired", "article", a["id"], actor_kind="system", account_id=a["account_id"])
        # proposals nobody accepted in time are closed, so they stop asking for a decision
        for aid, eid in s.execute(text("""SELECT asg.id, asg.news_event_id FROM assignment asg
                                          WHERE asg.status = 'proposed' AND asg.source = 'eic_ai'""")).all():
            if (exp := expires_at(s, eid)) and exp < now:
                s.execute(text("UPDATE assignment SET status = 'cancelled' WHERE id = :i"), {"i": aid})
                audit.record(s, "assignment.expired", "assignment", aid, actor_kind="system")
        s.commit()
    return len(gone)

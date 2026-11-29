"""When an event's facts change materially: each unpublished draft's text is checked again on the new facts and carried
onto them when it still holds (an approved post stays ready); only a draft a figure of which no longer holds becomes
stale. Published posts that cited a changed fact are listed in a correction record for an editor to handle."""

import json

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

FINAL = ("published", "retracted", "killed")
CARRY = ("draft_ready", "in_review", "changes_requested", "approved", "stale")


def carry(s: Session, article_id: int) -> str | None:
    """The current text as a new version on the event's latest facts, the article keeping its status and shelf life.
    Returns why it does not hold any more (the article is then left stale), or None."""
    from nr.articles import versions
    a = s.execute(text("SELECT status, expires_at FROM article WHERE id = :a"), {"a": article_id}).mappings().one()
    v = versions.current_version(s, article_id)
    s.execute(text("UPDATE article SET status = 'stale' WHERE id = :a"), {"a": article_id})  # editable for the save
    out = versions.save_version(s, article_id, versions.Draft(
        body=v["body"], headline=v["headline"], alt_headlines=v["alt_headlines"], thread=v["thread"], angle=v["angle"],
        added_value=v["added_value"], difference_from_others=v["difference_from_others"],
        why_shareable=v["why_shareable"], risks=v["risks"], facts_used=v["facts_used"], why_now=v["why_now"],
        open_question=v["open_question"], lede_fact_ids=v["lede_fact_ids"], card_template=v["card_template"],
        style_key=v["style_key"], reply_text=v["reply_text"]),
        origin=v["origin"], user_id=v["author_user_id"], agent_key=v["agent_key"], prompt_ref=v["prompt_ref"],
        model=v["model"], make_current=True)
    bad = [f for f in out["guard"]["findings"] if f["severity"] == "fail"]
    if bad:
        return "; ".join(f"{f['code']} {f['text']}".strip() for f in bad[:4])
    s.execute(text("UPDATE article SET status = :st, expires_at = :x, stale_reason = NULL WHERE id = :a"),
              {"st": a["status"], "x": a["expires_at"], "a": article_id})
    return None


def on_new_packet(s: Session, event_id: int, old_packet_id: int | None, new_packet_id: int,
                  changed: list[str]) -> int | None:
    if old_packet_id is None:
        return None
    arts = s.execute(text("""
        SELECT a.id, a.status, a.deleted_at, v.fact_packet_id, v.facts_used FROM article a
        JOIN article_version v ON v.id = a.current_version_id WHERE a.news_event_id = :e"""), {"e": event_id}
    ).mappings().all()
    event_level = any(c.startswith("<") for c in changed)
    gate = s.execute(text("SELECT gate_status FROM fact_packet WHERE id = :p"), {"p": new_packet_id}).scalar()
    # what happened changed (the event itself), or the data can no longer be trusted: every draft goes to a person
    whole = "<event>" in changed or gate != "pass"
    stale, carried = [], []
    for a in arts:
        if a["status"] in FINAL or a["fact_packet_id"] == new_packet_id:
            continue
        why = f"facts changed: {', '.join(changed[:8])}"
        if not whole and a["status"] in CARRY and a["deleted_at"] is None:
            try:
                failed = carry(s, a["id"])
            except HTTPException as e:
                failed = str(e.detail)
            if failed is None:
                carried.append(a["id"])
                continue
            why = f"facts changed and the text no longer holds: {failed}"
        s.execute(text("""UPDATE article SET status = 'stale', updated_at = now(), stale_reason = :r WHERE id = :i"""),
                  {"i": a["id"], "r": why[:500]})
        stale.append({"article_id": a["id"], "cited_changed": sorted(set(a["facts_used"]) & set(changed))})
    pubs = s.execute(text("""
        SELECT pr.id, pr.account_id, v.facts_used FROM publication_record pr
        JOIN article_version v ON v.id = pr.article_version_id JOIN article a ON a.id = pr.article_id
        WHERE a.news_event_id = :e AND pr.status = 'published'"""), {"e": event_id}).mappings().all()
    affected_pubs = [{"publication_id": p["id"], "account_id": p["account_id"],
                      "cited_changed": sorted(set(p["facts_used"]) & set(changed))}
                     for p in pubs if event_level or set(p["facts_used"]) & set(changed)]
    if not stale and not affected_pubs:
        return None
    material = bool(affected_pubs) or event_level or any(a["cited_changed"] for a in stale)
    return s.execute(text("""
        INSERT INTO correction_record (news_event_id, old_fact_packet_id, new_fact_packet_id, material, changed_facts,
                                       affected)
        VALUES (:e, :o, :n, :m, CAST(:c AS jsonb), CAST(:a AS jsonb)) RETURNING id"""),
        {"e": event_id, "o": old_packet_id, "n": new_packet_id, "m": material, "c": json.dumps(changed),
         "a": json.dumps({"articles": stale, "carried": carried, "publications": affected_pubs})}).scalar_one()

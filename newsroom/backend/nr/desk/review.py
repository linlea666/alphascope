"""The AI desk reviewer: after a draft passes the claims guard, it reads it as a native reader and decides whether it
is ready (approve), worth one revision by the desk editor (revise), or a person's call (reject)."""

import json
from collections.abc import Callable
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

from nr import settings_store
from nr.ai.runner import call_json
from nr.ai.prompts_square import REVIEW_SQUARE_FOCUS
from nr.ai.schemas import ReviewOut
from nr.desk import examples
from nr.desk.assignment import SQUARES
from nr.jobs.queue import enqueue
from nr.publish import service as pub

MAX_ROUNDS = 2  # one automatic revision, then a person decides


def total_score(scores: dict) -> int:
    """The seven 1-5 scores as one 0-100 number: their mean times 20."""
    vals = [v for v in scores.values() if isinstance(v, int | float)]
    return round(sum(vals) / len(vals) * 20) if vals else 0


def passes_bar(s, verdict: str, scores: dict) -> bool:
    """review.auto_pass_score: a draft scored at or over the bar is ready even when the reviewer asked for a polish,
    unless it called the draft a reject or scored its risk under 3 (0 turns the bar off)."""
    bar = settings_store.get(s, "review").get("auto_pass_score", 0)
    return bool(bar) and verdict == "revise" and total_score(scores) >= bar and scores.get("risk", 0) >= 3


def review_version(sf: sessionmaker, version_id: int, now: datetime, job_id: int | None = None,
                   transport: Callable | None = None, score_only: bool = False) -> dict:
    """`score_only`: an experiment arm or any non-current version is scored and recorded, nothing else happens."""
    with sf() as s:
        v = s.execute(text("""
            SELECT v.id, v.article_id, v.headline, v.body, v.thread, v.reply_text, v.facts_used, v.style_key,
                   v.fact_packet_id, a.current_version_id, a.status, a.language, a.news_event_id, acc.handle,
                   (SELECT c.body = v.body AND c.thread IS NOT DISTINCT FROM v.thread FROM article_version c
                     WHERE c.id = a.current_version_id) AS same_text,
                   acc.display_name, acc.platform, asg.id AS assignment_id
            FROM article_version v JOIN article a ON a.id = v.article_id
            JOIN editorial_account acc ON acc.id = a.account_id JOIN assignment asg ON asg.id = a.assignment_id
            WHERE v.id = :v"""), {"v": version_id}).mappings().first()
        # a version carried onto newer facts keeps the text: its review still counts (nr/articles/stale.py)
        if v is None or (v["current_version_id"] != v["id"] and not v["same_text"] and not score_only):
            return {"skipped": "not the current version"}
        style = s.execute(text("""SELECT name, guide, structure FROM editorial_style WHERE key = :k
                                  ORDER BY version DESC LIMIT 1"""), {"k": v["style_key"]}).mappings().first()
        packet = s.execute(text("SELECT content FROM fact_packet WHERE id = :p"), {"p": v["fact_packet_id"]}).scalar()
        # every fact, not only the ones the draft lists: a writer may cite a fact it forgot to list, and the reviewer
        # must not call a number made up when it is in the packet (the guard has already matched every number)
        used = set(v["facts_used"] or [])
        facts = [{"id": f["id"], "says": (f["display"].get(v["language"]) or [None])[0], "cited": f["id"] in used}
                 for f in packet["facts"] if f["kind"] not in ("series", "chart")]
        persona = s.execute(text("SELECT name, tags, stage, prev_stage FROM trader_persona WHERE trader_key = :k"),
                            {"k": packet["subject"].get("trader_key")}).mappings().first()
        persona = {**dict(persona), "tags": [t["tag"] for t in persona["tags"]]} if persona else None
        # rounds since the reporter's latest draft: a rewrite from fresh facts gets its own revision round
        rounds = s.execute(text("""
            SELECT count(*) FROM article_review r JOIN article_version x ON x.id = r.article_version_id
            WHERE x.article_id = :a AND x.version_no >= coalesce((SELECT max(version_no) FROM article_version
              WHERE article_id = :a AND agent_key LIKE 'reporter%'), 0)"""), {"a": v["article_id"]}).scalar()
    out = call_json(sf, agent_key="reviewer", purpose="draft_review", schema=ReviewOut, semantic=None, now=now,
                    job_id=job_id, event_id=v["news_event_id"], article_id=v["article_id"], transport=transport,
                    inherit_models_from="reporter", language=v["language"],
                    task_vars={"account_handle": v["handle"], "account_name": v["display_name"],
                               "event_id": v["news_event_id"], "style_name": style["name"] if style else "default"},
                    data={"draft": {"headline": v["headline"], "body": v["body"], "thread": v["thread"],
                                    "reply": v["reply_text"]},
                          "style": dict(style) if style else None, "platform": v["platform"],
                          "facts": facts,
                          "facts_note": "All facts of the packet; 'cited' marks those the draft lists. Every number in "
                                        "the draft already matched one of these: do not call a number made up.",
                          **({"platform_focus": REVIEW_SQUARE_FOCUS, "persona": persona} if v["platform"] in SQUARES else {})})
    r: ReviewOut = out.parsed
    with sf() as s:
        rid = s.execute(text("""
            INSERT INTO article_review (article_version_id, verdict, scores, issues, summary, revision_note, ai_call_id, model)
            VALUES (:v, :d, CAST(:sc AS jsonb), CAST(:i AS jsonb), :sm, :rn, :c, :m) RETURNING id"""),
            {"v": version_id, "d": r.verdict, "sc": json.dumps(r.scores.model_dump()),
             "i": json.dumps([x.model_dump() for x in r.issues], ensure_ascii=False), "sm": r.summary,
             "rn": r.revision_note or "",
             "c": out.call_id, "m": out.model}).scalar_one()
        scores = r.scores.model_dump()
        result: dict = {"review_id": rid, "verdict": r.verdict, "total": total_score(scores)}
        if score_only:
            s.commit()
            return {**result, "score_only": True}
        if examples.from_review(s, version_id, r.verdict, scores):
            result["example_candidate"] = True
        over_bar = passes_bar(s, r.verdict, scores)
        if (r.verdict == "approve" or over_bar) and settings_store.get(s, "review")["ai_ready"]:
            result["held"] = pub.ai_approve(s, v["article_id"], rid)
            if over_bar:
                result["over_bar"] = True
        elif r.verdict == "revise" and rounds + 1 < MAX_ROUNDS:  # the desk editor gets one go with the notes
            result["revision_job"] = enqueue(s, "draft_generate", {
                "assignment_id": v["assignment_id"], "mode": "polish",
                "review_note": (r.revision_note or r.summary)[:1500],
                "review_issues": [x.model_dump() for x in r.issues]}, dedupe_key=f"revise:{version_id}", priority=45,
                now=now)
        s.commit()
    return result

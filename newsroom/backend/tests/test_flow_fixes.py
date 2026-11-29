"""Why posts never got out (2026-11-29): reviews over the pass mark go to ready, approved posts stay ready six hours,
drafts waiting for a person say so, and accounts write only in the styles they turned on."""

from fastapi.testclient import TestClient
from sqlalchemy import text

from nr import audit, settings_store
from nr.ai.prompts import DEFAULT_REPORTER
from nr.desk import assignment
from nr.desk.assignment import SQUARE_COLUMN_STYLE
from nr.desk.drafting import generate_draft
from nr.desk.review import total_score
from nr.styles import FITS, SQUARE_STYLES, X_STYLES, base_key, fits
from tests.fakes import WHALE, FakeFeed, FakeProvider, context, ev, position
from tests.helpers import NOW, newsroom
from tests.pipeline import pipeline
from tests.test_publish_center import drafted, first_review_job, review_out, run_jobs
from tests.test_writing_v3 import Writer


def test_the_total_is_the_mean_of_the_scores_times_twenty():
    assert total_score(review_out("revise")["scores"]) == 80
    assert total_score(review_out("revise", 2)["scores"]) == 74
    assert total_score({}) == 0


def test_a_revise_over_the_pass_mark_is_ready_at_once_and_stays_six_hours(sf):
    nr, eid, art = drafted(sf)
    with sf() as s:  # news seen long ago: its own shelf life is nearly over
        s.execute(text("UPDATE article SET expires_at = now() + interval '10 minutes' WHERE id = :a"), {"a": art})
        s.commit()
    first_review_job(sf, art)
    run_jobs(sf, FakeProvider(review_out("revise")))  # total 80
    with sf() as s:
        status, hours = s.execute(text("""SELECT status, extract(epoch FROM expires_at - now()) / 3600 FROM article
                                          WHERE id = :a"""), {"a": art}).one()
        versions = s.execute(text("SELECT count(*) FROM article_version WHERE article_id = :a"), {"a": art}).scalar()
    assert status == "approved" and versions == 1  # no paid polish round
    assert 5.9 < hours <= 6


def test_risk_under_three_or_the_mark_off_still_gets_the_editor_pass(sf):
    nr, eid, art = drafted(sf)
    first_review_job(sf, art)
    run_jobs(sf, FakeProvider(review_out("revise", 5, risk=2)), kinds=("draft_review",))  # total 82, risk 2
    with sf() as s:
        assert s.execute(text("SELECT status FROM article WHERE id = :a"), {"a": art}).scalar() == "draft_ready"
        assert s.execute(text("SELECT count(*) FROM job WHERE kind = 'draft_generate' AND status = 'queued'")).scalar() == 1


def test_a_pass_mark_of_zero_turns_it_off(sf):
    nr, eid, art = drafted(sf)
    with sf() as s:
        settings_store.put(s, "review", {"auto_pass_score": 0})
        s.commit()
    first_review_job(sf, art)
    run_jobs(sf, FakeProvider(review_out("revise")), kinds=("draft_review",))  # total 80
    with sf() as s:
        assert s.execute(text("SELECT status FROM article WHERE id = :a"), {"a": art}).scalar() == "draft_ready"


def test_drafts_waiting_for_a_person_leave_the_review_tab_and_missed_posts_are_counted(sf):
    from nr.db import get_session
    from nr.main import app
    from tests.test_api import login
    nr, eid, art = drafted(sf)
    with sf() as s:
        s.execute(text("UPDATE article SET expires_at = now() + interval '1 hour' WHERE id = :a"), {"a": art})
        s.commit()

    def override():
        with sf() as s:
            yield s

    def add_review(verdict):
        with sf() as s:
            vid = s.execute(text("SELECT current_version_id FROM article WHERE id = :a"), {"a": art}).scalar()
            s.execute(text("""INSERT INTO article_review (article_version_id, verdict, scores, summary)
                              VALUES (:v, :d, '{}', 'x')"""), {"v": vid, "d": verdict})
            s.commit()
    app.dependency_overrides[get_session] = override
    try:
        c = TestClient(app)
        h = login(c, "chief")
        add_review("revise")  # the editor's automatic pass is still to come
        assert c.get("/api/publish", params={"tab": "review"}, headers=h).json()["counts"]["attention"] == 0
        add_review("revise")  # round two still wants changes: a person decides
        d = c.get("/api/publish", params={"tab": "attention"}, headers=h).json()
        assert [x["id"] for x in d["cards"]] == [art] and d["cards"][0]["why"] == "ai_revise"
        assert d["counts"]["review"] == 0 and d["cards"][0]["seen_at"] is not None
        with sf() as s:  # it was approved, then ran out of time with nobody there
            audit.record(s, "article.approve", "article", art, actor_kind="ai")
            s.execute(text("UPDATE article SET status = 'expired', updated_at = now() WHERE id = :a"), {"a": art})
            s.commit()
        d = c.get("/api/publish", params={"tab": "missed"}, headers=h).json()
        assert d["counts"]["missed"] == 1 and [x["id"] for x in d["cards"]] == [art]
    finally:
        app.dependency_overrides.clear()


def test_with_every_style_on_each_default_still_fits():
    by_reporter = settings_store.DEFAULTS["styles"]["by_reporter"]
    for cls, reporter in DEFAULT_REPORTER.items():
        assert fits(base_key(by_reporter[reporter].replace("{language}", "zh")), "zh", cls, None, False), cls
    for col, key in SQUARE_COLUMN_STYLE.items():
        assert fits(base_key(key), "zh", f"column:{col}", col, False), col
    assert fits("square_star", "zh", "whale_open", None, True) and not fits("square_star", "en", "whale_open", None, True)
    assert set(X_STYLES + SQUARE_STYLES) == set(FITS)


def test_an_account_writes_only_in_its_enabled_styles(sf):
    nr = newsroom(sf)
    feed = FakeFeed()
    feed.events = [ev(1, "open", 0, 300, 100000, entry=98000)]
    feed.contexts[WHALE] = context(positions=[position(szi=300)])
    pipeline(sf, feed, NOW)
    with sf() as s:
        eid = s.execute(text("SELECT id FROM news_event")).scalar()
        s.execute(text("UPDATE news_event SET score = 99 WHERE id = :e"), {"e": eid})
        s.execute(text("UPDATE editorial_account SET enabled_styles = '{portfolio}' WHERE id = :a"), {"a": nr["zh"]})
        s.commit()
        ok, why = assignment.account_fits(s, nr["zh"], eid)
        assert not ok and "enabled styles" in why  # a book breakdown doesn't fit a single opening
        s.execute(text("UPDATE editorial_account SET enabled_styles = '{portfolio,degen,one_liner}' WHERE id = :a"),
                  {"a": nr["zh"]})
        s.commit()
        assert assignment.account_fits(s, nr["zh"], eid)[0]
        aid = assignment.create(s, eid, nr["zh"], source="trial", status="accepted", user_id=nr["chief"])
        art = assignment.accept(s, aid, nr["chief"])
        s.commit()
    writer = Writer("🚨 鲸鱼警报\n0xabab…ababab 的 $BTC 多单3000万美元\n在我们追踪的地址里排第2")
    generate_draft(sf, aid, NOW, transport=writer, prompt_version=3)
    with sf() as s:
        style = s.execute(text("SELECT style_key FROM article_version WHERE article_id = :a"), {"a": art}).scalar()
    # the reporter's whale alert is off: degen is the specific fit, ahead of the catch-all one-liner
    assert style == "zh_degen"


def test_an_account_turns_on_only_styles_for_its_language_and_platform():
    import pytest
    from pydantic import ValidationError

    from nr.api.admin import AccountIn
    base = {"handle": "a", "display_name": "A"}
    assert AccountIn(**base, language="en").enabled_styles == X_STYLES  # every X style has an English edition
    assert AccountIn(**base, language="zh", platform="okx_square").enabled_styles == SQUARE_STYLES
    with pytest.raises(ValidationError, match="square_story"):  # square styles are Chinese only, and not for X
        AccountIn(**base, language="en", enabled_styles=["whale_alert", "square_story"])
    with pytest.raises(ValidationError, match="whale_alert"):
        AccountIn(**base, language="zh", platform="okx_square", enabled_styles=["whale_alert"])
    with pytest.raises(ValidationError, match="no house style"):
        AccountIn(**base, language="en", platform="binance_square")

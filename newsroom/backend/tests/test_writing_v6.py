"""Writing v6 (2026-11-29): no sample notes or wallet counts, the trader's short address read as an address, a
liquidation line in the alert voices, the Clean alert style, styles taking turns and new versions seeded after
whatever exists."""

import hashlib

from sqlalchemy import text

from nr.ai import prompts_review, prompts_v4
from nr.desk.drafting import least_used
from nr.guard import numbers, phrases
from nr.seed import seed
from nr.styles import CLEAN, HOUSE_V3, fits, styles_for

KEY = "0x7c8" + "a" * 32 + "8e00b"
PACKET = {"event": {"class": "whale_open"}, "constraints": [],
          "subject": {"trader_ref": f"{KEY[:5]}…{KEY[-5:]}", "trader_key": KEY},
          "facts": [{"id": "position.notional_usd", "kind": "notional", "value": "11750000", "display": {}}]}


def test_a_shortened_address_is_never_read_as_a_number():
    assert KEY[-5:] == "8e00b"
    for written in ("0x7c...8e00b holds 201 $BTC", "0x7c8…8e00b holds", "0x7c8..8e00b"):
        assert not [f for f in numbers.check(written, PACKET["facts"], []) if f.text.startswith("8")]  # was "8 not in the facts"
        assert [f.code for f in phrases.check(written, PACKET, [])] == []  # it is the subject's address


def test_a_models_near_miss_address_is_written_the_house_way_and_a_wrong_one_is_stopped():
    assert phrases.fix_short_refs("0x7c...8e00b holds 201 $BTC", PACKET) == "0x7c8…8e00b holds 201 $BTC"
    assert phrases.fix_short_refs("0xabc…12345 holds", PACKET) == "0xabc…12345 holds"  # not ours: left for the guard
    found = phrases.check("0xabc…12345 holds 201 $BTC", PACKET, [])
    assert [f.code for f in found] == ["ADDRESS_MISMATCH"] and "0x7c8…8e00b" in found[0].detail
    # a column's facts may carry only short addresses: copying one is fine
    column = {"event": {"class": "column"}, "constraints": [], "facts": [
        {"id": "row.1.trader", "kind": "text", "value": "0x9ee…be185", "display": {}}]}
    assert phrases.check("0x9ee…be185 leads the board", column, []) == []


def test_prompts_v6_drop_the_wallet_count_and_ask_for_a_short_varied_scope():
    for old, _new in prompts_v4.V6_FIXES:  # every fix lands on the text it was written for
        assert any(old in prompts_v4._v5(system) for _k, _v, _l, system, _u in prompts_v4.SEEDS_V4), old[:40]
    texts = {(k, lang): system for k, lang, system, _u in prompts_v4.APPENDED}
    assert {k for k, _l in texts} >= {"reporter", "reporter_data", "editor_zh", "editor_en", "fact_checker"}
    for system in texts.values():
        assert "1.4 万" not in system and "14,000" not in system
    assert "监测范围内第 9 大" in texts[("reporter", "zh")] and "we're tracking" in texts[("reporter", "en")]
    assert "一个字符都不要改" in texts[("reporter", "zh")] and "character for character" in texts[("reporter", "en")]
    assert "不写样本说明" in texts[("reporter_data", "zh")]
    for _k, lang, system, _u in prompts_review.APPENDED_REVIEW:  # the reviewer no longer keeps the sample note
        assert ("样本说明：这是我们追踪的地址" not in system) if lang == "zh" else ("the sample note:" not in system)
        assert "免责句" in system if lang == "zh" else "disclaimer" in system


def test_styles_v3_and_clean_alert():
    by_key = {st["key"]: st for st in HOUSE_V3}
    assert "强平价 {强平价}" in by_key["zh_whale_alert"]["examples"][0] and "liq" in by_key["en_one_liner"]["examples"][1]
    for st in HOUSE_V3:
        assert not any("1.4" in e or "{地址数}" in e or "{N} wallets" in e for e in st.get("examples", [])), st["key"]
        if st["language"] == "zh":
            assert "北京时间" in st["forbidden"]
    assert by_key["zh_crowd"]["examples"][0] != by_key["zh_whale_alert"]["examples"][0]
    clean = CLEAN[0]
    assert clean["key"] == "en_clean_alert" and "Liquidation Price" in clean["examples"][0]
    assert "clean_alert" in styles_for("en", "x") and "clean_alert" not in styles_for("zh", "x")
    assert fits("clean_alert", "en", "whale_open", None, False) and not fits("clean_alert", "en", "whale_close", None, False)


def test_new_versions_seed_after_whatever_exists_and_only_once(sf):
    with sf() as s:
        seed(s)
        s.commit()
        latest = dict(s.execute(text("SELECT key, max(version) FROM editorial_style GROUP BY key")).all())
        assert latest["zh_whale_alert"] == 2 and latest["en_whale_alert"] == 3 and latest["en_clean_alert"] == 1
        reporter = s.execute(text("SELECT max(version) FROM prompt_template WHERE key = 'reporter'")).scalar()
        assert s.execute(text("SELECT count(*) FROM prompt_template WHERE key = 'reporter' AND version = :v"),
                         {"v": reporter}).scalar() == 2  # zh and en share the version
        before = s.execute(text("SELECT count(*) FROM prompt_template")).scalar()
        assert seed(s)["prompts"] == 0 and seed(s)["styles"] == 0  # once
        assert s.execute(text("SELECT count(*) FROM prompt_template")).scalar() == before
        # the prompt coach took the next number before the deploy: ours goes after it
        s.execute(text("DELETE FROM prompt_template WHERE key = 'reviewer' AND version = (SELECT max(version) FROM "
                       "prompt_template WHERE key = 'reviewer')"))
        top = s.execute(text("SELECT max(version) FROM prompt_template WHERE key = 'reviewer'")).scalar()
        s.execute(text("""INSERT INTO prompt_template (key, version, language, system_text, user_template, sha256, notes)
                          VALUES ('reviewer', :v, 'zh', 'coach draft', 'u', :h, 'coach')"""),
                  {"v": top + 1, "h": hashlib.sha256(b"coach draftu").hexdigest()})
        seed(s)
        langs = s.execute(text("SELECT language FROM prompt_template WHERE key = 'reviewer' AND version = :v ORDER BY 1"),
                          {"v": top + 2}).scalars().all()
        assert langs == ["en", "zh"]
        # a person's later edit in the studio stays: the deploy doesn't put the seed text back on top
        s.execute(text("""INSERT INTO editorial_style (key, version, language, name, guide, structure, forbidden, examples)
                          SELECT key, version + 1, language, name, 'edited by a person', structure, forbidden, examples
                          FROM editorial_style WHERE key = 'zh_crowd' ORDER BY version DESC LIMIT 1"""))
        seed(s)
        assert s.execute(text("SELECT guide FROM editorial_style WHERE key = 'zh_crowd' ORDER BY version DESC LIMIT 1"
                              )).scalar() == "edited by a person"


class _Used:
    """A session whose one query answers how often each style was used this week."""

    def __init__(self, used):
        self.used = used

    def execute(self, *_a, **_k):
        return self

    def all(self):
        return list(self.used.items())


def test_styles_take_turns_and_the_reporters_own_wins_a_tie():
    bases = ["whale_alert", "degen", "one_liner"]
    assert least_used(_Used({}), 1, "en", bases, prefer="en_degen") == "en_degen"
    assert least_used(_Used({"en_degen": 3, "en_whale_alert": 1}), 1, "en", bases, prefer="en_degen") == "en_one_liner"
    assert least_used(_Used({"en_degen": 1, "en_whale_alert": 1, "en_one_liner": 1}), 1, "en", bases) == "en_whale_alert"


def test_the_writer_never_sees_the_wallet_count_or_a_disclaimer_to_copy():
    from nr.desk.drafting import for_writer
    packet = {**PACKET, "constraints": [{"code": "OBSERVED_SAMPLE", "text": "Data covers AlphaScope's observed sample"},
                                        {"code": "NO_IDENTITY", "text": "unknown"}],
              "facts": [*PACKET["facts"], {"id": "crowd.sample_traders", "kind": "count", "value": 13989, "display": {}}]}
    p = for_writer(packet)
    assert "crowd.sample_traders" not in {f["id"] for f in p["facts"]}
    note = next(c["text"] for c in p["constraints"] if c["code"] == "OBSERVED_SAMPLE")
    assert "no note or disclaimer" in note and next(c for c in p["constraints"] if c["code"] == "NO_IDENTITY")["text"] == "unknown"


def test_a_sample_note_in_a_post_is_stopped_but_a_short_scope_and_a_side_count_are_not():
    stop = ["#9 largest $BTC long among ~14,000 wallets we track", "Sample, not the whole exchange",
            "我们追踪的约1.4万个活跃钱包里排第9", "这批样本能说他稀有", "这不能代表整个市场"]
    for t in stop:
        assert "SAMPLE_NOTE" in [f.code for f in phrases.check(t, PACKET, [])], t
    for t in ["监测范围内第9大BTC多单", "在我们追踪的巨鲸仓位里排第9", "同向多头1528个", "the #9 $BTC long we're tracking"]:
        assert "SAMPLE_NOTE" not in [f.code for f in phrases.check(t, PACKET, [])], t
    column = {**PACKET, "event": {"class": "column:research"}}  # a research column may discuss its sample
    assert phrases.check("样本里 40 个专家", column, []) == []


def test_a_closed_trade_gets_its_own_card():
    """A post about a cycle that has closed (a column's streak breaker) had no card at all (#181)."""
    from datetime import UTC, datetime
    from decimal import Decimal

    import cairosvg

    from nr.cards.render import render_svg
    from nr.cards.v2 import V2_BUILDERS, pick_card
    from nr.facts import fmt
    hours = fmt.duration(Decimal("42.9"))
    facts = [
        {"id": "trader", "kind": "text", "value": "frikendelbroodjes", "display": {"zh": ["frikendelbroodjes"], "en": ["frikendelbroodjes"]}},
        {"id": "streak.before", "kind": "count", "value": 10, "display": fmt.count(10)},
        {"id": "cycle.direction", "kind": "text", "value": "long", "display": {"zh": ["long"], "en": ["long"]}},
        {"id": "cycle.opened_at", "kind": "time", "value": "2026-11-27T14:54:13+00:00",
         "display": fmt.when(datetime(2026, 11, 27, 14, 54, tzinfo=UTC))},
        {"id": "cycle.closed_at", "kind": "time", "value": "2026-11-29T09:47:54+00:00",
         "display": fmt.when(datetime(2026, 11, 29, 9, 47, tzinfo=UTC))},
        {"id": "cycle.holding_hours", "kind": "duration", "value": "42.9", "display": hours[2]},
        {"id": "cycle.max_notional", "kind": "notional", "value": "890370", "display": fmt.usd(Decimal("890370"))},
        {"id": "cycle.net_realized_usd", "kind": "realized_pnl", "value": "-13166.58", "display": fmt.usd(Decimal("-13166.58"))},
        {"id": "cycle.entry_px", "kind": "price", "value": "59330.38", "display": fmt.price(Decimal("59330.38"))},
        {"id": "cycle.exit_px", "kind": "price", "value": "58488", "display": fmt.price(Decimal("58488"))}]
    packet = {"event": {"class": "column:streak_breaker", "coin": "BTC", "direction": None},
              "subject": {"trader_ref": "Streak breaker"}, "facts": facts, "constraints": []}
    assert pick_card(packet, []) == "cycle_card"
    for lang in ("zh", "en"):
        inputs = V2_BUILDERS["cycle_card"](packet, lang, "AlphaScope", "sans-serif")
        assert inputs["tone"] == "down" and inputs["subject"] == "frikendelbroodjes"
        svg = render_svg(inputs)
        assert "59,330" in svg and "58,488" in svg and ("平仓复盘" in svg if lang == "zh" else "Closed trade" in svg)
        assert cairosvg.svg2png(bytestring=svg.encode())[:4] == b"\x89PNG"


def test_just_now_is_written_and_a_post_that_waited_says_recently():
    """"刚刚" reads naturally (the user, 2026-11-29): offered for the first hours, held to 6 by the guard, and a post
    that waited longer says "最近" / "recently" instead of losing the word."""
    from datetime import UTC, datetime, timedelta

    from nr.facts.builder import recency
    from nr.guard.run import RECENT_HOURS
    from nr.publish.service import drop_recency
    seen = datetime(2026, 11, 29, 10, 0, tzinfo=UTC)
    assert recency(seen, seen + timedelta(hours=2))[1] == {"zh": ["刚刚"], "en": ["just now"]}
    assert recency(seen, seen + timedelta(hours=4))[1]["zh"] == ["过去几小时"]
    assert RECENT_HOURS == 6
    assert drop_recency("有人刚刚以 40 倍杠杆加仓了 448 万美元的 $BTC 多单") == "有人最近以 40 倍杠杆加仓了 448 万美元的 $BTC 多单"
    assert drop_recency("Just now a whale added $4.48M") == "Recently a whale added $4.48M"
    texts = {(k, lang): system for k, lang, system, _u in prompts_v4.APPENDED}
    assert "系统会把「刚刚」换成「最近」" in texts[("reporter", "zh")] and "recently" in texts[("reporter", "en")]
    assert "不写「刚刚」" not in texts[("reporter", "zh")]
    for st in HOUSE_V3:
        if st["language"] == "zh":
            assert "「刚刚」可以照常用" in st["guide"], st["key"]

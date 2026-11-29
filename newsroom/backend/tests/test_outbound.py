"""The outbound API: named tokens list ready posts, claim one, report back, fetch the card and send metrics."""

from sqlalchemy import text

from nr.publish import service as pub
from tests.test_api import client, login  # noqa: F401  (fixture)
from tests.test_publish_center import drafted


def ready(sf):
    nr, eid, art = drafted(sf)
    with sf() as s:
        pub.quick_approve(s, art, nr["chief"])
        s.execute(text("UPDATE article SET expires_at = now() + interval '1 hour' WHERE id = :a"), {"a": art})
        s.execute(text("UPDATE user_role SET role = 'admin' WHERE user_id = :u"), {"u": nr["chief"]})
        s.commit()
    return nr, art


def test_a_token_takes_a_post_reports_it_and_sends_metrics(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    raw = client.post("/api/api-tokens", json={"name": "my extension"}, headers=h).json()["token"]
    other = client.post("/api/api-tokens", json={"name": "rpa-1", "channel": "rpa"}, headers=h).json()["token"]
    bot, bot2 = {"Authorization": f"Bearer {raw}"}, {"Authorization": f"Bearer {other}"}
    assert client.get("/api/feed/ready", headers={"Authorization": "Bearer nope"}).status_code == 401
    posts = client.get("/api/feed/ready", params={"language": "zh"}, headers=bot).json()["posts"]
    assert [p["article_id"] for p in posts] == [art] and posts[0]["posts"][0].startswith("一个已验证")
    assert client.post(f"/api/feed/{art}/claim", headers=bot).status_code == 200
    assert client.post(f"/api/feed/{art}/claim", headers=bot2).status_code == 409  # taken
    assert client.get("/api/feed/ready", headers=bot2).json()["posts"] == []  # and hidden from the other client
    r = client.post(f"/api/feed/{art}/result", json={"ok": True}, headers=bot)
    assert r.status_code == 200, r.text
    pid = r.json()["publication_id"]
    with sf() as s:
        rec = s.execute(text("SELECT channel, api_token_id IS NOT NULL FROM publication_record WHERE id = :p"), {"p": pid}).one()
    assert rec == ("extension", True)
    assert client.post(f"/api/feed/publications/{pid}/metrics", json={"impressions": 1200, "likes": 31},
                       headers=bot).status_code == 200
    with sf() as s:
        assert s.execute(text("SELECT impressions, source FROM performance_snapshot")).one() == (1200, "api")


def test_a_failed_post_goes_back_and_disabled_or_scoped_tokens_are_refused(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    raw = client.post("/api/api-tokens", json={"name": "rpa", "channel": "rpa"}, headers=h).json()
    bot = {"Authorization": f"Bearer {raw['token']}"}
    client.post(f"/api/feed/{art}/claim", headers=bot)
    assert client.post(f"/api/feed/{art}/result", json={"ok": False, "error": "login wall"}, headers=bot).json()["requeued"]
    with sf() as s:
        assert s.execute(text("SELECT claimed_by_token FROM article WHERE id = :a"), {"a": art}).scalar() is None
    scoped = client.post("/api/api-tokens", json={"name": "en only", "account_ids": [nr["en"]]}, headers=h).json()["token"]
    assert client.post(f"/api/feed/{art}/claim", headers={"Authorization": f"Bearer {scoped}"}).status_code == 403
    client.post(f"/api/api-tokens/{raw['id']}/disable", headers=h)
    assert client.get("/api/feed/ready", headers=bot).status_code == 401
    with sf() as s:
        s.execute(text("UPDATE article SET status = 'expired' WHERE id = :a"), {"a": art})
        s.commit()
    fresh = client.post("/api/api-tokens", json={"name": "x"}, headers=h).json()["token"]
    assert client.get("/api/feed/ready", headers={"Authorization": f"Bearer {fresh}"}).json()["posts"] == []


def test_a_post_from_one_of_the_accounts_other_x_accounts_is_recorded(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "ext"}, headers=h).json()["token"]}
    with sf() as s:
        handle = s.execute(text("""SELECT acc.handle FROM article a JOIN editorial_account acc ON acc.id = a.account_id
                                   WHERE a.id = :a"""), {"a": art}).scalar()
    client.post(f"/api/feed/{art}/claim", headers=bot)
    url = "https://x.com/PerpSleuth/status/1860000000000000001"
    r = client.post(f"/api/feed/{art}/result", json={"ok": True, "x_url": url}, headers=bot)
    assert r.status_code == 422 and "@PerpSleuth" in r.json()["detail"] and f"@{handle}" in r.json()["detail"]
    with sf() as s:  # still the token's: the same result can be sent again once the account accepts the X account
        assert s.execute(text("SELECT status, claimed_by_token IS NOT NULL FROM article WHERE id = :a"), {"a": art}).one() \
            == ("approved", True)
        s.execute(text("UPDATE editorial_account SET post_handles = '{perpsleuth}' WHERE handle = :h"), {"h": handle})
        s.commit()
    posts = client.get("/api/feed/ready", params={"account": "PerpSleuth"}, headers=bot).json()["posts"]
    assert [p["account"]["post_handles"] for p in posts] == [["perpsleuth"]]
    r = client.post(f"/api/feed/{art}/result", json={"ok": True, "x_url": url}, headers=bot)
    assert r.status_code == 200, r.text
    with sf() as s:
        assert s.execute(text("SELECT x_post_id FROM publication_record")).scalar() == "1860000000000000001"


def test_other_x_accounts_are_handles():
    import pytest
    from pydantic import ValidationError

    from nr.api.admin import AccountIn
    a = AccountIn(handle="alphascope_global", display_name="G", language="en", post_handles=["@PerpSleuth", " ", "PerpSleuth"])
    assert a.post_handles == ["PerpSleuth"]
    with pytest.raises(ValidationError, match="not X handles"):
        AccountIn(handle="g", display_name="G", language="en", post_handles=["perp sleuth"])


def test_a_result_sent_twice_or_just_after_expiry_is_recorded_once(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "ext"}, headers=h).json()["token"]}
    client.post(f"/api/feed/{art}/claim", headers=bot)
    with sf() as s:  # it ran out of time while the extension was posting it
        s.execute(text("UPDATE article SET status = 'expired' WHERE id = :a"), {"a": art})
        s.commit()
    first = client.post(f"/api/feed/{art}/result", json={"ok": True}, headers=bot)
    assert first.status_code == 200, first.text
    again = client.post(f"/api/feed/{art}/result", json={"ok": True}, headers=bot).json()
    assert again["already"] and again["publication_id"] == first.json()["publication_id"]
    with sf() as s:
        assert s.execute(text("SELECT count(*) FROM publication_record")).scalar() == 1


def test_an_extension_waits_for_new_posts_and_reports_how_it_is(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "chrome"}, headers=h).json()["token"]}
    got = client.get("/api/feed/wait", params={"timeout": 0}, headers=bot).json()
    assert got["new"] == [art] and got["posts"][0]["account"]["long_posts"] in (True, False)
    assert client.get("/api/feed/wait", params={"timeout": 0, "known": str(art)}, headers=bot).json()["new"] == []
    r = client.post("/api/feed/heartbeat", json={"client": "chrome", "version": "0.2.0", "x_handle": "PerpSleuth",
                                                 "state": "idle", "posted_today": 2}, headers=bot)
    assert r.status_code == 200 and all({"handle", "post_handles", "status"} <= set(a) for a in r.json()["accounts"])
    tokens = client.get("/api/api-tokens", headers=h).json()
    assert tokens[0]["client_state"]["x_handle"] == "PerpSleuth" and tokens[0]["heartbeat_at"]
    assert client.get("/api/publish", headers=h).json()["robots"][0]["client_state"]["state"] == "idle"
    assert r.json()["others_ready"] == []  # a token for every account: nothing is someone else's
    # a token for the English account sees that the Chinese post waits for the other browser
    en = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "edge", "account_ids": [nr["en"]]},
                                                   headers=h).json()["token"]}
    with sf() as s:
        handle = s.execute(text("SELECT acc.handle FROM article a JOIN editorial_account acc ON acc.id = a.account_id "
                                "WHERE a.id = :a"), {"a": art}).scalar()
    beat = client.post("/api/feed/heartbeat", json={"state": "waiting"}, headers=en).json()
    assert beat["others_ready"] == [{"handle": handle, "n": 1}]
    robots = {r["name"]: r["waiting"] for r in client.get("/api/publish", headers=h).json()["robots"]}
    assert robots == {"chrome": 1, "edge": 0}  # an offline extension with posts waiting stands out in the center


def test_a_claim_is_refused_before_posting_and_a_claimed_post_is_recorded_after(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "edge"}, headers=h).json()["token"]}
    with sf() as s:
        s.execute(text("UPDATE editorial_account SET daily_post_budget = 0 WHERE id = (SELECT account_id FROM article WHERE id = :a)"),
                  {"a": art})
        s.commit()
    r = client.post(f"/api/feed/{art}/claim", headers=bot)
    assert r.status_code == 423 and "budget" in r.json()["detail"]
    with sf() as s:
        s.execute(text("UPDATE editorial_account SET daily_post_budget = 5 WHERE id = (SELECT account_id FROM article WHERE id = :a)"),
                  {"a": art})
        s.commit()
    assert client.post(f"/api/feed/{art}/claim", headers=bot).status_code == 200
    with sf() as s:  # the account is paused while the post goes out: what went out is still recorded
        s.execute(text("UPDATE editorial_account SET status = 'paused' WHERE id = (SELECT account_id FROM article WHERE id = :a)"),
                  {"a": art})
        s.commit()
    r = client.post(f"/api/feed/{art}/result", json={"ok": True}, headers=bot)
    assert r.status_code == 200, r.text


def test_a_card_shared_by_both_languages_is_served_to_either_scoped_token(client, sf, tmp_path):
    nr, art = ready(sf)
    h = login(client, "chief")
    with sf() as s:  # the same event's card, also used by an approved post for the other account
        eid, lang = s.execute(text("SELECT news_event_id, language FROM article WHERE id = :a"), {"a": art}).one()
        packet = s.execute(text("SELECT current_fact_packet_id FROM news_event WHERE id = :e"), {"e": eid}).scalar()
        png = tmp_path / "card.png"
        png.write_bytes(b"\x89PNG\r\n\x1a\n")
        mid = s.execute(text("""INSERT INTO media_asset (fact_packet_id, kind, template_key, template_version, language, brand,
                                                         data_hash, file_path, sha256)
                                VALUES (:p, 'card_png', 'x', 'v1', :l, 'default', repeat('0', 64), :f, repeat('0', 64))
                                RETURNING id"""), {"p": packet, "l": lang, "f": str(png)}).scalar()
        other = s.execute(text("""INSERT INTO article (news_event_id, account_id, language, status, assignment_id)
                                  SELECT news_event_id, :en, 'en', 'approved', assignment_id FROM article WHERE id = :a
                                  RETURNING account_id"""), {"en": nr["en"], "a": art}).scalar()
        s.commit()
    zh_acc = client.get("/api/feed/ready", headers={"Authorization": "Bearer " + client.post(
        "/api/api-tokens", json={"name": "all"}, headers=h).json()["token"]}).json()["posts"][0]["account"]["id"]
    for acc in (other, zh_acc):
        tok = client.post("/api/api-tokens", json={"name": f"only {acc}", "account_ids": [acc]}, headers=h).json()["token"]
        r = client.get(f"/api/feed/assets/{mid}", headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code == 200, (acc, r.text)


def _approved_text_becomes(sf, art, body):
    """What time does to an approved text: the words stay, what they claim stops holding."""
    with sf() as s:
        cols = [c for c in s.execute(text("""SELECT column_name FROM information_schema.columns
                                             WHERE table_name = 'article_version' ORDER BY ordinal_position""")).scalars()
                if c not in ("id", "body", "version_no", "created_at")]
        vid = s.execute(text(f"""INSERT INTO article_version ({", ".join(cols)}, body, version_no)
                                 SELECT {", ".join(cols)}, :b, version_no + 1 FROM article_version
                                 WHERE id = (SELECT current_version_id FROM article WHERE id = :a) RETURNING id"""),
                        {"b": body, "a": art}).scalar_one()
        s.execute(text("UPDATE article SET current_version_id = :v WHERE id = :a"), {"v": vid, "a": art})
        s.commit()


def test_a_stale_just_now_becomes_recently_before_posting_and_other_failures_go_to_a_person(client, sf):
    from tests.test_publish_center import ZH
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "edge"}, headers=h).json()["token"]}
    _approved_text_becomes(sf, art, "刚刚，" + ZH)  # no recent observation in these facts: "刚刚" no longer holds
    r = client.post(f"/api/feed/{art}/claim", headers=bot)
    assert r.status_code == 200, r.text
    assert r.json()["post"]["posts"][0] == "最近，" + ZH  # past its hours, "刚刚" says "最近" and the sentence stays whole
    with sf() as s:
        assert s.execute(text("SELECT status FROM article WHERE id = :a"), {"a": art}).scalar() == "approved"
        assert s.execute(text("SELECT count(*) FROM audit_log WHERE action = 'article.recency_dropped'")).scalar() == 1
    _approved_text_becomes(sf, art, ZH + "稳赚")  # a wording the guard stops: no robot posts it
    assert client.post(f"/api/feed/{art}/claim", headers=bot).status_code == 409
    with sf() as s:
        status, why = s.execute(text("SELECT status, stale_reason FROM article WHERE id = :a"), {"a": art}).one()
    assert status == "stale" and "ADVICE_OR_GUARANTEE" in why


def test_a_post_a_robot_took_is_recorded_even_if_its_text_no_longer_holds(client, sf):
    from tests.test_publish_center import ZH
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "edge"}, headers=h).json()["token"]}
    assert client.post(f"/api/feed/{art}/claim", headers=bot).status_code == 200
    _approved_text_becomes(sf, art, "刚刚，" + ZH)  # it went out, and only then stopped holding
    r = client.post(f"/api/feed/{art}/result", json={"ok": True, "x_url": "https://x.com/alphascope_cn/status/1860000000000000077"},
                    headers=bot)
    assert r.status_code == 200, r.text
    assert r.json()["guard"] == "fail"  # recorded, with what the check says now
    with sf() as s:
        assert s.execute(text("SELECT status FROM article WHERE id = :a"), {"a": art}).scalar() == "published"


def test_a_robot_sends_its_log_of_a_post_and_editors_can_read_it(client, sf):
    nr, art = ready(sf)
    h = login(client, "chief")
    bot = {"Authorization": "Bearer " + client.post("/api/api-tokens", json={"name": "edge"}, headers=h).json()["token"]}
    steps = [{"t": 0, "s": "领取", "d": "成功"}, {"t": 5200, "s": "找到发帖框", "d": "编辑框 #0（textarea）"},
             {"t": 9100, "s": "评论没发出", "d": "等待超时" + "x" * 1990}]
    r = client.post(f"/api/feed/{art}/trace", json={"outcome": "published_with_gaps", "client": "edge", "version": "0.4.0",
                                                    "ui": "redesigned", "meta": {"mode": "全自动"}, "steps": steps}, headers=bot)
    assert r.status_code == 200, r.text
    got = client.get(f"/api/articles/{art}/traces", headers=h).json()
    assert got[0]["outcome"] == "published_with_gaps" and got[0]["ui"] == "redesigned" and got[0]["token"] == "edge"
    assert [x["s"] for x in got[0]["steps"]] == ["领取", "找到发帖框", "评论没发出"]
    too_long = [{"t": 0, "s": "x" * 201}]
    assert client.post(f"/api/feed/{art}/trace", json={"outcome": "x", "steps": too_long}, headers=bot).status_code == 422
    scoped = client.post("/api/api-tokens", json={"name": "en only", "account_ids": [nr["en"]]}, headers=h).json()["token"]
    assert client.post(f"/api/feed/{art}/trace", json={"outcome": "x"},
                       headers={"Authorization": f"Bearer {scoped}"}).status_code == 403

"""Editable settings in system_setting: detection thresholds, AI budgets, the emergency stop. Values are JSON merged
over these defaults, so a new default applies until someone overrides it."""

import json

from sqlalchemy import text
from sqlalchemy.orm import Session

from nr.crypto import decrypt, encrypt

DEFAULTS: dict[str, dict] = {
    # detection rules d1 (docs/05-detection-rules.md); USD thresholds per venue
    "detect": {
        "open_usd": {"hyperliquid": 1_000_000, "okx": 300_000},
        "add_usd": {"hyperliquid": 1_000_000, "okx": 300_000},
        "close_usd": {"hyperliquid": 1_000_000, "okx": 300_000},
        "underwater_add_usd": 500_000, "liq_usd": 250_000, "notable_usd": 250_000,
        "tiers_usd": [1_000_000, 5_000_000, 10_000_000, 25_000_000, 50_000_000, 100_000_000],
        "near_liq_min_usd": 1_000_000, "near_liq_bands": [0.03, 0.015, 0.005],
        "candidate_score": 30, "auto_eic_score": 50, "refresh_hours": 48,
        # older observations still build position state but are no longer news (e.g. the first full sync)
        "max_event_age_hours": 6,
    },
    # star traders (docs/16): every move from this size on is news, written by the star reporter for the square of
    # the star's venue; moves within merge_minutes of the last piece on the same star wait for that one
    "stars": {"min_notional_usd": 10_000, "merge_minutes": 30},
    # the squares (OKX / Binance Square, docs/16): a board figure needs this much in the account to be headline
    # material (tiny accounts make absurd returns), and a closed result this big is news on its own
    "squares": {"min_asset_usd": 3_000, "min_pnl_usd": 5_000, "big_result_usd": 50_000, "fall_off_peak": 0.4,
                "board_top": 5},
    "gate": {"max_backlog": 5000, "max_sync_age_minutes": 10, "max_health_age_minutes": 10},
    "budgets": {"global_daily_usd": 5.0, "agent_daily_usd": {"eic": 2.0, "reporter": 3.0}},
    "emergency_stop": {"active": False, "reason": "", "since": None},
    "ai": {"enabled": True, "auto_eic": True},
    # four_eyes: the author of the current version may not approve it (turn on once there is more than one editor)
    # ai_ready: a draft the AI desk reviewer approves goes straight to ready-to-post (a person can still pull it)
    # auto_pass_score: a draft whose review totals this much (0-100, the mean of the seven scores x 20) is ready too,
    # even if the reviewer wanted a polish; not a reject, not with risk under 3; 0 turns it off
    # fix_attempts: how many times the AI fact checker may rewrite a draft the guard stopped before a person is needed
    "review": {"four_eyes": False, "ai_ready": True, "auto_pass_score": 75, "fix_attempts": 2},
    "columns": {"disabled": []},
    # how long a draft stays worth posting after the move was seen, per event class (hours)
    "expiry": {"hours": {"near_liquidation": 1, "liquidation": 1, "whale_open": 3, "whale_add": 3, "flip": 3,
                         "underwater_add": 3, "notable_trader_move": 3, "whale_close": 6},
               "default_hours": 3, "column_hours": 24,
               # once approved, a draft stays on the ready list at least this long, however old its news
               "ready_hours": 6,
               # once written, a draft has at least this long to be reviewed and approved (from its first version)
               "draft_hours": 6,
               # market-driven figures (mark, paper P&L, distance to liquidation, balance) may be this much older than
               # the latest facts and still stand, as the snapshot the text was written from
               "snapshot_hours": 6},
    # the language of everything written for the desk rather than for readers (EIC notes, a draft's angle and why-now)
    # auto_accept: the AI editor-in-chief's proposals at or above auto_min_priority are accepted and drafted without
    # waiting for a person (each draft is still fact-checked and reviewed); off by default because it spends on AI
    "desk": {"language": "zh", "auto_accept": False, "auto_min_priority": "p1"},
    # house style per reporter role ({language} becomes zh / en); an assignment's own style still wins
    "styles": {"by_reporter": {"reporter_breaking": "{language}_whale_alert", "reporter_derivatives": "{language}_degen",
                               "reporter_investigator": "{language}_dossier", "reporter_data": "{language}_crowd",
                               "reporter_star": "zh_square_star", "reporter_square": "zh_square_story",
                               "reporter_historian": "{language}_outcome", "reporter": "{language}_one_liner"}},
    # per publishing platform: length limit (X counts CJK double and links as 23) and the hosts a post URL may use.
    # OKX Square publishes no official limit we could find: 1000 characters is a conservative default to adjust.
    "platforms": {"x": {"limit": 280, "weighted": True, "hosts": ["x.com", "twitter.com"]},
                  "okx_square": {"limit": 1000, "weighted": False, "hosts": ["okx.com", "www.okx.com"]},
                  "binance_square": {"limit": 1000, "weighted": False, "hosts": ["binance.com", "www.binance.com"]}},
    "guard": {"allow_numbers": ["24h", "7d", "30d", "90d", "24小时", "7天", "30天", "90天", "24 hours", "24-hour", "24 hrs"],
              "duplicate_block": 0.45, "duplicate_warn": 0.30, "duplicate_hours": 72},
}


def get(s: Session, key: str) -> dict:
    row = s.execute(text("SELECT value FROM system_setting WHERE key = :k"), {"k": key}).scalar()
    return {**DEFAULTS.get(key, {}), **(row or {})}


def put(s: Session, key: str, value: dict, user_id: int | None = None) -> dict:
    merged = {**get(s, key), **value}
    s.execute(text("""
        INSERT INTO system_setting (key, value, updated_at, updated_by) VALUES (:k, CAST(:v AS jsonb), now(), :u)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by"""),
        {"k": key, "v": json.dumps(merged), "u": user_id})
    return merged


def emergency_stopped(s: Session) -> bool:
    return bool(get(s, "emergency_stop").get("active"))


def put_secret(s: Session, key: str, secret: str) -> None:
    s.execute(text("""
        INSERT INTO system_setting (key, secret, updated_at) VALUES (:k, :s, now())
        ON CONFLICT (key) DO UPDATE SET secret = EXCLUDED.secret, updated_at = now()"""),
        {"k": key, "s": encrypt(secret)})


def get_secret(s: Session, key: str) -> str | None:
    token = s.execute(text("SELECT secret FROM system_setting WHERE key = :k"), {"k": key}).scalar()
    return decrypt(token) if token else None

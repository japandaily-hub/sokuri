"""運営アラートの発報状態の永続化（再起動をまたぐ復旧通知）と抑制件数の回帰テスト。

「再起動」は ``alerts.reset_state_for_tests()``（メモリの初期化）＋ ``enable_persistence()`` で表す。
"""
from __future__ import annotations

import asyncio
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, text

from app.config import get_settings
from app.core import alert_middleware
from app.db.models.alert_state import AlertState
from app.services import alerts

_APP_DIR = Path(__file__).resolve().parents[1] / "app"


@pytest.fixture(autouse=True)
def sent(monkeypatch: pytest.MonkeyPatch):
    """Webhook だけを有効にし、送った本文を記録する。"""
    alerts.reset_state_for_tests()
    texts: list[str] = []

    async def fake_webhook(body: str) -> bool:
        texts.append(body)
        return True

    monkeypatch.setattr(alerts, "_send_webhook", fake_webhook)
    settings = get_settings()
    monkeypatch.setattr(settings, "alert_cooldown_seconds", 600)
    monkeypatch.setattr(settings, "alert_5xx_window_seconds", 300)
    yield texts
    alerts.reset_state_for_tests()


async def _drain() -> None:
    while alerts._inflight_tasks:
        await asyncio.gather(*list(alerts._inflight_tasks), return_exceptions=True)


async def _restart() -> None:
    await _drain()
    alerts.reset_state_for_tests()
    alerts.enable_persistence()
    await _drain()


async def _rows(db_session) -> dict[str, int]:
    await _drain()
    result = await db_session.execute(select(AlertState.key, AlertState.suppressed_count))
    rows = {r[0]: r[1] for r in result.all()}
    await db_session.commit()
    return rows


async def _raise(key: str = "reminder_dispatch_failed") -> bool:
    return await alerts.send_alert("障害", "本文", severity="warning", key=key)


async def test_recovery_is_sent_after_restart_exactly_once(db_session, sent):
    alerts.enable_persistence()
    await _raise()
    assert await _rows(db_session) == {"reminder_dispatch_failed": 0}

    await _restart()
    assert alerts.is_active("reminder_dispatch_failed")
    assert await alerts.resolve_alert("reminder_dispatch_failed", "復旧", "本文") is True
    assert "Recovered" in sent[-1]
    assert await _rows(db_session) == {}

    await _restart()
    assert await alerts.resolve_alert("reminder_dispatch_failed", "復旧", "本文") is False
    assert len(sent) == 2


async def test_resolve_waits_for_restore(db_session, sent):
    alerts.enable_persistence()
    await _raise("admin_audit_failed")
    await _drain()
    alerts.reset_state_for_tests()
    alerts.enable_persistence()  # 復元の完了を待たずに復旧を呼ぶ
    assert await alerts.resolve_alert("admin_audit_failed", "復旧", "本文") is True


async def test_suppressed_count_is_reported_and_survives_restart(db_session, sent):
    alerts.enable_persistence()
    await _raise()
    assert await _raise() is False
    assert await _raise() is False
    assert await _rows(db_session) == {"reminder_dispatch_failed": 2}

    await _restart()
    await _raise()  # 再起動でクールダウンは消えるので送られる
    assert "この間に 2 件" in sent[-1]
    assert await _rows(db_session) == {"reminder_dispatch_failed": 0}


async def test_suppressed_count_is_in_recovery_and_not_repeated(sent):
    await _raise("k")
    await _raise("k")
    await alerts.resolve_alert("k", "復旧", "本文")
    assert "この間に 1 件" in sent[-1]
    await _raise("other")
    assert "この間に" not in sent[-1]


async def test_new_failure_lets_next_recovery_through_cooldown(monkeypatch, sent):
    clock = {"now": 1000.0}
    monkeypatch.setattr(alerts.time, "monotonic", lambda: clock["now"])
    await _raise("k")
    clock["now"] += 590
    await alerts.resolve_alert("k", "復旧", "本文")
    clock["now"] += 20
    await _raise("k")
    await alerts.resolve_alert("k", "復旧", "本文")
    assert len(sent) == 4


async def test_undelivered_recovery_stays_pending(db_session, monkeypatch, sent):
    alerts.enable_persistence()
    await _raise()

    async def down(body: str) -> bool:
        return False

    with monkeypatch.context() as m:
        m.setattr(alerts, "_send_webhook", down)
        await alerts.resolve_alert("reminder_dispatch_failed", "復旧", "本文")
    assert await _rows(db_session) == {"reminder_dispatch_failed": 0}
    assert alerts.is_active("reminder_dispatch_failed")


async def test_keys_without_recovery_are_not_stored(db_session, sent):
    alerts.enable_persistence()
    await _raise("unhandled:GET /x")
    assert await _rows(db_session) == {}


async def test_expired_state_is_dropped_on_restore(db_session, sent):
    old = datetime.now(timezone.utc) - timedelta(days=8)
    db_session.add(AlertState(key="reminder_dispatch_failed", last_seen_at=old))
    await db_session.commit()
    await _restart()
    assert not alerts.is_active("reminder_dispatch_failed")
    assert await _rows(db_session) == {}


async def test_alert_is_sent_without_table_and_restore_retries(db_engine, db_session, sent):
    async with db_engine.begin() as conn:
        await conn.execute(text("DROP TABLE alert_states"))
    alerts.enable_persistence()
    assert await _raise() is True
    await _drain()
    assert await alerts.resolve_alert("reminder_dispatch_failed", "復旧", "本文") is True
    await _drain()
    assert len(sent) == 2
    assert not alerts._persist.restored

    async with db_engine.begin() as conn:
        await conn.run_sync(AlertState.__table__.create)
    alerts._persist.next_restore_at = 0.0
    alerts.is_active("5xx-burst")
    await _drain()
    assert alerts._persist.restored


async def test_hanging_db_does_not_delay_sending(monkeypatch, sent):
    async def hang(*args, **kwargs):
        await asyncio.sleep(3600)

    monkeypatch.setattr(alerts, "_load_states", hang)
    monkeypatch.setattr(alerts, "_write_state", hang)
    monkeypatch.setattr(alerts, "_DB_TIMEOUT_SECONDS", 0.2)
    alerts.enable_persistence()
    assert await asyncio.wait_for(_raise("5xx-burst"), 0.1) is True
    assert await asyncio.wait_for(alerts.resolve_alert("5xx-burst", "復旧", "本文"), 1) is True
    await _drain()
    assert len(sent) == 2


async def test_broken_session_factory_never_blocks_alerts(monkeypatch, sent):
    def broken():
        raise OSError("db down")

    monkeypatch.setattr("app.db.session.get_background_session_factory", broken)
    alerts.enable_persistence()
    assert await _raise() is True
    await _drain()
    assert await alerts.resolve_alert("reminder_dispatch_failed", "復旧", "本文") is True
    assert len(sent) == 2


async def test_middleware_recovers_burst_raised_before_restart(db_session, monkeypatch, sent):
    alerts.enable_persistence()
    await alerts.send_alert("急増", "本文", key="5xx-burst")
    await _restart()

    clock = {"now": 1000.0}
    monkeypatch.setattr(alert_middleware, "_now", lambda: clock["now"])
    app = FastAPI()

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"ok": "1"}

    app.add_middleware(alert_middleware.ServerErrorAlertMiddleware)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        await client.get("/health")
        await _drain()
        assert len(sent) == 1  # 起動から window 秒たつまでは復旧扱いにしない
        clock["now"] += 301
        await client.get("/health")
        await _drain()
        await client.get("/health")
        await _drain()
    assert len(sent) == 2 and "Recovered" in sent[-1]
    assert await _rows(db_session) == {}


def test_every_resolved_key_is_persisted():
    """``resolve_alert`` に渡す固定 key が RECOVERABLE_KEYS に揃っていること。"""
    pattern = re.compile(r"resolve_alert\(\s*(\"[^\"]+\"|_?[A-Za-z_]+)\s*,")
    found: set[str] = set()
    for path in _APP_DIR.rglob("*.py"):
        source = path.read_text(encoding="utf-8")
        for arg in pattern.findall(source):
            if arg.startswith('"'):
                found.add(arg.strip('"'))
                continue
            constant = re.search(rf"^{arg} = \"([^\"]+)\"", source, re.MULTILINE)
            if constant:
                found.add(constant.group(1))
    assert found == set(alerts.RECOVERABLE_KEYS)


async def test_reminder_loop_success_resolves_loop_failure(monkeypatch: pytest.MonkeyPatch):
    """定期処理の失敗を知らせた後、次に最後まで回った周で復旧通知を頼むこと。"""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from app import main as main_module

    resolve = AsyncMock(return_value=True)
    monkeypatch.setattr(main_module.alerts, "resolve_alert", resolve)
    monkeypatch.setattr(main_module.alerts, "restore_state", AsyncMock())
    session_factory = MagicMock()
    session_factory.return_value.__aenter__ = AsyncMock()
    session_factory.return_value.__aexit__ = AsyncMock(return_value=False)
    monkeypatch.setattr(main_module, "get_background_session_factory", lambda: session_factory)
    totals = dict.fromkeys(("overdue", "no_bid", "bids_pending", "undelivered", "unreachable"), 0)
    monkeypatch.setattr(
        main_module, "run_reminders", AsyncMock(side_effect=[RuntimeError("boom"), totals])
    )
    monkeypatch.setattr(main_module.alerts, "send_alert", AsyncMock(return_value=True))
    rounds: list[int] = []

    async def _sleep(_seconds: float) -> None:
        rounds.append(resolve.await_count)
        await asyncio.sleep(0)
        if len(rounds) == 2:
            raise asyncio.CancelledError

    monkeypatch.setattr(
        main_module,
        "asyncio",
        SimpleNamespace(sleep=_sleep, CancelledError=asyncio.CancelledError),
    )
    with pytest.raises(asyncio.CancelledError):
        await main_module._run_reminder_loop(SimpleNamespace(reminder_interval_seconds=1))

    assert [call.args[0] for call in resolve.call_args_list] == ["reminders_loop_failed"]

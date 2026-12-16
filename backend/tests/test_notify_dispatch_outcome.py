"""notify_dispatch.DispatchOutcome の契約テスト（三値の成否判定 delivered/failed/skipped）。

真因整理:
``_best_effort`` は dispatch_* 内の例外を握り潰して再送出しないため、reminders.py の
アラート分岐へ例外は届かない。さらに line_notify.push_* / notify.send_* は**内部で
すでに全例外を捕捉し bool/None を返す**設計のため、本番の最頻失敗モードは例外では
なく「黙った False」である。したがって bool ではなく :data:`DispatchOutcome`
（delivered/failed/skipped）で成否を明示する。

**新しいテストルール**: ここでは notify_dispatch.dispatch_* そのものを patch しない。
patch する境界は外部 HTTP 呼び出しの直前 ``line_notify.push_*`` / ``notify.send_*``
に限定する（dispatch_* を直接 patch すると ``_best_effort`` のラップより外側で
差し替わり、DispatchOutcome の分岐そのものを検証できなくなる＝過去の偽陰性の原因）。
"""

from __future__ import annotations

import asyncio
import inspect
from typing import Awaitable, Callable
from unittest.mock import AsyncMock

import pytest

from app.services import notify_dispatch, reminders
from app.services.notify_dispatch import DELIVERED, FAILED, OPTED_OUT, SKIPPED, DispatchOutcome

#: 実メール（is_placeholder_email が False になる通常のメールアドレス）。
_REAL_EMAIL = "user@example.com"
#: LINE専用ユーザーの仮メール（notify.is_placeholder_email が True になる）。
_PLACEHOLDER_EMAIL = "line-U123@line.katazuke.internal"


class _ReminderCase:
    """3種のリマインド dispatch を横展開するためのテーブル定義。"""

    def __init__(
        self,
        name: str,
        dispatch: Callable[..., Awaitable[DispatchOutcome]],
        push_path: str,
        send_path: str,
        build_args: Callable[[str | None, str | None], tuple[object, ...]],
    ) -> None:
        self.name = name
        self.dispatch = dispatch
        self.push_path = push_path
        self.send_path = send_path
        self.build_args = build_args

    def __repr__(self) -> str:  # pytest の parametrize ID を読みやすくする
        return self.name


_REMINDER_CASES = [
    _ReminderCase(
        "dispatch_visit_overdue",
        notify_dispatch.dispatch_visit_overdue,
        "app.services.line_notify.push_visit_overdue",
        "app.services.notify.send_visit_overdue",
        lambda line_user_id, email: (line_user_id, email, "txn-1", "user"),
    ),
    _ReminderCase(
        "dispatch_no_bid_reminder",
        notify_dispatch.dispatch_no_bid_reminder,
        "app.services.line_notify.push_no_bid_reminder",
        "app.services.notify.send_no_bid_reminder",
        lambda line_user_id, email: (line_user_id, email, "case-1"),
    ),
    _ReminderCase(
        "dispatch_bids_pending_reminder",
        notify_dispatch.dispatch_bids_pending_reminder,
        "app.services.line_notify.push_bids_pending_reminder",
        "app.services.notify.send_bids_pending_reminder",
        lambda line_user_id, email: (line_user_id, email, "case-1"),
    ),
]


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
async def test_line_success_returns_delivered_and_skips_mail(case: _ReminderCase, monkeypatch):
    push_mock = AsyncMock(return_value=True)
    send_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(case.push_path, push_mock)
    monkeypatch.setattr(case.send_path, send_mock)

    outcome = await case.dispatch(*case.build_args("U123", _REAL_EMAIL))

    assert outcome == DELIVERED
    push_mock.assert_called_once()
    send_mock.assert_not_called()


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
async def test_line_failure_then_mail_success_returns_delivered(
    case: _ReminderCase, monkeypatch
):
    push_mock = AsyncMock(return_value=False)
    send_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(case.push_path, push_mock)
    monkeypatch.setattr(case.send_path, send_mock)

    outcome = await case.dispatch(*case.build_args("U123", _REAL_EMAIL))

    assert outcome == DELIVERED
    push_mock.assert_called_once()
    send_mock.assert_called_once()


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
async def test_line_false_then_mail_false_without_exception_returns_failed(
    case: _ReminderCase, monkeypatch
):
    """本件の核心シナリオ: 例外は一切発生しないが、LINE・メールとも黙って False。"""
    push_mock = AsyncMock(return_value=False)
    send_mock = AsyncMock(return_value=False)
    monkeypatch.setattr(case.push_path, push_mock)
    monkeypatch.setattr(case.send_path, send_mock)

    outcome = await case.dispatch(*case.build_args("U123", _REAL_EMAIL))

    assert outcome == FAILED
    push_mock.assert_called_once()
    send_mock.assert_called_once()


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
@pytest.mark.parametrize("unreachable_email", [None, _PLACEHOLDER_EMAIL], ids=["none", "placeholder"])
async def test_line_false_then_mail_not_attempted_returns_failed(
    case: _ReminderCase, unreachable_email: str | None, monkeypatch
):
    """LINEは試行済みで失敗・メールは試行対象外（仮メール/None）→ 試行した以上 failed。"""
    push_mock = AsyncMock(return_value=False)
    send_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(case.push_path, push_mock)
    monkeypatch.setattr(case.send_path, send_mock)

    outcome = await case.dispatch(*case.build_args("U123", unreachable_email))

    assert outcome == FAILED
    push_mock.assert_called_once()
    send_mock.assert_not_called()


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
@pytest.mark.parametrize("unreachable_email", [None, _PLACEHOLDER_EMAIL], ids=["none", "placeholder"])
async def test_no_line_and_no_mail_target_returns_skipped(
    case: _ReminderCase, unreachable_email: str | None, monkeypatch
):
    push_mock = AsyncMock(return_value=True)
    send_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(case.push_path, push_mock)
    monkeypatch.setattr(case.send_path, send_mock)

    outcome = await case.dispatch(*case.build_args(None, unreachable_email))

    assert outcome == SKIPPED
    push_mock.assert_not_called()
    send_mock.assert_not_called()


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
async def test_push_exception_does_not_propagate_and_is_failed(case: _ReminderCase, monkeypatch):
    """line_notify.push_* 自体が想定外の例外を投げても、外へ漏れず failed に畳まれる。"""
    push_mock = AsyncMock(side_effect=RuntimeError("boom"))
    monkeypatch.setattr(case.push_path, push_mock)

    outcome = await case.dispatch(*case.build_args("U123", _REAL_EMAIL))

    assert outcome == FAILED


@pytest.mark.parametrize("case", _REMINDER_CASES, ids=repr)
async def test_send_exception_does_not_propagate_and_is_failed(case: _ReminderCase, monkeypatch):
    """notify.send_* 自体が想定外の例外を投げても、外へ漏れず failed に畳まれる。"""
    push_mock = AsyncMock(return_value=False)
    send_mock = AsyncMock(side_effect=RuntimeError("boom"))
    monkeypatch.setattr(case.push_path, push_mock)
    monkeypatch.setattr(case.send_path, send_mock)

    outcome = await case.dispatch(*case.build_args("U123", _REAL_EMAIL))

    assert outcome == FAILED


# ──────────────────────── dispatch_bank_account_changed（両送り型） ────────────────────────


async def test_bank_account_changed_line_success_mail_failure_is_delivered_and_mail_attempted(
    monkeypatch,
):
    """フォールバックではなく両方へ必ず試行する（早期returnで送信をスキップしないことの回帰防止）。"""
    push_mock = AsyncMock(return_value=True)
    send_mock = AsyncMock(return_value=False)
    monkeypatch.setattr("app.services.line_notify.push_bank_account_changed", push_mock)
    monkeypatch.setattr("app.services.notify.send_bank_account_changed", send_mock)

    outcome = await notify_dispatch.dispatch_bank_account_changed(
        "U123", _REAL_EMAIL, "変更"
    )

    assert outcome == DELIVERED
    push_mock.assert_called_once()
    send_mock.assert_called_once()  # フォールバック化していれば呼ばれないはず


async def test_bank_account_changed_both_fail_returns_failed(monkeypatch):
    push_mock = AsyncMock(return_value=False)
    send_mock = AsyncMock(return_value=False)
    monkeypatch.setattr("app.services.line_notify.push_bank_account_changed", push_mock)
    monkeypatch.setattr("app.services.notify.send_bank_account_changed", send_mock)

    outcome = await notify_dispatch.dispatch_bank_account_changed(
        "U123", _REAL_EMAIL, "変更"
    )

    assert outcome == FAILED


# ──────────────────────── dispatch_message_received（既存挙動の回帰防止） ────────────────────────


@pytest.fixture(autouse=True)
def _reset_message_push_ledger():
    """デバウンス台帳はモジュールグローバルなので、テスト間の汚染を断つ。"""
    notify_dispatch._MESSAGE_PUSH_LAST_SENT.clear()
    yield
    notify_dispatch._MESSAGE_PUSH_LAST_SENT.clear()


async def test_message_received_not_linked_returns_skipped(monkeypatch):
    push_mock = AsyncMock(return_value=True)
    monkeypatch.setattr("app.services.line_notify.push_message_received", push_mock)

    outcome = await notify_dispatch.dispatch_message_received(None, "txn1", "user")

    assert outcome == SKIPPED
    push_mock.assert_not_called()


async def test_message_received_debounce_suppression_returns_skipped(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr("app.services.notify_dispatch._monotonic", lambda: clock[0])
    push_mock = AsyncMock(return_value=True)
    monkeypatch.setattr("app.services.line_notify.push_message_received", push_mock)

    first = await notify_dispatch.dispatch_message_received("U123", "txn-deb", "user")
    clock[0] += 1.0
    second = await notify_dispatch.dispatch_message_received("U123", "txn-deb", "user")

    assert first == DELIVERED
    assert second == SKIPPED
    push_mock.assert_called_once()


async def test_message_received_push_failure_returns_failed_and_clears_ledger(monkeypatch):
    push_mock = AsyncMock(return_value=False)
    monkeypatch.setattr("app.services.line_notify.push_message_received", push_mock)

    outcome = await notify_dispatch.dispatch_message_received("U123", "txn-deb", "user")

    assert outcome == FAILED
    # 送れていない以上、5分間の抑止を効かせる理由がない（次のメッセージで再挑戦させる）。
    assert ("txn-deb", "user") not in notify_dispatch._MESSAGE_PUSH_LAST_SENT


# ──────────────────────── メタテスト: 契約の逸脱を CI で検出する ────────────────────────


def test_all_public_dispatch_functions_declare_dispatch_outcome_return_type():
    """将来 dispatch_* を追加した際、戻り値注釈 DispatchOutcome を付け忘れたら CI で落ちる。"""
    dispatch_funcs = [
        (name, func)
        for name, func in inspect.getmembers(notify_dispatch, inspect.isfunction)
        if name.startswith("dispatch_")
    ]
    assert dispatch_funcs, "dispatch_* が1つも見つからない（メタテスト自体が壊れている）"
    for name, func in dispatch_funcs:
        annotation = func.__annotations__.get("return")
        assert annotation == "DispatchOutcome", (
            f"{name} の戻り値注釈が DispatchOutcome になっていない（実際: {annotation!r}）"
        )


@pytest.mark.parametrize(
    ("dispatch_name", "kind"),
    [
        ("dispatch_no_bid_reminder", "no_bid_reminder"),
        ("dispatch_bids_pending_reminder", "bids_pending_reminder"),
    ],
)
async def test_opt_out_is_distinguished_from_unreachable_and_failure(
    monkeypatch: pytest.MonkeyPatch, dispatch_name: str, kind: str
) -> None:
    """受信を止めた人は「宛先なし」でも「失敗」でもない。ただし LINE の失敗は隠さない。"""
    push = AsyncMock(return_value=False)
    send = AsyncMock(return_value=True)
    monkeypatch.setattr(f"app.services.line_notify.push_{kind}", push)
    monkeypatch.setattr(f"app.services.notify.send_{kind}", send)
    dispatch = getattr(notify_dispatch, dispatch_name)

    assert await dispatch(None, _REAL_EMAIL, "case-1", False) == OPTED_OUT
    assert await dispatch("U1", _REAL_EMAIL, "case-1", False) == FAILED
    send.assert_not_awaited()


@pytest.mark.parametrize(
    ("outcome", "expected_keys"), [(OPTED_OUT, []), (SKIPPED, ["reminder_all_unreachable"])]
)
async def test_all_opted_out_round_does_not_raise_false_alarm(
    monkeypatch: pytest.MonkeyPatch, outcome: DispatchOutcome, expected_keys: list[str]
) -> None:
    """全員が受信を止めているだけの周で「全件 unreachable」の誤報を出さない。"""
    keys: list[str] = []

    async def _no_op(*_args: object) -> int:
        return 0

    async def _round(_session: object, _now: object, tally: object) -> int:
        for index in range(reminders._ALL_UNREACHABLE_MIN_ATTEMPTED):
            await reminders._dispatch_and_tally(
                tally, AsyncMock(return_value=outcome), context=f"no_bid case_id={index}"
            )
        return reminders._ALL_UNREACHABLE_MIN_ATTEMPTED

    monkeypatch.setattr(reminders, "_run_overdue_visit_reminders", _no_op)
    monkeypatch.setattr(reminders, "_run_bids_pending_reminders", _no_op)
    monkeypatch.setattr(reminders, "_run_no_bid_reminders", _round)
    monkeypatch.setattr(reminders.alerts, "send_alert", lambda *_a, key, **_k: keys.append(key))
    monkeypatch.setattr(reminders.alerts, "fire_and_forget", lambda _coro: None)

    await reminders.run_reminders(None)  # type: ignore[arg-type]
    assert keys == expected_keys


def _capture_alerts(monkeypatch: pytest.MonkeyPatch, *, active: bool = False) -> list[tuple[str, str]]:
    """運営アラートの発報・復旧を (key, 本文) で記録する。"""
    sent: list[tuple[str, str]] = []
    monkeypatch.setattr(
        reminders.alerts, "send_alert", lambda _title, body, *, key, **_k: sent.append((key, body))
    )
    monkeypatch.setattr(
        reminders.alerts, "resolve_alert", lambda key, _t, body: sent.append((f"resolve:{key}", body))
    )
    monkeypatch.setattr(reminders.alerts, "is_active", lambda _key: active)
    monkeypatch.setattr(reminders.alerts, "fire_and_forget", lambda _coro: None)
    return sent


@pytest.mark.parametrize("error", [RuntimeError("db down"), asyncio.CancelledError()])
async def test_failures_are_reported_even_if_a_later_phase_aborts(
    monkeypatch: pytest.MonkeyPatch, error: BaseException
) -> None:
    """後続の種別が例外・停止で抜けても、届かなかった分と未送信の分を知らせる（再送されないため）。"""
    sent = _capture_alerts(monkeypatch, active=True)

    async def _overdue(_session: object, _now: object, tally: reminders.ReminderDispatchTally) -> int:
        tally.unsent = 2
        await reminders._dispatch_and_tally(tally, AsyncMock(return_value=FAILED), context="txn=1")
        await reminders._dispatch_and_tally(tally, AsyncMock(return_value=DELIVERED), context="txn=2")
        return 1

    async def _no_bid(_session: object, _now: object, tally: reminders.ReminderDispatchTally) -> int:
        tally.unsent = 3  # 確保した直後に落ちた状態
        raise error

    monkeypatch.setattr(reminders, "_run_overdue_visit_reminders", _overdue)
    monkeypatch.setattr(reminders, "_run_no_bid_reminders", _no_bid)

    with pytest.raises(type(error)):
        await reminders.run_reminders(None)  # type: ignore[arg-type]

    assert [key for key, _ in sent] == ["reminder_dispatch_failed"]
    assert "2 件中 1 件が届いていません" in sent[0][1]
    assert "3 件が未送信" in sent[0][1]
    assert "overdue=1 no_bid=3 bids_pending=0" in sent[0][1]


async def test_aborted_round_without_losses_neither_alerts_nor_resolves(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent = _capture_alerts(monkeypatch, active=True)
    monkeypatch.setattr(
        reminders, "_run_overdue_visit_reminders", AsyncMock(side_effect=RuntimeError("db down"))
    )
    with pytest.raises(RuntimeError):
        await reminders.run_reminders(None)  # type: ignore[arg-type]
    assert sent == []


async def test_unknown_outcome_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    """戻り値の型が壊れた退行でも「黙った不達」にしない。"""
    sent = _capture_alerts(monkeypatch)

    async def _round(_session: object, _now: object, tally: reminders.ReminderDispatchTally) -> int:
        await reminders._dispatch_and_tally(tally, AsyncMock(return_value=None), context="txn=1")
        return 1

    monkeypatch.setattr(reminders, "_run_overdue_visit_reminders", _round)
    monkeypatch.setattr(reminders, "_run_no_bid_reminders", AsyncMock(return_value=0))
    monkeypatch.setattr(reminders, "_run_bids_pending_reminders", AsyncMock(return_value=0))
    await reminders.run_reminders(None)  # type: ignore[arg-type]
    assert [key for key, _ in sent] == ["reminder_dispatch_failed"]
    assert "1 件は送信結果を判定できませんでした" in sent[0][1]


@pytest.mark.parametrize(
    ("line_ok", "mail_ok", "expected"),
    [(True, True, DELIVERED), (True, False, DELIVERED), (False, True, DELIVERED), (False, False, FAILED)],
)
async def test_password_changed_always_tries_both_channels(
    monkeypatch: pytest.MonkeyPatch, line_ok: bool, mail_ok: bool, expected: DispatchOutcome
) -> None:
    """不正な再設定に気付けるよう、LINE が成功してもメールを必ず送る。"""
    push, send = AsyncMock(return_value=line_ok), AsyncMock(return_value=mail_ok)
    monkeypatch.setattr("app.services.line_notify.push_password_changed", push)
    monkeypatch.setattr("app.services.notify.send_password_changed", send)
    assert await notify_dispatch.dispatch_password_changed("U1", _REAL_EMAIL) == expected
    push.assert_awaited_once()
    send.assert_awaited_once()

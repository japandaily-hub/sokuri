"""``app.services.operator_application_mail_limits`` の単体テスト（HTTP なし）。

- ``ReceiptMailGate``: 宛先の正規化・重複抑制・全体上限・復旧アラート。
- ``AdminDigestThrottle``: 最初の1件即時・以降のまとめ送信・タイマーの保険。
- ``_OneShotTimer``: asyncio のイベントループに依存する1回きりのタイマー。

``FakeClock`` は ``tests.test_rate_limit`` から共用する（実時間 sleep せずに
窓の境界を決定論的に検証するため）。タイマーの実発火を実時間で待つテストは
書かず、コールバック（``_on_recovery_timer_fire`` / ``_on_timer_fire``）を
直接呼んで検証する。
"""

from __future__ import annotations

import asyncio
import logging
import uuid

import pytest

from app.services import alerts
from app.services import operator_application_mail_limits as mail_limits
from tests.test_rate_limit import FakeClock


@pytest.fixture(autouse=True)
def _reset_state():
    """前後で内部タイマー・ゲート・スロットル・アラート状態を初期化する。"""
    mail_limits.reset_state_for_tests()
    alerts.reset_state_for_tests()
    yield
    mail_limits.reset_state_for_tests()
    alerts.reset_state_for_tests()


def _capture_spawn(monkeypatch: pytest.MonkeyPatch) -> list:
    """``mail_limits._spawn`` を差し替え、渡されたコルーチンをリストに集める。

    集めたコルーチンは呼び出し側で ``.close()`` するか ``await`` すること
    （"coroutine was never awaited" 警告を防ぐ）。
    """
    captured: list = []
    monkeypatch.setattr(mail_limits, "_spawn", captured.append)
    return captured


def _close_all(coros: list) -> None:
    for c in coros:
        c.close()


# ──────────────────────────── normalize_recipient_email ────────────────────────────


class TestNormalizeRecipientEmail:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("Foo@Example.com", "foo@example.com"),  # 小文字化
            ("foo+tag@example.com", "foo@example.com"),  # +タグ除去
            ("foo+tag+more@example.com", "foo@example.com"),  # 最初の + 以降を丸ごと除去
            ("foo.bar@gmail.com", "foobar@gmail.com"),  # gmail はドット除去
            ("foo.bar+tag@gmail.com", "foobar@gmail.com"),  # gmail は +タグとドット両方
            ("Foo.Bar@GoogleMail.com", "foobar@gmail.com"),  # googlemail も gmail に統一
            ("foo.bar@other.com", "foo.bar@other.com"),  # gmail 以外はドット除去しない
            ("+only@gmail.com", "+only@gmail.com"),  # +タグ除去で空になるため元の値
            ("...@gmail.com", "...@gmail.com"),  # ドット除去で空になるため元の値
            ("  Foo@Example.com  ", "foo@example.com"),  # 前後空白は除去
        ],
    )
    def test_normalization_table(self, raw: str, expected: str) -> None:
        assert mail_limits.normalize_recipient_email(raw) == expected

    def test_no_at_sign_is_returned_lowered_as_is(self) -> None:
        """スキーマ検証を経由しない直接呼び出しでの防御的フォールバック。"""
        assert mail_limits.normalize_recipient_email("NOT-AN-EMAIL") == "not-an-email"


# ──────────────────────────── _hash_recipient ────────────────────────────


class TestHashRecipient:
    def test_key_does_not_contain_plaintext(self) -> None:
        email = "distinctive-local-part@example.com"
        normalized = mail_limits.normalize_recipient_email(email)
        key = mail_limits._hash_recipient(normalized)
        assert email not in key
        assert normalized not in key
        assert "distinctive-local-part" not in key
        assert "example" not in key
        assert len(key) == 32
        assert all(c in "0123456789abcdef" for c in key)

    def test_same_normalized_email_yields_same_key(self) -> None:
        a = mail_limits._hash_recipient("a@example.com")
        b = mail_limits._hash_recipient("a@example.com")
        c = mail_limits._hash_recipient("b@example.com")
        assert a == b
        assert a != c


# ──────────────────────────── ReceiptMailGate ────────────────────────────


class TestReceiptMailGate:
    def test_same_recipient_is_one_per_24h(self, monkeypatch: pytest.MonkeyPatch) -> None:
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)

        assert gate.evaluate(contact_email="dup@example.com", application_id=uuid.uuid4()) is True
        # 同一宛先の2件目は同じ窓内では送らない。
        assert gate.evaluate(contact_email="dup@example.com", application_id=uuid.uuid4()) is False
        # 正規化後に同一となる別表記（+タグ）も同じ宛先として扱う。
        assert (
            gate.evaluate(contact_email="dup+extra@example.com", application_id=uuid.uuid4())
            is False
        )
        # 別宛先は影響を受けない。
        assert (
            gate.evaluate(contact_email="other@example.com", application_id=uuid.uuid4()) is True
        )

        # 24時間後は解放される。
        clock.advance(mail_limits.RECEIPT_WINDOW_SECONDS)
        assert gate.evaluate(contact_email="dup@example.com", application_id=uuid.uuid4()) is True

        _close_all(captured)

    def test_cap_newly_reached_flag_fires_only_once(self, monkeypatch: pytest.MonkeyPatch) -> None:
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)

        for i in range(mail_limits.RECEIPT_GLOBAL_LIMIT):
            ok = gate.evaluate(contact_email=f"cap-{i}@example.com", application_id=uuid.uuid4())
            assert ok is True, f"{i}件目は許可されるはず"
        assert captured == []  # まだ上限に達していない。

        # 11件目（新規宛先）で全体上限に初めて達する -> warning アラートが1回だけ発火。
        ok = gate.evaluate(contact_email="cap-over-1@example.com", application_id=uuid.uuid4())
        assert ok is False
        assert len(captured) == 1

        # 上限に達し続けている間、再度のブロックではアラートを重複発火しない。
        ok = gate.evaluate(contact_email="cap-over-2@example.com", application_id=uuid.uuid4())
        assert ok is False
        assert len(captured) == 1

        _close_all(captured)

    def test_blocked_recipient_does_not_consume_its_own_quota(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """上限で断った宛先は枠を消費しない（peek で不許可なら hit しない）。"""
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)

        assert gate.evaluate(contact_email="same@example.com", application_id=uuid.uuid4()) is True
        for _ in range(5):
            # 宛先軸で毎回ブロックされる（同一宛先は窓内1通まで）。
            assert (
                gate.evaluate(contact_email="same@example.com", application_id=uuid.uuid4())
                is False
            )
        # 宛先軸のブロックは全体軸を消費していないため、他の9宛先は引き続き送れる
        # （1件目 + 9件で GLOBAL_LIMIT=10 に到達するまで許可される）。
        for i in range(mail_limits.RECEIPT_GLOBAL_LIMIT - 1):
            ok = gate.evaluate(contact_email=f"fresh-{i}@example.com", application_id=uuid.uuid4())
            assert ok is True

        _close_all(captured)

    async def test_recovery_timer_rearms_while_capped_and_resolves_after_window(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)
        for i in range(mail_limits.RECEIPT_GLOBAL_LIMIT):
            gate.evaluate(contact_email=f"rec-{i}@example.com", application_id=uuid.uuid4())
        ok = gate.evaluate(contact_email="rec-over@example.com", application_id=uuid.uuid4())
        assert ok is False
        assert len(captured) == 1  # send_alert(warning) が1回。
        warning = captured[0]
        assert warning.cr_code.co_name == "send_alert"
        assert warning.cr_frame.f_locals["key"] == f"{mail_limits.RECEIPT_CAP_ALERT_KEY}:1"
        assert warning.cr_frame.f_locals["severity"] == "warning"
        assert "（第1回）" in warning.cr_frame.f_locals["title"]
        _close_all(captured)
        captured.clear()
        assert gate._recovery_timer.is_armed is True

        # まだ窓が明けていない状態で発火（早期発火の再判定）した場合は張り直すのみ。
        gate._on_recovery_timer_fire()
        assert captured == []
        assert gate._recovery_timer.is_armed is True

        # 窓が明けた後に発火すると復旧を知らせる（warning と同じ key で対にする＝
        # 障害の通知には必ず復旧の通知が届く、というプロジェクトの運用原則）。
        clock.advance(mail_limits.RECEIPT_WINDOW_SECONDS)
        gate._on_recovery_timer_fire()
        assert len(captured) == 1  # resolve_alert が1回。
        recovered = captured[0]
        assert recovered.cr_code.co_name == "resolve_alert"
        assert recovered.cr_frame.f_locals["key"] == f"{mail_limits.RECEIPT_CAP_ALERT_KEY}:1"
        assert "（第1回）" in recovered.cr_frame.f_locals["title"]
        _close_all(captured)
        assert gate._recovery_timer.is_armed is False

    async def test_next_cap_after_recovery_uses_a_new_alert_key(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """復旧の直後に再び上限に達しても、新しい key で warning を出す。

        同じ key だと alerts の key ごとのクールダウン（既定600秒）で2回目の warning が
        抑制され、運営には「復旧」のあと何も届かない（上限中なのに回復したと誤認する）。
        """
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)

        def _fill_to_cap(prefix: str) -> None:
            for i in range(mail_limits.RECEIPT_GLOBAL_LIMIT):
                assert gate.evaluate(
                    contact_email=f"{prefix}-{i}@example.com", application_id=uuid.uuid4()
                )
            assert not gate.evaluate(
                contact_email=f"{prefix}-over@example.com", application_id=uuid.uuid4()
            )

        _fill_to_cap("first")
        clock.advance(mail_limits.RECEIPT_WINDOW_SECONDS)  # 窓が明ける
        _fill_to_cap("second")  # 1件目の送信で復旧、11件目で再び上限

        names_and_keys = [(c.cr_code.co_name, c.cr_frame.f_locals["key"]) for c in captured]
        prefix = mail_limits.RECEIPT_CAP_ALERT_KEY
        assert names_and_keys == [
            ("send_alert", f"{prefix}:1"),
            ("resolve_alert", f"{prefix}:1"),
            ("send_alert", f"{prefix}:2"),
        ]
        _close_all(captured)

    def test_recipient_window_boundary(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """同じ宛先は窓の終わりの1秒前まで送らず、窓の終わりちょうどで再び送れる。"""
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)
        assert gate.evaluate(contact_email="edge@example.com", application_id=uuid.uuid4())
        clock.advance(mail_limits.RECEIPT_WINDOW_SECONDS - 1)
        assert not gate.evaluate(contact_email="edge@example.com", application_id=uuid.uuid4())
        clock.advance(1)
        assert gate.evaluate(contact_email="edge@example.com", application_id=uuid.uuid4())
        _close_all(captured)

    async def test_recovering_by_next_successful_send_also_resolves(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """タイマー発火を待たず、次に実際に送れた時点でも復旧を知らせる（保険・冪等）。"""
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)
        for i in range(mail_limits.RECEIPT_GLOBAL_LIMIT):
            gate.evaluate(contact_email=f"win-{i}@example.com", application_id=uuid.uuid4())
        assert gate.evaluate(contact_email="win-over@example.com", application_id=uuid.uuid4()) is False
        assert len(captured) == 1
        _close_all(captured)
        captured.clear()

        clock.advance(mail_limits.RECEIPT_WINDOW_SECONDS)
        ok = gate.evaluate(contact_email="win-next@example.com", application_id=uuid.uuid4())
        assert ok is True
        assert len(captured) == 1  # resolve_alert がここでも発火する。
        _close_all(captured)
        assert gate._recovery_timer.is_armed is False

    def test_evaluate_logs_only_application_id_and_limits(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        """宛先重複は INFO・全体上限は WARNING。メールアドレスはログに出さない。"""
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        gate = mail_limits.ReceiptMailGate(clock=clock)
        dup_email = "log-check-dup@example.com"
        app_id_1 = uuid.uuid4()
        app_id_2 = uuid.uuid4()

        with caplog.at_level(
            logging.INFO, logger="app.services.operator_application_mail_limits"
        ):
            gate.evaluate(contact_email=dup_email, application_id=app_id_1)
            gate.evaluate(contact_email=dup_email, application_id=app_id_2)

        info_records = [r for r in caplog.records if r.levelno == logging.INFO]
        assert any(str(app_id_2) in r.getMessage() for r in info_records)
        assert not any(dup_email in r.getMessage() for r in caplog.records)

        caplog.clear()
        with caplog.at_level(
            logging.WARNING, logger="app.services.operator_application_mail_limits"
        ):
            for i in range(mail_limits.RECEIPT_GLOBAL_LIMIT - 1):
                gate.evaluate(contact_email=f"log-cap-{i}@example.com", application_id=uuid.uuid4())
            over_app_id = uuid.uuid4()
            gate.evaluate(contact_email="log-cap-over@example.com", application_id=over_app_id)
        warning_records = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert any(str(over_app_id) in r.getMessage() for r in warning_records)
        assert not any("log-cap-over" in r.getMessage() for r in caplog.records)
        assert not any("@example.com" in r.getMessage() for r in caplog.records)

        _close_all(captured)


# ──────────────────────────── AdminDigestThrottle ────────────────────────────


class TestAdminDigestThrottle:
    def test_first_application_is_sent_immediately(self) -> None:
        clock = FakeClock()
        throttle = mail_limits.AdminDigestThrottle(clock=clock)
        assert throttle.record_new_application() == 1

    async def test_subsequent_applications_are_batched_until_interval_elapses(self) -> None:
        clock = FakeClock()
        throttle = mail_limits.AdminDigestThrottle(clock=clock)
        assert throttle.record_new_application() == 1  # 即時。

        clock.advance(60)
        assert throttle.record_new_application() == 0
        clock.advance(60)
        assert throttle.record_new_application() == 0
        assert throttle._timer.is_armed is True

        # 3時間経過後の次の呼び出しでまとめて送る（保留2件 + 今回の1件）。
        clock.advance(mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS - 120)
        assert throttle.record_new_application() == 3
        assert throttle._timer.is_armed is False

    async def test_timer_fire_rearms_when_early_and_flushes_when_due(self) -> None:
        """タイミングのみを検証する（send_admin_digest の spawn 捕捉は別テストで行う）。"""
        clock = FakeClock()
        throttle = mail_limits.AdminDigestThrottle(clock=clock)

        throttle.record_new_application()  # 即時送信、last_sent_at = 0。
        clock.advance(60)
        throttle.record_new_application()  # pending=1、タイマーを張る。
        assert throttle._timer.is_armed is True

        # 期限よりずっと前の早期発火（Windows の時計分解能を想定）。
        clock.advance(1)
        throttle._on_timer_fire()
        assert throttle._timer.is_armed is True  # 張り直された。

        # 期限が来てから発火。
        clock.advance(mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS)
        throttle._on_timer_fire()
        assert throttle._timer.is_armed is False

    def test_timer_fire_is_noop_when_no_pending(self) -> None:
        clock = FakeClock()
        throttle = mail_limits.AdminDigestThrottle(clock=clock)
        throttle.record_new_application()  # flush 済み、pending=0。
        clock.advance(mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS + 1)
        # pending=0 のまま発火 -> 何もしない（例外なく終わることを確認）。
        throttle._on_timer_fire()
        assert throttle._pending_count == 0

    async def test_timer_fire_spawns_send_admin_digest_with_pending_count(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        captured = _capture_spawn(monkeypatch)
        clock = FakeClock()
        throttle = mail_limits.AdminDigestThrottle(clock=clock)
        throttle.record_new_application()
        clock.advance(60)
        throttle.record_new_application()
        clock.advance(60)
        throttle.record_new_application()

        clock.advance(mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS)
        throttle._on_timer_fire()
        assert len(captured) == 1
        # captured[0] は send_admin_digest(2) のコルーチン（保留2件分）。
        assert captured[0].cr_code.co_name == "send_admin_digest"
        _close_all(captured)

    def test_property_one_minute_interval_for_24_hours(self) -> None:
        """1分ごと24時間: 送信間隔3時間以上・8回以下・件数合計が申込総数と一致する。

        24時間の終端では、直前の送信からまだ3時間経っていない申込が
        ``_pending_count`` に保留されたまま残る（次にまとめて送られるはずの分が
        ループの外に出るだけで、失われるわけではない）。そのため「件数の合計が
        一致する」は、実際に送信された件数の合計に、ループ終了時点で残っている
        保留件数を加えたものが申込の総数と一致することで検証する。
        """
        clock = FakeClock()
        throttle = mail_limits.AdminDigestThrottle(clock=clock)
        sent_at: list[float] = []
        sent_counts: list[int] = []
        total_applications = 24 * 60

        for _ in range(total_applications):
            clock.advance(60)
            count = throttle.record_new_application()
            if count > 0:
                sent_at.append(clock.now)
                sent_counts.append(count)
                # このテストは送信タイミング・件数の性質のみを検証するため、
                # _on_timer_fire 経由の spawn は起こらない（record_new_application が
                # 絶えず呼ばれ続ける限り、タイマーの発火自体が起きないため）。

        assert len(sent_at) <= 8
        for earlier, later in zip(sent_at, sent_at[1:]):
            assert later - earlier >= mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS
        assert sum(sent_counts) + throttle._pending_count == total_applications


# ──────────────────────────── send_admin_digest ────────────────────────────


class TestSendAdminDigest:
    async def test_no_admin_emails_logs_warning_and_skips(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        from app.config import get_settings

        monkeypatch.setattr(get_settings(), "admin_emails_raw", "")
        with caplog.at_level(
            logging.WARNING, logger="app.services.operator_application_mail_limits"
        ):
            await mail_limits.send_admin_digest(3)
        assert any("ADMIN_EMAILS" in r.getMessage() for r in caplog.records)

    async def test_sends_one_per_admin_email_and_continues_on_failure(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        from app.config import get_settings
        from app.services import notify as notify_module

        monkeypatch.setattr(
            get_settings(), "admin_emails_raw", "admin1@example.com,admin2@example.com"
        )
        calls: list[tuple[str, int]] = []

        async def _fake_digest(to_email: str, new_application_count: int) -> bool:
            calls.append((to_email, new_application_count))
            if to_email == "admin1@example.com":
                raise RuntimeError("boom")
            return True

        monkeypatch.setattr(notify_module, "send_operator_application_admin_digest", _fake_digest)

        with caplog.at_level(
            logging.ERROR, logger="app.services.operator_application_mail_limits"
        ):
            await mail_limits.send_admin_digest(5)

        assert calls == [("admin1@example.com", 5), ("admin2@example.com", 5)]
        error_records = [r for r in caplog.records if r.levelno == logging.ERROR]
        assert len(error_records) == 1
        assert "admin1@example.com" not in error_records[0].getMessage()


# ──────────────────────────── _OneShotTimer ────────────────────────────


class TestOneShotTimer:
    def test_arm_without_running_loop_returns_false_and_warns(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        timer = mail_limits._OneShotTimer()
        with caplog.at_level(
            logging.WARNING, logger="app.services.operator_application_mail_limits"
        ):
            armed = timer.arm_if_idle(1.0, lambda: None)
        assert armed is False
        assert timer.is_armed is False
        assert any("イベントループ" in r.getMessage() for r in caplog.records)

    def test_arm_fires_callback_once_and_rearm_while_pending_is_noop(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # TIMER_MIN_DELAY_SECONDS（既定1.0秒）があるため、極小の遅延を指定しても
        # 実際の発火は最短1秒後になる。実時間 sleep を短く抑えるため、この
        # テストに限り最小遅延を縮める。
        # 実時間を使うが順序は決定的: 同じループで先に予約した 0.01 秒後のタイマーは、
        # 後から予約した sleep(0.05) の再開より必ず先に動く（ループは予定時刻の順に
        # 処理し、負荷で遅れても両方の予定時刻が過ぎた時点で早い方から処理する）。
        monkeypatch.setattr(mail_limits, "TIMER_MIN_DELAY_SECONDS", 0.01)
        loop = asyncio.new_event_loop()
        try:
            timer = mail_limits._OneShotTimer()
            fired: list[str] = []

            async def _scenario() -> None:
                assert timer.is_armed is False
                assert timer.arm_if_idle(0.01, lambda: fired.append("first")) is True
                assert timer.is_armed is True
                # 予約済み・未発火の間に再度呼んでも新しいコールバックには置き換わらない。
                assert timer.arm_if_idle(100, lambda: fired.append("second")) is True
                await asyncio.sleep(0.05)
                assert fired == ["first"]
                assert timer.is_armed is False

            loop.run_until_complete(_scenario())
        finally:
            loop.close()

    def test_cancel_disarms(self) -> None:
        loop = asyncio.new_event_loop()
        try:
            timer = mail_limits._OneShotTimer()

            async def _scenario() -> None:
                timer.arm_if_idle(10, lambda: None)
                assert timer.is_armed is True
                timer.cancel()
                assert timer.is_armed is False

            loop.run_until_complete(_scenario())
        finally:
            loop.close()

    def test_is_armed_is_false_from_a_different_loop_and_rearms_there(self) -> None:
        loop1 = asyncio.new_event_loop()
        loop2 = asyncio.new_event_loop()
        try:
            timer = mail_limits._OneShotTimer()

            async def _arm() -> None:
                assert timer.arm_if_idle(100, lambda: None) is True

            loop1.run_until_complete(_arm())

            async def _check_from_other_loop() -> None:
                # ループ同一性チェックにより、別ループからは armed に見えない。
                assert timer.is_armed is False
                assert timer.arm_if_idle(100, lambda: None) is True
                assert timer.is_armed is True

            loop2.run_until_complete(_check_from_other_loop())
        finally:
            loop1.close()
            loop2.close()

    def test_callback_exception_is_logged_and_does_not_propagate(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        # 実時間を使うが順序は決定的（test_arm_fires_callback_once_and_rearm_while_pending_is_noop
        # のコメント参照）: 先に予約した 0.01 秒後のタイマーは sleep(0.05) の再開より必ず先に動く。
        monkeypatch.setattr(mail_limits, "TIMER_MIN_DELAY_SECONDS", 0.01)
        loop = asyncio.new_event_loop()
        try:
            timer = mail_limits._OneShotTimer()

            def _boom() -> None:
                raise RuntimeError("boom")

            async def _scenario() -> None:
                timer.arm_if_idle(0.01, _boom)
                await asyncio.sleep(0.05)

            with caplog.at_level(
                logging.ERROR, logger="app.services.operator_application_mail_limits"
            ):
                loop.run_until_complete(_scenario())
            assert any("例外が発生しました" in r.getMessage() for r in caplog.records)
        finally:
            loop.close()

    def test_delay_has_a_minimum_floor(self) -> None:
        """``TIMER_MIN_DELAY_SECONDS`` 未満の遅延要求は最小値まで引き上げられる。"""
        loop = asyncio.new_event_loop()
        try:
            timer = mail_limits._OneShotTimer()

            async def _scenario() -> None:
                timer.arm_if_idle(0.0, lambda: None)
                assert timer._handle is not None
                remaining = timer._handle.when() - loop.time()
                assert remaining >= mail_limits.TIMER_MIN_DELAY_SECONDS - 0.05

            loop.run_until_complete(_scenario())
        finally:
            loop.close()


# ──────────────────────────── plan_mail_after_application_saved ────────────────────────────


class TestPlanMailAfterApplicationSaved:
    def test_combines_receipt_gate_and_admin_digest_throttle(self) -> None:
        mail_limits.reset_state_for_tests(clock=FakeClock())
        plan = mail_limits.plan_mail_after_application_saved(
            contact_email="combo@example.com", application_id=uuid.uuid4()
        )
        assert plan.send_receipt is True
        assert plan.admin_digest_count == 1  # 最初の1件は即時。

        plan2 = mail_limits.plan_mail_after_application_saved(
            contact_email="combo@example.com", application_id=uuid.uuid4()
        )
        assert plan2.send_receipt is False  # 同一宛先は窓内1通まで。
        assert plan2.admin_digest_count == 0  # まだ3時間経っていない。

    async def test_receipt_and_admin_digest_are_decided_independently(self) -> None:
        """受付確認を送らない申込でも、運営宛のまとめ通知の件数には数える（両者は独立）。"""
        clock = FakeClock()
        mail_limits.reset_state_for_tests(clock=clock)
        plan = mail_limits.plan_mail_after_application_saved(
            contact_email="independent@example.com", application_id=uuid.uuid4()
        )
        assert (plan.send_receipt, plan.admin_digest_count) == (True, 1)

        clock.advance(60)
        plan = mail_limits.plan_mail_after_application_saved(
            contact_email="independent@example.com", application_id=uuid.uuid4()
        )
        assert (plan.send_receipt, plan.admin_digest_count) == (False, 0)  # 保留1件

        # 3時間後: 同じ宛先なので受付確認は送らない（24時間の窓内）が、運営宛は保留分と
        # 今回の分をまとめて送る。
        clock.advance(mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS)
        plan = mail_limits.plan_mail_after_application_saved(
            contact_email="independent@example.com", application_id=uuid.uuid4()
        )
        assert (plan.send_receipt, plan.admin_digest_count) == (False, 2)

"""業者事前申込のメール送信の全体上限（受付確認・運営宛まとめ通知）。

公開・認証不要の ``POST /operator-applications``
（``app.api.v1.endpoints.operator_applications``）は、``contact_email`` に
申込者が任意のメールアドレスを指定できる（申込者自身のアドレスである保証は
無い）。IP 軸のレート制限（同一IPから1時間5件）だけでは、複数の IP から
同じ宛先（無関係な第三者、または Brevo の送信枠自体）を狙って送らせる
「メール爆撃」を防げない。本モジュールは、その経路が Brevo の送信枠
（無料プランは1日300通）を枯らしてしまう事故を防ぐための最終防波堤である。

2つの独立した仕組みを提供する:

- ``ReceiptMailGate``: 申込者宛の受付確認メール。同一宛先（正規化後）へは
  ``RECEIPT_WINDOW_SECONDS`` 秒に ``RECEIPT_PER_RECIPIENT_LIMIT`` 通まで、
  かつ全宛先の合計で ``RECEIPT_GLOBAL_LIMIT`` 通まで。
- ``AdminDigestThrottle``: 運営宛の新規申込通知。1件ごとに即時送ると申込の
  バーストがそのまま運営宛メールのバーストになるため、最初の1件だけ即時、
  以降は ``ADMIN_DIGEST_MIN_INTERVAL_SECONDS`` 秒に1回、件数をまとめて送る。

いずれも ``RATE_LIMIT_ENABLED``（IP軸レート制限の緊急停止スイッチ）とは
独立に常時有効であり、上限に達しても申込データの保存そのものは拒否しない
（メール送信の抑制と、申込の保存は別の関心事として扱う）。

状態はプロセス内メモリに持つ。再起動・再デプロイで枠が戻らないように、起動時に
``restore_from_db`` が直近の申込（operator_applications の contact_email と created_at
だけ）を同じ規則で数え直して復元する。送信の記録そのものは保存していないため概数
（限界は .agent-state/operator-application-mail-limits/DESIGN.md）。
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import math
import secrets
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Callable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.core.error_summary import describe_exception
from app.core.masking import mask_email
from app.core.rate_limit import InMemoryRateLimitStore
from app.db.models.operator_application import OperatorApplication
from app.services import alerts, notify

logger = logging.getLogger(__name__)

# ── 定数（確定仕様。値の根拠は .agent-state/operator-application-mail-limits/DESIGN.md）──
#: 受付確認メールの集計窓（秒）。24時間の固定ウィンドウ。
RECEIPT_WINDOW_SECONDS = 86_400
#: 窓あたりの受付確認メール全体上限（宛先を問わない合計）。固定ウィンドウは境界で
#: 最大2倍のバーストを許すため、実質20通相当になるよう半分の値に下げてある。
RECEIPT_GLOBAL_LIMIT = 10
#: 窓あたり・同一宛先への受付確認メール上限。
RECEIPT_PER_RECIPIENT_LIMIT = 1
#: 宛先軸ストアのハードキャップ（app.core.rate_limit.InMemoryRateLimitStore 参照）。
RECEIPT_RECIPIENT_MAX_KEYS = 1_024
#: 運営宛まとめ通知の最短送信間隔（秒）＝3時間。1日最大8回。
ADMIN_DIGEST_MIN_INTERVAL_SECONDS = 10_800
#: _OneShotTimer に渡す遅延の下限（秒）。0以下の極小値による事実上のビジーループを防ぐ。
TIMER_MIN_DELAY_SECONDS = 1.0
#: 受付確認メール全体上限アラートの key の接頭辞（alerts.send_alert / resolve_alert と対で使う。
#: 実際の key は上限到達ごとの通し番号を付けた ``f"{接頭辞}:{n}"``。ReceiptMailGate._cap_alert_key 参照）。
RECEIPT_CAP_ALERT_KEY = "operator-application-receipt-cap"

#: 起動時の復元で読む期間（秒）。固定ウィンドウの開始位置を合わせやすいよう窓の2倍を読む。
RESTORE_LOOKBACK_SECONDS = RECEIPT_WINDOW_SECONDS * 2
#: 起動時の復元で読む申込の上限（新しい順）。大量申込の後でも起動を重くしない。
RESTORE_MAX_ROWS = 2_000

#: 全体用ストアは常にこの1キーだけを使う（宛先ごとのバケットとは別インスタンス）。
_GLOBAL_RECEIPT_KEY = "global"

#: 宛先の重複判定キー（HMAC-SHA256）の鍵。プロセスごとの乱数（プロセス起動時に1回生成）。
#: app.api.rate_limit_deps._rate_limit_hmac_key() のように jwt_secret から派生させる
#: 必要はない（このハッシュはプロセス内メモリの重複判定にしか使わず、他プロセスや
#: 再起動後との一致を要求しないため）。プロセスごとに鍵を変えることで、この鍵単体が
#: 漏れても他プロセスの判定内容の推測に使えないようにする。
_RECIPIENT_HASH_KEY = secrets.token_bytes(32)


def normalize_recipient_email(email: str) -> str:
    """受付確認メールの重複判定用にメールアドレスを正規化する。

    小文字化のうえ、次の2点を吸収する（同一人物への複数申込が別キーとして
    数えられ、1宛先1通/日の上限が実質的に迂回されるのを防ぐ）:

    - サブアドレス記法（``local+tag@domain``）の ``+`` 以降を除去する。
    - Gmail/Googlemail はローカル部のドットを除去し、ドメインを
      ``gmail.com`` に統一する（Gmail は ``a.b@gmail.com`` と
      ``ab@gmail.com`` を同一受信箱として扱うため）。

    除去した結果ローカル部が空文字列になる場合（例: ``"+only@gmail.com"``）は
    除去前の値を使う（空文字列をキーにするより誤りにくい）。
    """
    lowered = email.strip().lower()
    local, sep, domain = lowered.partition("@")
    if not sep:
        # "@" を含まない不正な値。呼び出し元のスキーマ検証を通過していれば
        # 通常は起こらないが、安全側にそのままキー化できる値を返す。
        return lowered
    tag_stripped = local.split("+", 1)[0] or local
    if domain in ("gmail.com", "googlemail.com"):
        dot_stripped = tag_stripped.replace(".", "") or tag_stripped
        return f"{dot_stripped}@gmail.com"
    return f"{tag_stripped}@{domain}"


def _hash_recipient(normalized_email: str) -> str:
    """正規化済みメールアドレスを HMAC-SHA256 の先頭32桁に変換する（キーに平文を残さない）。"""
    digest = hmac.new(_RECIPIENT_HASH_KEY, normalized_email.encode("utf-8"), hashlib.sha256)
    return digest.hexdigest()[:32]


class _OneShotTimer:
    """asyncio のイベントループへ、1回だけ発火するコールバックを予約する薄いラッパ。

    ``ReceiptMailGate`` の復旧確認と ``AdminDigestThrottle`` のまとめ送信の
    どちらからも使う。実行中のループ以外からの誤った多重予約を避けるため、
    予約したループ自身を保持し ``is`` で同一性を確認する。
    """

    def __init__(self) -> None:
        self._handle: asyncio.TimerHandle | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._fired = False

    def arm_if_idle(self, delay_seconds: float, callback: Callable[[], None]) -> bool:
        """``delay_seconds`` 秒後に ``callback`` を呼ぶよう予約する。

        実行中のイベントループが無い場合（同期テストコード・起動処理から
        誤って呼ばれた場合等）は予約できないため WARNING を出し ``False`` を
        返す。既に同じループで予約済み・未発火（``is_armed``）なら何もせず
        ``True`` を返す（多重予約による多重発火を防ぐ）。それ以外
        （未予約・発火済み・別ループ）は新たに予約して ``True`` を返す。
        遅延は ``TIMER_MIN_DELAY_SECONDS`` を下限にする。
        """
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            logger.warning(
                "operator_application_mail_limits: 実行中のイベントループが無いため"
                "タイマーを予約できません。"
            )
            return False
        if self.is_armed:
            return True
        delay = max(delay_seconds, TIMER_MIN_DELAY_SECONDS)
        self._loop = loop
        self._fired = False

        def _run() -> None:
            self._fired = True
            try:
                callback()
            except Exception:
                logger.exception(
                    "operator_application_mail_limits: タイマーコールバックの実行中に"
                    "例外が発生しました。"
                )

        self._handle = loop.call_later(delay, _run)
        return True

    def cancel(self) -> None:
        """予約済みなら取り消す（未予約・発火済みでも安全に呼べる）。"""
        if self._handle is not None:
            self._handle.cancel()
        self._handle = None
        self._loop = None
        self._fired = False

    @property
    def is_armed(self) -> bool:
        """このタイマーが「実行中のループと同一のループ」で予約済み・未発火か。"""
        if self._handle is None or self._loop is None:
            return False
        try:
            current_loop = asyncio.get_running_loop()
        except RuntimeError:
            return False
        # 閉じたループは「実行中のループ」になり得ないので、閉じたループで予約した
        # ハンドルはこの同一性の判定で未予約扱いになる（テストごとにループが替わる場合を含む）。
        if self._loop is not current_loop:
            return False
        if self._fired or self._handle.cancelled():
            return False
        return True


class ReceiptMailGate:
    """受付確認メール（申込者宛）の送信可否を判定するゲート（宛先軸＋全体軸）。

    ``InMemoryRateLimitStore`` を**宛先用と全体用で別インスタンス**にする
    （同一ストアだと、宛先キーが増えたときのハードキャップ退避で全体キーが
    先に退避されうるため。宛先用は最大 ``RECEIPT_RECIPIENT_MAX_KEYS`` 件、
    全体用は常に1件のみで、別インスタンスにすれば全体キーが退避対象に
    混ざること自体が無くなる）。

    判定は必ず同期（``await`` を挟まない）で行う。宛先を peek → 全体を peek
    → 両方 hit の順で判定することで、「上限で断った宛先は枠を消費しない」
    （peek で不許可なら hit しない）ことを保証する。この同期性は
    ``app.core.rate_limit.InMemoryRateLimitStore`` のクラス docstring にある
    並行性の前提（単一イベントループ上で await を挟まない同期コードとして
    実行される）と同じ理由で、判定と記録の間に他のコルーチンへ制御が渡らない
    ことを保証する（＝チェックと消費の間に別リクエストが割り込む TOCTOU を
    作らない）。
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        #: ``replay`` の実行中だけ、過去の申込の時刻をストアに見せる。
        self._replay_at: float | None = None
        self._recipient_store = InMemoryRateLimitStore(
            max_keys=RECEIPT_RECIPIENT_MAX_KEYS, clock=self._now
        )
        # 全体用は常にこの1キーのみを使うため max_keys=1 で足りる。
        self._global_store = InMemoryRateLimitStore(max_keys=1, clock=self._now)
        #: 全体上限に達している間、窓ごとに1回だけ warning アラートを出すためのフラグ。
        self._cap_alerted = False
        #: 上限到達の通し番号。アラートの key を上限到達ごとに分ける（``_cap_alert_key``）。
        self._cap_incident_seq = 0
        self._recovery_timer = _OneShotTimer()

    def _now(self) -> float:
        return self._clock() if self._replay_at is None else self._replay_at

    def _try_consume(self, contact_email: str) -> tuple[str | None, int]:
        """宛先軸 → 全体軸の順に判定し、両方に空きがあれば消費する（同期・await なし）。

        戻り値は (断った軸, Retry-After 秒)。送ってよければ ``(None, 0)``。
        peek より前に hit しないことで、上限で断った宛先の枠を残す。
        """
        recipient_key = _hash_recipient(normalize_recipient_email(contact_email))
        recipient_verdict = self._recipient_store.peek(
            recipient_key, RECEIPT_WINDOW_SECONDS, RECEIPT_PER_RECIPIENT_LIMIT
        )
        if not recipient_verdict.allowed:
            return "recipient", recipient_verdict.retry_after_seconds
        global_verdict = self._global_store.peek(
            _GLOBAL_RECEIPT_KEY, RECEIPT_WINDOW_SECONDS, RECEIPT_GLOBAL_LIMIT
        )
        if not global_verdict.allowed:
            return "global", global_verdict.retry_after_seconds
        self._recipient_store.hit(
            recipient_key, RECEIPT_WINDOW_SECONDS, RECEIPT_PER_RECIPIENT_LIMIT
        )
        self._global_store.hit(_GLOBAL_RECEIPT_KEY, RECEIPT_WINDOW_SECONDS, RECEIPT_GLOBAL_LIMIT)
        return None, 0

    def replay(self, history: list[tuple[str, float]]) -> None:
        """過去の申込（(宛先, 何秒前か) の古い順）を同じ規則で数え直す（起動時の復元用）。

        メールもログも出さない。数え直した結果、いまも全体上限で断っている状態なら、
        上限到達の warning を出し直して復旧タイマーを張る（再起動で発報の記録が消え、
        復旧の知らせが届かなくなるのを防ぐ）。
        """
        base = self._clock()
        suppressed = False
        try:
            for contact_email, age_seconds in history:
                self._replay_at = base - age_seconds
                denied_by, _ = self._try_consume(contact_email)
                if denied_by is None:
                    suppressed = False
                elif denied_by == "global":
                    suppressed = True
        finally:
            self._replay_at = None
        verdict = self._global_store.peek(
            _GLOBAL_RECEIPT_KEY, RECEIPT_WINDOW_SECONDS, RECEIPT_GLOBAL_LIMIT
        )
        if suppressed and not verdict.allowed:
            self._handle_cap_reached(verdict.retry_after_seconds)

    def _cap_alert_key(self) -> str:
        """いまの上限到達に対応するアラートの key（warning と復旧の対で同じ値を使う）。

        上限到達ごとに key を分ける。同じ key だと alerts の key ごとのクールダウン（既定600秒）
        により、窓が明けて復旧を知らせた直後に再び上限に達した場合の warning が抑制され、
        運営には「復旧」のあと何も届かない（上限中なのに回復したと誤認する）ため。
        """
        return f"{RECEIPT_CAP_ALERT_KEY}:{self._cap_incident_seq}"

    def evaluate(self, *, contact_email: str, application_id: uuid.UUID) -> bool:
        """この申込に対して受付確認メールを送るべきかを判定する。

        宛先ごとの重複（``RECEIPT_PER_RECIPIENT_LIMIT``）→ 全体上限
        （``RECEIPT_GLOBAL_LIMIT``）の順で判定し、両方に空きがある場合のみ
        両方の枠を消費（hit）する。ログには ``application_id`` と上限値のみを
        出し、メールアドレス（正規化後の値・HMAC ダイジェストを含む）は
        一切出さない。
        """
        denied_by, retry_after_seconds = self._try_consume(contact_email)
        if denied_by == "recipient":
            logger.info(
                "operator_application_mail_limits: 直近%d秒以内に同一宛先へ受付確認"
                "メールを送信済みのため、送信をスキップします - application_id=%s "
                "limit=%d",
                RECEIPT_WINDOW_SECONDS,
                application_id,
                RECEIPT_PER_RECIPIENT_LIMIT,
            )
            return False
        if denied_by == "global":
            logger.warning(
                "operator_application_mail_limits: 受付確認メールの全体上限"
                "(%d件/%d秒)に達したため、送信をスキップします - application_id=%s",
                RECEIPT_GLOBAL_LIMIT,
                RECEIPT_WINDOW_SECONDS,
                application_id,
            )
            self._handle_cap_reached(retry_after_seconds)
            return False
        if self._cap_alerted:
            # 保険・冪等: タイマーの発火を待たず、次に実際に送れた時点でも復旧を知らせる。
            self._resolve_cap_alert()
        return True

    def _handle_cap_reached(self, retry_after_seconds: int) -> None:
        """全体上限のブロックが発生した際、窓ごとに1回だけ運営へ warning を送る。"""
        if self._cap_alerted:
            return
        self._cap_alerted = True
        self._cap_incident_seq += 1
        hours = math.ceil(retry_after_seconds / 3600)
        # 件名に通し番号を入れる（復旧と次の警告が別タスクで並行して送られ、到着順が
        # 入れ替わっても、どの上限到達に対する知らせかを運営が見分けられるようにする）。
        _spawn(
            alerts.send_alert(
                "業者事前申込の受付確認メールが送信枠の上限に達しました"
                f"（第{self._cap_incident_seq}回）",
                f"直近{RECEIPT_WINDOW_SECONDS // 3600}時間の受付確認メール送信件数が"
                f"上限（{RECEIPT_GLOBAL_LIMIT}件）に達したため、以降の受付確認メール"
                "送信を一時的に見送っています（送らなかった分は再送しません）。"
                "申込の保存と運営宛のまとめ通知は続いており、審査には影響しません。"
                "第三者のメールアドレスを使った大量申込の可能性があるため、管理画面の"
                f"業者申込一覧を確認してください。約{hours}時間後に枠が回復する見込みです"
                "（回復したらお知らせします。その時刻を過ぎてもお知らせが無いときは、サーバーの停止中に回復しています。サーバーが再起動すると上限の状態は申込の記録から"
                "数え直すため、この知らせがもう一度届くことがあります）。",
                severity="warning",
                key=self._cap_alert_key(),
            )
        )
        self._recovery_timer.arm_if_idle(retry_after_seconds + 1, self._on_recovery_timer_fire)

    def _on_recovery_timer_fire(self) -> None:
        """復旧確認タイマーの発火時: 枠が戻っていれば復旧を知らせ、なければ張り直す。"""
        verdict = self._global_store.peek(
            _GLOBAL_RECEIPT_KEY, RECEIPT_WINDOW_SECONDS, RECEIPT_GLOBAL_LIMIT
        )
        if verdict.allowed:
            self._resolve_cap_alert()
            return
        # 期限前の早期発火（Windows の時計分解能）、または新たな申込で再び上限に
        # 達した場合はまだ復旧していないため、次の期限で張り直す。
        self._recovery_timer.arm_if_idle(
            verdict.retry_after_seconds + 1, self._on_recovery_timer_fire
        )

    def _resolve_cap_alert(self) -> None:
        self._cap_alerted = False
        self._recovery_timer.cancel()
        _spawn(
            alerts.resolve_alert(
                self._cap_alert_key(),
                f"業者事前申込の受付確認メールの送信枠が復旧しました（第{self._cap_incident_seq}回）",
                "受付確認メールの送信枠に空きができ、送信を再開しました。"
                "上限に達していた間に送らなかった分は再送しません。",
            )
        )

    def cancel_timers(self) -> None:
        """テスト専用: 内部タイマーを止める（``reset_state_for_tests`` から呼ぶ）。"""
        self._recovery_timer.cancel()


class AdminDigestThrottle:
    """運営宛「新規業者申込」まとめ通知の送信タイミングを判定するスロットル。

    最初の1件は即時に送る。以降は ``ADMIN_DIGEST_MIN_INTERVAL_SECONDS``
    （3時間）ごとに1回、その間に届いた件数をまとめて送る。1件ごとに送ると
    申込のバーストがそのまま運営宛メールのバーストになり、受付確認メールの
    全体上限と合わせて Brevo の送信枠を圧迫するため。

    ``clock`` を注入できる（テストで ``FakeClock`` を使うため。既定は
    ``time.monotonic``）。
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._pending_count = 0
        self._last_sent_at: float | None = None
        self._timer = _OneShotTimer()

    def record_new_application(self) -> int:
        """新規申込1件を記録し、いま送るべき件数を返す（0なら保留のみ）。

        毎回の呼び出し時点で「前回送信から ``ADMIN_DIGEST_MIN_INTERVAL_SECONDS``
        以上経過しているか」を判定するため、申込が絶えず届く限りタイマーの
        発火を待たずに次の申込到着時点でまとめて送信できる。申込が途切れた
        場合の保険として、次に送るべき時刻にタイマーを張る（``_on_timer_fire``）。
        """
        now = self._clock()
        self._pending_count += 1
        if self._last_sent_at is None:
            return self._flush(now)
        elapsed = now - self._last_sent_at
        if elapsed >= ADMIN_DIGEST_MIN_INTERVAL_SECONDS:
            return self._flush(now)
        remaining = ADMIN_DIGEST_MIN_INTERVAL_SECONDS - elapsed
        self._timer.arm_if_idle(remaining, self._on_timer_fire)
        return 0

    def replay(self, ages: list[float]) -> None:
        """過去の申込（何秒前かの古い順）から、前回の送信時刻と保留件数を復元する（起動時用）。

        再起動前もプロセスが動いていて、タイマーの期限が来た分は送信済みとみなす
        （メールは出さない）。期限前の保留分は、残り時間でタイマーを張り直す。
        """
        now = self._clock()
        interval = ADMIN_DIGEST_MIN_INTERVAL_SECONDS
        last: float | None = None
        pending = 0
        for age_seconds in ages:
            at = now - age_seconds
            if pending and last is not None and at - last >= interval:
                last, pending = last + interval, 0
            pending += 1
            if last is None or at - last >= interval:
                last, pending = at, 0
        if pending and last is not None and now - last >= interval:
            last, pending = last + interval, 0
        self._last_sent_at = last
        self._pending_count = pending
        if pending and last is not None:
            self._timer.arm_if_idle(interval - (now - last), self._on_timer_fire)

    def _flush(self, now: float) -> int:
        count = self._pending_count
        self._pending_count = 0
        self._last_sent_at = now
        self._timer.cancel()
        return count

    def _on_timer_fire(self) -> None:
        """申込が途切れて次の ``record_new_application`` が来なかった場合の保険。"""
        now = self._clock()
        if self._last_sent_at is not None:
            elapsed = now - self._last_sent_at
            if elapsed < ADMIN_DIGEST_MIN_INTERVAL_SECONDS:
                # 期限前の早期発火（Windows の時計分解能）。まだなら張り直す。
                self._timer.arm_if_idle(
                    ADMIN_DIGEST_MIN_INTERVAL_SECONDS - elapsed, self._on_timer_fire
                )
                return
        if self._pending_count <= 0:
            return  # 保留0件なら何もしない。
        count = self._flush(now)
        _spawn(send_admin_digest(count))

    def cancel_timer(self) -> None:
        """テスト専用: 内部タイマーを止める（``reset_state_for_tests`` から呼ぶ）。"""
        self._timer.cancel()


@dataclass(frozen=True)
class MailPlan:
    """``plan_mail_after_application_saved`` の判定結果。"""

    #: 申込者宛の受付確認メールを送るか。
    send_receipt: bool
    #: 運営宛のまとめ通知として今すぐ送るべき件数（0なら送らない＝保留のみ）。
    admin_digest_count: int


_receipt_gate = ReceiptMailGate()
_admin_digest_throttle = AdminDigestThrottle()


def plan_mail_after_application_saved(
    *, contact_email: str, application_id: uuid.UUID
) -> MailPlan:
    """業者事前申込の commit 成功後に**1回だけ**呼ぶ（同期関数・await を含まない）。

    ``ReceiptMailGate.evaluate`` と ``AdminDigestThrottle.record_new_application``
    はいずれも同期実装であり、呼び出し中に他のコルーチンへ制御が渡らないことで
    判定（peek）と記録（hit・pending_count 加算）の原子性を保証する
    （``app.core.rate_limit.InMemoryRateLimitStore`` のクラス docstring にある
    並行性の前提と同じ）。

    呼び出し元（``app.api.v1.endpoints.operator_applications``）は commit
    成功後にちょうど1回だけ呼ぶこと。2回以上
    呼ぶと同一申込を複数件として数えてしまい、呼ばないと送信判定自体が
    行われない（本関数はメール送信の上限判定のみを担い、申込データの保存の
    成否には関与しない＝上限到達時も申込は保存済みのまま拒否しない）。
    """
    send_receipt = _receipt_gate.evaluate(
        contact_email=contact_email, application_id=application_id
    )
    admin_digest_count = _admin_digest_throttle.record_new_application()
    return MailPlan(send_receipt=send_receipt, admin_digest_count=admin_digest_count)


async def restore_from_db(session: AsyncSession) -> int:
    """起動時（リクエストを受け付ける前）に、直近の申込から上限の状態を復元する。

    読むのは contact_email と created_at の2列だけ。戻り値は数え直した申込の件数。
    退会で宛先が消された行（空文字）は、別々の宛先として全体の件数にだけ効かせる。
    DB の読み取りに失敗した場合は例外をそのまま上げる（呼び出し元が空の状態で続行する）。
    """
    now = datetime.now(timezone.utc)
    rows = (
        await session.execute(
            select(OperatorApplication.contact_email, OperatorApplication.created_at)
            .where(
                OperatorApplication.created_at
                >= now - timedelta(seconds=RESTORE_LOOKBACK_SECONDS)
            )
            .order_by(OperatorApplication.created_at.desc())
            .limit(RESTORE_MAX_ROWS)
        )
    ).all()
    history: list[tuple[str, float]] = []
    for index, (contact_email, created_at) in enumerate(reversed(rows)):
        if created_at.tzinfo is None:  # SQLite はタイムゾーンを落とす（値は UTC）。
            created_at = created_at.replace(tzinfo=timezone.utc)
        age_seconds = max((now - created_at).total_seconds(), 0.0)
        history.append((contact_email or f"erased-{index}", age_seconds))
    _receipt_gate.replay(history)
    _admin_digest_throttle.replay([age for _email, age in history])
    return len(history)


async def send_admin_digest(new_application_count: int) -> None:
    """運営宛（``ADMIN_EMAILS`` 全員）へ、新規申込のまとめ通知を1通ずつ送る。

    ``AdminDigestThrottle`` が「送るべき」と判定したタイミングで
    background task として呼ばれる想定。宛先が空なら送信できないため
    WARNING を出して終える。1宛先の送信失敗が他の宛先への送信を止めない
    よう、宛先ごとに try/except で囲む（宛先は ``mask_email`` でログに出す。
    ``notify._send`` 自体は例外を投げない設計だが、想定外の例外からの
    保険として囲む）。
    """
    admin_emails = get_settings().admin_emails
    if not admin_emails:
        logger.warning(
            "operator_application_mail_limits: ADMIN_EMAILS が未設定のため、"
            "新規業者申込のまとめ通知（%d件）を送信できません。",
            new_application_count,
        )
        return
    for admin_email in admin_emails:
        try:
            await notify.send_operator_application_admin_digest(
                admin_email, new_application_count
            )
        except Exception as exc:
            logger.error(
                "operator_application_mail_limits: 運営宛まとめ通知の送信に失敗しました"
                " - to=%s %s",
                mask_email(admin_email),
                describe_exception(exc),
                exc_info=True,
            )


def _spawn(coro) -> None:  # noqa: ANN001 -- asyncio コルーチン
    """バックグラウンドで実行する（テストで差し替える口。既定は alerts.fire_and_forget）。"""
    alerts.fire_and_forget(coro)


def reset_state_for_tests(clock: Callable[[], float] = time.monotonic) -> None:
    """テスト専用: 内部タイマーを止め、ゲート・スロットルをまっさらに作り直す。"""
    global _receipt_gate, _admin_digest_throttle
    _receipt_gate.cancel_timers()
    _admin_digest_throttle.cancel_timer()
    _receipt_gate = ReceiptMailGate(clock=clock)
    _admin_digest_throttle = AdminDigestThrottle(clock=clock)

"""運営向けアラート通知（障害・異常時に運営へ知らせる）。

顧客向け通知（notify.py / line_notify.py）とは**アカウント・宛先を分離**する:
- メール: Brevo は共用でよいが、差出人名を「カタヅケ監視」にし、宛先は ALERT_EMAILS（運営の監視用）。
- LINE: 顧客向け公式アカウントとは別チャネルのトークン ALERT_LINE_CHANNEL_ACCESS_TOKEN と
  運営の LINE ユーザーID ALERT_LINE_USER_IDS を使う（顧客向け配信枠・友だち一覧に混ぜない）。
- Webhook: ALERT_WEBHOOK_URL（Slack / Discord 互換。{"text": ..., "content": ...} の両方を送る）。

いずれも未設定なら送信をスキップしてログのみ残す（開発・テスト安全側）。送信失敗でも例外を投げない。
同じ key のアラートは ALERT_COOLDOWN_SECONDS の間は再送しない（プロセス内メモリ。多重起動時は
プロセスごとに抑制される＝最大でプロセス数ぶん届く。誤検知より取りこぼしを避ける設計）。

key は固定名・ルートの型（core/alert_middleware.py）・管理者操作の対象ごとで、種類は有限に保つこと。
利用者が自由に変えられる値（実パス・入力値）を key に入れると、値を変えるだけでクールダウンを
回避して運営 LINE の配信枠を使い切れる。覚えておく key の数には上限（_MAX_TRACKED_KEYS）を設け、
超えたら最も前に送った（発報した）key から忘れる（メモリが際限なく増えないようにする安全網）。

クールダウンで抑制した critical / warning は件数を数え、次に送る本文に「この間に n 件」と添える。

復旧通知のある key（``RECOVERABLE_KEYS``）の発報状態だけは DB（alert_states）にも保存し、再起動後の
復旧判定に使う。保存は補助で、送信はそれを待たず、表が無い・DB 障害中でもメモリだけで従来どおり動く
（保存の失敗はログのみ。アラートは出さない＝DB 障害の通知が再帰しない）。
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Literal, TypeVar

import httpx
from sqlalchemy import delete, select

from app.config import get_settings
from app.core.log_throttle import ThrottledLogger
from app.core.masking import mask_sensitive_in_text

logger = logging.getLogger(__name__)

#: info は「復旧・解消」の知らせ（件名タグは RECOVERED）。
Severity = Literal["critical", "warning", "info"]
_SEVERITY_TAG: dict[str, str] = {"critical": "🚨【Critical】", "warning": "⚠️【Warning】", "info": "✅【Recovered】"}
_SEVERITY_SUBJECT: dict[str, str] = {"critical": "CRITICAL", "warning": "WARNING", "info": "RECOVERED"}

_BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email"
_LINE_PUSH_ENDPOINT = "https://api.line.me/v2/bot/message/push"
_ALERT_TEXT_MAX = 1800  # LINE の 1 メッセージ上限(5000)より十分小さく、可読性を優先

#: ``_State`` の last_sent_at・active それぞれに覚えておく key の上限。現在の key は固定名・
#: ルートの型（約100）・管理者操作の対象ごとで、通常の運用では届かない。
_MAX_TRACKED_KEYS = 1024

#: 復旧通知（``resolve_alert``）がある固定 key。DB へ保存するのはこれだけ。``resolve_alert`` を呼ぶ
#: key を増やすときはここにも足す（足さないと再起動後の復旧通知が出ない。テストで照合している）。
RECOVERABLE_KEYS: frozenset[str] = frozenset(
    {
        "5xx-burst",
        "admin_audit_failed",
        "notify_brevo_send_failed",
        "reminder_all_unreachable",
        "reminder_dispatch_failed",
        "reminders_loop_failed",
    }
)
#: 保存した発報状態の寿命（最後の発報から）。超えた分は復元せず消す（何日も前の異常の復旧通知が
#: 突然届かないようにする）。対象が少ないと次の成功まで数日空くリマインドを考えて 7 日。
_STATE_TTL = timedelta(days=7)
_DB_TIMEOUT_SECONDS = 5.0
#: 復元に失敗したとき（DB 障害・表が未作成）に、次に試すまでの間隔。
_RESTORE_RETRY_SECONDS = 60.0

_TrackedValue = TypeVar("_TrackedValue")


@dataclass
class _State:
    #: key → 最後に送った時刻。送るたびに末尾へ付け直す（先頭が最も前に送った key）。
    last_sent_at: dict[str, float] = field(default_factory=dict)
    #: critical / warning を送った（またはクールダウンで抑制した）key → 最後に発報した時刻（UTC）。
    #: ``resolve_alert`` が「復旧」を送る根拠になる（発報していないものの復旧は送らない）。
    #: critical / warning の send_alert が呼ばれるたびに（クールダウンで抑制した場合も）末尾へ
    #: 付け直す（先頭が、最も長く同じ異常の知らせが来ていない key）。
    active: dict[str, datetime] = field(default_factory=dict)
    #: key → 前回の送信以降にクールダウンで抑制した（または届けられなかった）件数。
    suppressed: dict[str, int] = field(default_factory=dict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass
class _Persistence:
    #: アプリの起動（lifespan）で有効にする。無効の間はメモリだけで動く。
    enabled: bool = False
    restored: bool = False
    next_restore_at: float = 0.0
    restore_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    #: DB への書き込みを1本ずつにする（書く内容は実行時点のメモリなので、順序が入れ替わらない）。
    write_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    #: 書き込み待ちの key（同じ key の Task を積み上げない）。
    pending: set[str] = field(default_factory=set)
    restore_task: asyncio.Task | None = None
    write_tasks: set[asyncio.Task] = field(default_factory=set)


_state = _State()
_persist = _Persistence()
_persist_warning_throttle = ThrottledLogger()

#: 上限を超えて key を忘れたときの警告の間引き（key を作る側の誤りで毎回出続けないように）。
_eviction_warning_throttle = ThrottledLogger()
#: 上限を超えて忘れた key のプロセス内累計（間引いた分も次に出る警告に含める）。
_evicted_key_count = 0

#: fire_and_forget が生成した Task の強参照。``asyncio.create_task`` の戻り値を
#: 保持しないと、イベントループは Task を弱参照でしか持たないため GC に回収されて
#: アラートが送られないまま静かに消えることがある（CPython の既知の落とし穴）。
#: 完了時に done コールバックで自身を取り除く（集合が無限に増えない）。
_inflight_tasks: set[asyncio.Task] = set()


def _truncate(text: str, limit: int = _ALERT_TEXT_MAX) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def reset_state_for_tests() -> None:
    """テスト専用: クールダウン状態と発報中の key を初期化する（プロセスの再起動に相当）。"""
    global _evicted_key_count, _persist
    _state.last_sent_at.clear()
    _state.active.clear()
    _state.suppressed.clear()
    _persist = _Persistence()
    _persist_warning_throttle.reset()
    _evicted_key_count = 0
    _eviction_warning_throttle.reset()


def _remember_key(tracked: dict[str, _TrackedValue], key: str, value: _TrackedValue) -> None:
    """key を末尾（最新）へ付け直し、上限を超えた分を先頭（最も古い）から忘れる。

    ``_state.lock`` を持った状態で呼ぶこと。忘れた key は、last_sent_at なら次の同じ key の
    アラートを抑制できなくなるだけ（多めに届く側）、active なら復旧の通知が出なくなる。
    どちらも上限に届くのは key を作る側の誤りなので、間引いた警告で知らせる。
    """
    global _evicted_key_count
    tracked.pop(key, None)
    tracked[key] = value
    evicted = 0
    while len(tracked) > _MAX_TRACKED_KEYS:
        del tracked[next(iter(tracked))]
        evicted += 1
    if evicted:
        _evicted_key_count += evicted
        total_evicted = _evicted_key_count
        _eviction_warning_throttle.emit(
            lambda: logger.warning(
                "alerts: 覚えておく key が上限 %s 件を超えたため古いものから忘れました"
                "（key に利用者の入力等が入っていないか確認。プロセス内累計 %s 件）",
                _MAX_TRACKED_KEYS,
                total_evicted,
            )
        )


def _warn_persistence(action: str, exc: Exception) -> None:
    """発報状態の保存・復元の失敗をログに残す（例外の型だけ。アラートは出さない）。"""
    name = type(exc).__name__
    _persist_warning_throttle.emit(
        lambda: logger.warning("alerts: 発報状態の%sに失敗（メモリのみで継続） - %s", action, name)
    )


async def _load_states() -> list[tuple[str, datetime, int]]:
    # DB 層はここでだけ読み込む（アラートの送信経路を DB の初期化に依存させない）。
    from app.db.models.alert_state import AlertState
    from app.db.session import get_background_session_factory

    cutoff = datetime.now(timezone.utc) - _STATE_TTL
    async with get_background_session_factory()() as session:
        await session.execute(delete(AlertState).where(AlertState.last_seen_at < cutoff))
        rows = (
            await session.execute(
                select(AlertState.key, AlertState.last_seen_at, AlertState.suppressed_count)
                .where(AlertState.key.in_(sorted(RECOVERABLE_KEYS)))
                .order_by(AlertState.last_seen_at)
            )
        ).all()
        await session.commit()
    return [(row[0], row[1], row[2]) for row in rows]


async def _write_state(key: str, raised_at: datetime | None, suppressed: int) -> None:
    from app.db.models.alert_state import AlertState
    from app.db.session import get_background_session_factory

    async with get_background_session_factory()() as session:
        if raised_at is None:
            await session.execute(delete(AlertState).where(AlertState.key == key))
        else:
            await session.merge(AlertState(key=key, last_seen_at=raised_at, suppressed_count=suppressed))
        await session.commit()


async def restore_state() -> None:
    """保存した発報状態を一度だけメモリへ戻す。例外は投げない（失敗したら間隔を空けて再試行）。"""
    if not _persist.enabled or _persist.restored:
        return
    async with _persist.restore_lock:
        if _persist.restored or time.monotonic() < _persist.next_restore_at:
            return
        try:
            rows = await asyncio.wait_for(_load_states(), _DB_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001 -- 永続化は補助
            _persist.next_restore_at = time.monotonic() + _RESTORE_RETRY_SECONDS
            _warn_persistence("復元", exc)
            return
        async with _state.lock:
            for key, raised_at, suppressed in rows:
                if key not in _state.active:
                    _remember_key(_state.active, key, raised_at)
                if suppressed:
                    _remember_key(_state.suppressed, key, max(suppressed, _state.suppressed.get(key, 0)))
        _persist.restored = True


async def _sync_state(key: str) -> None:
    """key の今のメモリ上の状態を DB へ反映する（発報中なら保存、そうでなければ削除）。"""
    # 復元より先に書くと、保存済みの件数を 0 で上書きしてしまう。
    await restore_state()
    async with _persist.write_lock:
        _persist.pending.discard(key)
        try:
            await asyncio.wait_for(
                _write_state(key, _state.active.get(key), _state.suppressed.get(key, 0)),
                _DB_TIMEOUT_SECONDS,
            )
        except Exception as exc:  # noqa: BLE001 -- 永続化は補助
            _warn_persistence("保存", exc)


def _schedule_sync(key: str) -> None:
    """保存を裏で行う（呼び出し元の送信・リクエストを待たせない）。"""
    if not _persist.enabled or key not in RECOVERABLE_KEYS or key in _persist.pending:
        return
    task = fire_and_forget(_sync_state(key))
    if task is not None:
        _persist.pending.add(key)
        _persist.write_tasks.add(task)
        task.add_done_callback(_persist.write_tasks.discard)


def _schedule_restore() -> None:
    if not _persist.enabled or _persist.restored or time.monotonic() < _persist.next_restore_at:
        return
    if _persist.restore_task is None or _persist.restore_task.done():
        _persist.restore_task = fire_and_forget(restore_state())


def enable_persistence() -> None:
    """発報状態の DB 保存を有効にし、裏で復元する（アプリの起動時に呼ぶ）。"""
    _persist.enabled = True
    _schedule_restore()


async def flush_persistence() -> None:
    """書き込み中の発報状態を待つ（停止時。最大 ``_DB_TIMEOUT_SECONDS`` 秒）。"""
    if _persist.write_tasks:
        await asyncio.wait(set(_persist.write_tasks), timeout=_DB_TIMEOUT_SECONDS)


def _with_suppressed_note(body: str, count: int) -> str:
    """抑制した件数を本文の先頭に添える（末尾は長い本文だと切り詰められる）。"""
    if not count:
        return body
    return f"※この間に {count} 件の同じアラートを抑制しました（抑制した分の内容はログを確認）。\n\n{body}"


def is_active(key: str) -> bool:
    """その key の異常アラートが発報中（復旧をまだ送っていない）か。"""
    _schedule_restore()  # 起動時の復元に失敗していた場合のやり直し（通常は何もしない）
    return key in _state.active


async def resolve_alert(key: str, title: str, body: str) -> bool:
    """異常が解消したことを運営へ知らせる（severity=info・件名タグ RECOVERED）。

    ``send_alert`` で同じ ``key`` の critical / warning を発報していた場合にだけ送る。
    発報していない（＝運営が異常を知らされていない）状態で復旧だけ届くのはノイズなので
    送らない。戻り値は「復旧通知を出したか」。``RECOVERABLE_KEYS`` の発報は DB に残るため、
    再起動をまたいでも復旧を送れる（``_STATE_TTL`` を過ぎたものは除く）。どのチャネルでも
    送れなかった（クールダウン中を含む）ときは発報中のままにし、次の呼び出しで送り直す。
    """
    await restore_state()
    async with _state.lock:
        raised_at = _state.active.pop(key, None)
        if raised_at is None:
            return False
        suppressed = _state.suppressed.pop(key, 0)
    delivered = await send_alert(
        title, _with_suppressed_note(body, suppressed), severity="info", key=f"{key}:recovered"
    )
    if not delivered:
        async with _state.lock:
            if key not in _state.active:
                _remember_key(_state.active, key, raised_at)
            if suppressed:
                _remember_key(_state.suppressed, key, _state.suppressed.get(key, 0) + suppressed)
    _schedule_sync(key)
    return True


def _format_text(title: str, body: str, severity: Severity) -> str:
    tag = _SEVERITY_TAG.get(severity, _SEVERITY_TAG["warning"])
    settings = get_settings()
    env = settings.app_env
    commit = settings.render_git_commit[:7] if settings.render_git_commit else "-"
    return _truncate(f"{tag} カタヅケ監視\n{title}\n\n{body}\n\n環境: {env} / commit: {commit}")


async def _send_email(subject: str, text: str) -> bool:
    settings = get_settings()
    recipients = settings.alert_emails
    if not settings.brevo_api_key or not recipients:
        logger.info("alerts: メール送信スキップ（BREVO_API_KEY または ALERT_EMAILS 未設定） - %s", subject)
        return False
    html = (
        '<div style="font-family:sans-serif;max-width:640px;margin:0 auto;padding:24px;">'
        '<h2 style="color:#b91c1c;margin:0 0 12px;">カタヅケ監視アラート</h2>'
        f'<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.7;">{_escape(text)}</pre>'
        "</div>"
    )
    payload = {
        "sender": {"email": settings.alert_mail_from or settings.mail_from, "name": "カタヅケ監視"},
        "to": [{"email": e} for e in recipients],
        "subject": subject,
        "htmlContent": html,
    }
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            res = await client.post(_BREVO_ENDPOINT, json=payload, headers={"api-key": settings.brevo_api_key})
            res.raise_for_status()
        return True
    except Exception as exc:  # noqa: BLE001 -- 通知失敗で本処理を止めない
        logger.error("alerts: メール送信失敗（処理は継続） - %s", exc)
        return False


def _escape(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


async def _send_line(text: str) -> bool:
    settings = get_settings()
    token = settings.alert_line_channel_access_token
    user_ids = settings.alert_line_user_ids
    if not token or not user_ids:
        logger.info("alerts: LINE送信スキップ（ALERT_LINE_CHANNEL_ACCESS_TOKEN または ALERT_LINE_USER_IDS 未設定）")
        return False
    ok = True
    async with httpx.AsyncClient(timeout=10.0) as client:
        for uid in user_ids:
            try:
                res = await client.post(
                    _LINE_PUSH_ENDPOINT,
                    json={"to": uid, "messages": [{"type": "text", "text": text}]},
                    headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                )
                res.raise_for_status()
            except Exception as exc:  # noqa: BLE001
                ok = False
                logger.error("alerts: LINE送信失敗（処理は継続） - %s", exc)
    return ok


async def _send_webhook(text: str) -> bool:
    settings = get_settings()
    url = settings.alert_webhook_url
    if not url:
        return False
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            # Slack Incoming Webhook は "text"、Discord Webhook は "content" を読む。両方入れて互換にする。
            res = await client.post(url, json={"text": text, "content": text})
            res.raise_for_status()
        return True
    except Exception as exc:  # noqa: BLE001
        # httpx の例外文には送信先 URL がそのまま入る。Webhook の URL はそれ自体が投稿権限を持つ
        # 秘密値のため、ログには例外の種類と HTTP ステータスだけを残す。
        logger.error(
            "alerts: Webhook送信失敗（処理は継続） - %s status=%s",
            type(exc).__name__,
            exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else "-",
        )
        return False


async def send_alert(
    title: str,
    body: str,
    *,
    severity: Severity = "critical",
    key: str | None = None,
) -> bool:
    """運営へアラートを送る。key が同じものはクールダウン中は再送しない。

    戻り値はいずれかのチャネルで送信できたか。未設定・失敗でも例外は投げない。
    """
    settings = get_settings()
    dedupe_key = key or title
    now = time.monotonic()
    suppressed = 0
    async with _state.lock:
        # 異常（critical / warning）は「発報中」として記録する。クールダウンで抑制した場合も
        # 異常自体は続いているので記録する（後で resolve_alert が復旧を送れるように）。
        if severity != "info":
            _remember_key(_state.active, dedupe_key, datetime.now(timezone.utc))
        last = _state.last_sent_at.get(dedupe_key)
        if last is not None and now - last < settings.alert_cooldown_seconds:
            logger.info("alerts: クールダウン中のため抑制 - key=%s", mask_sensitive_in_text(dedupe_key))
            if severity != "info":
                _remember_key(_state.suppressed, dedupe_key, _state.suppressed.get(dedupe_key, 0) + 1)
                _schedule_sync(dedupe_key)
            return False
        _remember_key(_state.last_sent_at, dedupe_key, now)
        if severity != "info":
            suppressed = _state.suppressed.pop(dedupe_key, 0)
            # 異常を知らせ直したので、直前の復旧通知のクールダウンで次の復旧を抑制しない。
            _state.last_sent_at.pop(f"{dedupe_key}:recovered", None)
            _schedule_sync(dedupe_key)

    text = _format_text(title, _with_suppressed_note(body, suppressed), severity)
    subject = f"[カタヅケ監視][{_SEVERITY_SUBJECT.get(severity, severity.upper())}] {title}"
    # 本文には運営が照合に使う email=... が入る（LINE・メールへはそのまま送る）。ログは第三者の基盤に
    # 7日残るため、ログに書く分だけマスクする（5xx・未処理例外の発生箇所は、実パスではなくルートの型で
    # 本文に入る＝写真の storage_key は含まない。core/alert_middleware.py）。
    logger.warning("alerts: %s", mask_sensitive_in_text(text).replace("\n", " | "))
    # 3チャネルは**同時**に走らせる（直列にしない）。アラートの主因の1つが
    # 「Brevo が枠切れ・キー失効でメールを送れない」ことであり（r6 H-3）、
    # メールの成否や遅延に LINE / Webhook を巻き込ませないため。gather の引数順は
    # 「Brevo 非依存の経路を先に置く」という意図の明示（実行は並行）。
    results = await asyncio.gather(
        _send_line(text),
        _send_webhook(text),
        _send_email(subject, text),
        return_exceptions=True,
    )
    delivered = any(r is True for r in results)
    if not delivered and severity != "info":
        # この回もどこにも届いていないので、次に送る本文の件数に含める。
        async with _state.lock:
            _remember_key(
                _state.suppressed, dedupe_key, _state.suppressed.get(dedupe_key, 0) + suppressed + 1
            )
        _schedule_sync(dedupe_key)
    return delivered


def fire_and_forget(coro) -> asyncio.Task | None:  # noqa: ANN001 -- asyncio コルーチン
    """リクエスト処理を待たせずにアラートを送る（イベントループ上でスケジュール）。"""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        logger.warning("alerts: 実行中のイベントループが無いためアラートを送れません")
        coro.close()
        return None
    task = loop.create_task(coro)
    # 強参照を保持してから done コールバックを付ける（GC 回収による送信取りこぼし防止）。
    _inflight_tasks.add(task)
    task.add_done_callback(_inflight_tasks.discard)
    task.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
    return task

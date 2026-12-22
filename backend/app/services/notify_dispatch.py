"""通知振り分け層 — LINE 連携済みなら LINE Push、未連携/送信失敗ならメールにフォールバックする。

BackgroundTasks はレスポンス送出後（= DBコミット後、セッションクローズ後）に実行される。
ORM オブジェクトをそのまま渡すと detached セッションアクセスで例外化するリスクがあるため、
呼び出し元でプリミティブ値（str | None, str, ...）へ変換してから渡す設計とする。
"""

from __future__ import annotations

import functools
import logging
import time
from typing import Awaitable, Callable, Literal, ParamSpec

from app.services import line_notify, notify

logger = logging.getLogger(__name__)

_P = ParamSpec("_P")

#: dispatch_* の配送結果。BackgroundTasks 経由の呼び出し元は例外化せず握り潰すため
#: 戻り値だけが唯一の成否シグナルになる（line_notify._push / notify._send_raw が
#: 内部で全例外を捕捉して bool/None を返す設計のため、例外の再送出では実運用の
#: 最頻失敗モード＝「黙った False」を検知できない）。
#: - "delivered": LINE Push またはメールのいずれかが実際に届いた。
#: - "failed":    どれか1つ以上を試行したが、すべて失敗した。
#: - "skipped":   試行できる宛先が無かった（未連携かつ仮メール等）。失敗ではない。
#: - "opted_out": 本人がお知らせメールを止めているため送らなかった。宛先の不備ではないので、
#:    「全件 unreachable」の系統障害の判定では数えない（誤報防止）。
DispatchOutcome = Literal["delivered", "failed", "skipped", "opted_out"]
DELIVERED: DispatchOutcome = "delivered"
FAILED: DispatchOutcome = "failed"
SKIPPED: DispatchOutcome = "skipped"
OPTED_OUT: DispatchOutcome = "opted_out"

#: 同一 (transaction_id, recipient_party) への新着メッセージ Push の最小間隔（秒）。
_MESSAGE_PUSH_DEBOUNCE_SECONDS = 300.0

#: 単体テストから差し替えられるよう、モジュール属性として束縛した単調増加クロック。
#: 壁時計（time.time）はNTP補正・DST で巻き戻りうるため、経過時間の判定には使わない。
_monotonic = time.monotonic

#: デバウンス台帳。キー = (transaction_id, recipient_party)、値 = 最終送信時刻（monotonic）。
_MESSAGE_PUSH_LAST_SENT: dict[tuple[str, str], float] = {}

#: 台帳の掃除を走らせるサイズ閾値。毎回 O(n) 走査すると成約数に比例して重くなるため、
#: 一定サイズを超えたときだけ期限切れエントリをまとめて捨てる（償却 O(1)）。
_MESSAGE_PUSH_SWEEP_THRESHOLD = 512


def _outcome(
    *, attempted: bool, delivered: bool, opted_out: bool = False
) -> DispatchOutcome:
    """(試行有無, 到達有無) から :data:`DispatchOutcome` を一意に決める。

    各 dispatch_* に同じ判定を重複させない（delivered → FAILED/SKIPPED の分岐条件を
    1箇所に集約する）。
    """
    if delivered:
        return DELIVERED
    if attempted:
        return FAILED
    return OPTED_OUT if opted_out else SKIPPED


def _sweep_message_push_ledger(now: float) -> None:
    """デバウンス台帳から期限切れ（= 再送可能）エントリを取り除く。"""
    expired = [
        key
        for key, last_sent in _MESSAGE_PUSH_LAST_SENT.items()
        if now - last_sent >= _MESSAGE_PUSH_DEBOUNCE_SECONDS
    ]
    for key in expired:
        _MESSAGE_PUSH_LAST_SENT.pop(key, None)


def _best_effort(
    func: Callable[_P, Awaitable[DispatchOutcome]],
) -> Callable[_P, Awaitable[DispatchOutcome]]:
    """通知起因の例外を BackgroundTask の外へ出さないためのラッパ。

    BackgroundTasks 内で送出された例外は ASGI サーバのタスクグループまで伝播し、
    レスポンス送出後の 500 化やワーカーのエラーログ汚染を招く。通知はベストエフォート
    であり業務処理の成否とは独立なので、ここで捕捉して構造化ログに残すだけに留める。

    戻り値を使うのは同期的に await する reminders.py だけ。BackgroundTasks 経由の
    呼び出し元は戻り値を無視してよい（fire-and-forget のため受け取り先が無い）。
    """

    @functools.wraps(func)
    async def _wrapper(*args: _P.args, **kwargs: _P.kwargs) -> DispatchOutcome:
        try:
            return await func(*args, **kwargs)
        except Exception:
            # 宛先そのもの（line_user_id / email）は本文へ出さない。引数位置は
            # 各 dispatch_* で第1引数=line_user_id に統一済みのため、関数名のみで
            # 十分に切り分け可能。
            logger.exception("notify_dispatch: 通知処理で例外（処理は継続） - %s", func.__name__)
            return FAILED

    return _wrapper


@_best_effort
async def dispatch_bid_selected(
    line_user_id: str | None, email: str, transaction_id: str, amount: int
) -> DispatchOutcome:
    """③ 落札通知（業者宛）。LINE優先・失敗/未連携時はメールにフォールバック。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_bid_selected(line_user_id, transaction_id, amount)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_bid_selected(email, transaction_id, amount)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_case_created(
    line_user_id: str | None, email: str, case_id: str
) -> DispatchOutcome:
    """① 案件登録完了通知（依頼者宛）。LINE優先・失敗/未連携時はメールにフォールバック。

    r6-verify-web A1 対応: 従来 cases.py が notify.send_case_created を直呼びしており、
    LINE専用ユーザー（仮メール保持者）には出品直後の通知が LINE・メールとも届いて
    いなかった。他イベントと同じ dispatch 規約へ揃える。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_case_created(line_user_id, case_id)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_case_created(email, case_id)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_operator_verified(
    line_user_id: str | None, email: str, company_name: str, active: bool
) -> DispatchOutcome:
    """業者の入札可否切替の通知（業者宛・r6 H3）。LINE優先・失敗/未連携時はメール。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_operator_verified(line_user_id, active)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_operator_verified(email, company_name, active)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_account_unsuspended(
    line_user_id: str | None, email: str | None, party: Literal["user", "operator"]
) -> DispatchOutcome:
    """アカウント停止の解除通知（本人宛・r6 H1）。LINE優先・失敗/未連携時はメール。

    停止（suspend）側は理由開示の是非が運用ポリシー判断のため通知しない。解除は
    本人が復帰を知る手段が他に無いため必ず送る。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_account_unsuspended(line_user_id, party)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_account_unsuspended(email, party)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_bank_account_changed(
    line_user_id: str | None, email: str, action: str
) -> DispatchOutcome:
    """振込先口座の登録・変更・削除の本人通知（security review M-1 / 再レビュー A）。

    不正な書き換えの早期検知が目的のため、他の通知と異なりフォールバックではなく
    **LINE Push とメールの両方** に送る（LINE 専用ユーザーは仮メールのためメール側は
    自動的にスキップされ、LINE Push が唯一の通知経路になる）。

    delivered は「少なくとも片方届いた」意味（フォールバックではないため、早期
    return は入れない＝両方に必ず試行する）。
    """
    line_ok = False
    if line_user_id:
        line_ok = await line_notify.push_bank_account_changed(line_user_id, action)
    mail_ok = False
    mail_attempted = not notify.is_placeholder_email(email)
    if mail_attempted:
        mail_ok = await notify.send_bank_account_changed(email, action)
    attempted = bool(line_user_id) or mail_attempted
    delivered = line_ok or mail_ok
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_password_changed(
    line_user_id: str | None, email: str | None
) -> DispatchOutcome:
    """パスワード再設定の完了通知（本人宛・security review M-2）。

    ``dispatch_bank_account_changed`` と同じく、不正な再設定の早期検知が目的のため
    フォールバックではなく **LINE Push とメールの両方** に送る（LINE 専用の仮メール・
    退会トムストンは ``is_placeholder_email`` でメール側を飛ばす）。お知らせメールの
    受信設定（オプトアウト）には従わない（セキュリティ上の通知のため）。
    """
    line_ok = False
    if line_user_id:
        line_ok = await line_notify.push_password_changed(line_user_id)
    mail_ok = False
    mail_attempted = bool(email) and not notify.is_placeholder_email(email)
    if mail_attempted:
        mail_ok = await notify.send_password_changed(email)
    attempted = bool(line_user_id) or mail_attempted
    return _outcome(attempted=attempted, delivered=line_ok or mail_ok)


@_best_effort
async def dispatch_bid_lost(
    line_user_id: str | None, email: str, case_id: str, prefecture: str, city: str, purpose: str
) -> DispatchOutcome:
    """落札通知（落選業者宛）。LINE優先・失敗/未連携時はメールにフォールバック。

    案件情報（地域・利用目的）を本文に含める（M7対応。案件を横断入札している
    業者が「どの案件が落選したか」を判別できるようにするため）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_bid_lost(line_user_id, case_id, prefecture, city, purpose)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_bid_lost(email, case_id, prefecture, city, purpose)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_reduction_requested(
    line_user_id: str | None, email: str | None, case_id: str, amount: int
) -> DispatchOutcome:
    """減額申請の受付通知（依頼者宛）。LINE優先・失敗/未連携時はメールにフォールバック（ADD-2対応）。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_reduction_requested(line_user_id, case_id, amount)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_reduction_requested(email, case_id, amount)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_reduction_decided(
    line_user_id: str | None, email: str, transaction_id: str, approved: bool, amount: int
) -> DispatchOutcome:
    """減額申請の承認／却下結果通知（申請業者宛）。LINE優先・失敗/未連携時はメールにフォールバック（H2対応）。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_reduction_decided(line_user_id, transaction_id, approved, amount)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_reduction_decided(email, transaction_id, approved, amount)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_transaction_cancelled(
    line_user_id: str | None,
    email: str | None,
    transaction_id: str,
    recipient_party: Literal["user", "operator"],
) -> DispatchOutcome:
    """成約キャンセル通知（相手方宛）。LINE優先・失敗/未連携時はメールにフォールバック（ADD-1対応）。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_transaction_cancelled(line_user_id, transaction_id, recipient_party)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_transaction_cancelled(email, transaction_id, recipient_party)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_transaction_cancelled_by_admin(
    line_user_id: str | None,
    email: str | None,
    transaction_id: str,
    recipient_party: Literal["user", "operator"],
) -> DispatchOutcome:
    """運営による成約強制終了の通知（当事者双方宛・r8-M5）。LINE優先・メールへフォールバック。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_transaction_cancelled_by_admin(
            line_user_id, transaction_id, recipient_party
        )
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_transaction_cancelled_by_admin(
        email, transaction_id, recipient_party
    )
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_schedule_confirmed(
    line_user_id: str | None, email: str, transaction_id: str, visit_date: str
) -> DispatchOutcome:
    """訪問日程確定通知（業者宛）。LINE優先・失敗/未連携時はメールにフォールバック。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_schedule_confirmed(line_user_id, transaction_id, visit_date)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_schedule_confirmed(email, transaction_id, visit_date)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_bid_received(
    line_user_id: str | None,
    email: str | None,
    case_id: str,
    company_name: str,
    amount: int,
    email_notify_opt_in: bool = True,
) -> DispatchOutcome:
    """新規入札通知（依頼者宛）。LINE優先・失敗/未連携時はメールにフォールバック。

    LINE専用ユーザーの仮メール（実メール未設定）宛には送信しない判定は、呼び出し元では
    なくここへ集約する（LINE連携済みなら仮メールでも LINE には届けるため）。

    ``email_notify_opt_in``（お知らせメール受け取り設定・既定 True＝従来どおり）が
    False のユーザーには、LINE 未連携／LINE失敗時のメールフォールバックのみを
    スキップする（LINE Push の可否には一切影響しない）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_bid_received(line_user_id, case_id, company_name, amount)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    if not email_notify_opt_in:
        logger.info(
            "notify_dispatch: お知らせメール受信オプトアウトのためスキップ - case_id=%s - %s",
            case_id,
            "dispatch_bid_received",
        )
        return _outcome(attempted=attempted, delivered=False, opted_out=True)
    attempted = True
    delivered = await notify.send_bid_received(email, case_id, company_name, amount)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_bid_updated(
    line_user_id: str | None,
    email: str | None,
    case_id: str,
    company_name: str,
    old_amount: int,
    new_amount: int,
    email_notify_opt_in: bool = True,
) -> DispatchOutcome:
    """入札額の引き上げ通知（依頼者宛）。LINE優先・失敗/未連携時はメールにフォールバック。

    dispatch_bid_received と同じ理由で、仮メール判定はここへ集約する
    （LINE連携済みなら仮メールでも LINE には届けるため）。

    ``email_notify_opt_in``（既定 True）が False のユーザーには、LINE 未連携／
    LINE失敗時のメールフォールバックのみをスキップする（LINE Push には影響しない。
    security review M-2対応: dispatch_bid_received / dispatch_no_bid_reminder /
    dispatch_bids_pending_reminder と同じ4種目の対象）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_bid_updated(
            line_user_id, case_id, company_name, old_amount, new_amount
        )
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    if not email_notify_opt_in:
        logger.info(
            "notify_dispatch: お知らせメール受信オプトアウトのためスキップ - case_id=%s - %s",
            case_id,
            "dispatch_bid_updated",
        )
        return _outcome(attempted=attempted, delivered=False, opted_out=True)
    attempted = True
    delivered = await notify.send_bid_updated(email, case_id, company_name, old_amount, new_amount)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_visit_overdue(
    line_user_id: str | None,
    email: str | None,
    transaction_id: str,
    recipient_party: Literal["user", "operator"],
) -> DispatchOutcome:
    """訪問日超過リマインド（当事者宛・r12 決定3）。LINE優先・未連携/失敗時はメール。

    二重送信の防止は呼び出し元（services/reminders.py）が
    ``transactions.overdue_reminded_at`` で担保する。ここでは行わない
    （dispatch_message_received のメモリ台帳と違い、DB に永続する印を使うため
     プロセス再起動・複数インスタンスでも重複しない）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_visit_overdue(line_user_id, transaction_id, recipient_party)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_visit_overdue(email, transaction_id, recipient_party)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_no_bid_reminder(
    line_user_id: str | None,
    email: str | None,
    case_id: str,
    email_notify_opt_in: bool = True,
) -> DispatchOutcome:
    """入札ゼロ放置リマインド（依頼者宛・r12 決定3）。LINE優先・未連携/失敗時はメール。

    ``email_notify_opt_in``（既定 True）が False のユーザーには、LINE 未連携／
    LINE失敗時のメールフォールバックのみをスキップする（LINE Push には影響しない）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_no_bid_reminder(line_user_id, case_id)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    if not email_notify_opt_in:
        logger.info(
            "notify_dispatch: お知らせメール受信オプトアウトのためスキップ - case_id=%s - %s",
            case_id,
            "dispatch_no_bid_reminder",
        )
        return _outcome(attempted=attempted, delivered=False, opted_out=True)
    attempted = True
    delivered = await notify.send_no_bid_reminder(email, case_id)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_bids_pending_reminder(
    line_user_id: str | None,
    email: str | None,
    case_id: str,
    email_notify_opt_in: bool = True,
) -> DispatchOutcome:
    """入札未決定リマインド（依頼者宛）。LINE優先・未連携/失敗時はメール。

    二重送信の防止は呼び出し元（services/reminders.py）が
    ``cases.bids_pending_reminded_at`` で担保する（dispatch_no_bid_reminder と同じ）。

    ``email_notify_opt_in``（既定 True）が False のユーザーには、LINE 未連携／
    LINE失敗時のメールフォールバックのみをスキップする（LINE Push には影響しない）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_bids_pending_reminder(line_user_id, case_id)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    if not email_notify_opt_in:
        logger.info(
            "notify_dispatch: お知らせメール受信オプトアウトのためスキップ - case_id=%s - %s",
            case_id,
            "dispatch_bids_pending_reminder",
        )
        return _outcome(attempted=attempted, delivered=False, opted_out=True)
    attempted = True
    delivered = await notify.send_bids_pending_reminder(email, case_id)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_message_received(
    line_user_id: str | None,
    transaction_id: str,
    recipient_party: Literal["user", "operator"],
    *,
    email: str | None = None,
    email_notify_opt_in: bool = True,
    unread_pending: bool = False,
) -> DispatchOutcome:
    """新着チャットメッセージ通知（当事者宛）。LINE優先・同一宛先は5分に1通へ間引く。

    LINE 未連携／LINE 失敗時は、``email`` が実在アドレスで ``email_notify_opt_in`` が
    True のときに限りメールへフォールバックする（pdca seller 高#5: メール登録者には
    新着が届かなかった）。メールの本文はメッセージ本文・個人情報を含まず「新着があります」
    ＋ログインリンクだけ。LINE とメールは同じ台帳で間引くため、メール経路でも
    同一取引・同一宛先へは5分に1通を超えない。

    ``unread_pending`` が True（呼び出し元が DB で判定: 受信者が未読のままの、24時間以内の
    同じ送り手の発言が既にある）のときはメールを送らない（security review M-1: 5分の
    間引きだけでは、相手が読まないまま発言を続けると1日に最大288通のメールになり、
    送信枠の枯渇・メール爆撃になる。受信者が既読にするか24時間経つまで再送しない）。
    LINE Push は無料のため、この条件では止めない。

    デバウンスの制約（既知の限界）:
      台帳はプロセスメモリ上の dict であり、**単一プロセス内でのみ**有効。
      複数ワーカー／複数インスタンスで運用する場合、ワーカー数に比例して
      Push 回数が増えうる（最悪 N 通/5分）。厳密な全体レート制御が必要になったら
      Redis 等の共有ストアへ台帳を移すこと。再起動で台帳が消えるのも同様に許容
      （通知が1通余分に出るだけで、業務上の不整合は生じない）。
      イベントループ単一スレッド前提のため、判定と記録の間に await を挟まないことで
      チェック＆セットのアトミック性を確保している（順序を変えないこと）。
    """
    email_deliverable = bool(email) and not notify.is_placeholder_email(email)
    email_allowed = email_deliverable and email_notify_opt_in and not unread_pending
    if not line_user_id and not email_allowed:
        if email_deliverable and email_notify_opt_in:
            logger.info(
                "notify_dispatch: 受信者が未読の新着が既にあるためメールを再送しません - txn=%s - %s",
                transaction_id,
                "dispatch_message_received",
            )
        elif email_deliverable:
            logger.info(
                "notify_dispatch: お知らせメール受信オプトアウトのためスキップ - txn=%s - %s",
                transaction_id,
                "dispatch_message_received",
            )
            return OPTED_OUT
        return SKIPPED

    key = (transaction_id, recipient_party)
    now = _monotonic()
    last_sent = _MESSAGE_PUSH_LAST_SENT.get(key)
    if last_sent is not None and now - last_sent < _MESSAGE_PUSH_DEBOUNCE_SECONDS:
        logger.info(
            "notify_dispatch: 新着メッセージ通知をデバウンス抑止 - txn=%s party=%s",
            transaction_id,
            recipient_party,
        )
        return SKIPPED
    # await の前に記録する（同時実行での二重送信を防ぐ）。
    _MESSAGE_PUSH_LAST_SENT[key] = now
    if len(_MESSAGE_PUSH_LAST_SENT) > _MESSAGE_PUSH_SWEEP_THRESHOLD:
        _sweep_message_push_ledger(now)

    ok = False
    if line_user_id:
        ok = await line_notify.push_message_received(line_user_id, transaction_id, recipient_party)
    if not ok and email_allowed:
        assert email is not None
        ok = await notify.send_message_received(email, transaction_id, recipient_party)
    if not ok:
        # 送れていない以上、5分間の抑止を効かせる理由がない（次のメッセージで再挑戦させる）。
        _MESSAGE_PUSH_LAST_SENT.pop(key, None)
        return FAILED
    return DELIVERED


@_best_effort
async def dispatch_completion_requested(
    line_user_id: str | None, email: str | None, case_id: str
) -> DispatchOutcome:
    """完了確定のお願い通知（依頼者宛）。LINE優先・失敗/未連携時はメールにフォールバック。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_completion_requested(line_user_id, case_id)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_completion_requested(email, case_id)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_transaction_completed(
    line_user_id: str | None, email: str, transaction_id: str, amount: int
) -> DispatchOutcome:
    """作業完了の確定通知（業者宛）。LINE優先・失敗/未連携時はメールにフォールバック。"""
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_transaction_completed(line_user_id, transaction_id, amount)
        if ok:
            return DELIVERED
    if notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    attempted = True
    delivered = await notify.send_transaction_completed(email, transaction_id, amount)
    return _outcome(attempted=attempted, delivered=delivered)


@_best_effort
async def dispatch_schedule_proposed(
    line_user_id: str | None,
    email: str | None,
    transaction_id: str,
    email_notify_opt_in: bool = True,
) -> DispatchOutcome:
    """訪問日程の候補提示通知（依頼者宛）。LINE優先・失敗/未連携時はメールにフォールバック。

    ``email_notify_opt_in``（既定 True）が False のユーザーには、メールフォールバック
    のみをスキップする（LINE Push には影響しない。pdca seller 高#5 で受信設定を尊重）。
    """
    attempted = False
    if line_user_id:
        attempted = True
        ok = await line_notify.push_schedule_proposed(line_user_id, transaction_id)
        if ok:
            return DELIVERED
    if not email or notify.is_placeholder_email(email):
        return _outcome(attempted=attempted, delivered=False)
    if not email_notify_opt_in:
        logger.info(
            "notify_dispatch: お知らせメール受信オプトアウトのためスキップ - txn=%s - %s",
            transaction_id,
            "dispatch_schedule_proposed",
        )
        return _outcome(attempted=attempted, delivered=False, opted_out=True)
    attempted = True
    delivered = await notify.send_schedule_proposed(email, transaction_id)
    return _outcome(attempted=attempted, delivered=delivered)

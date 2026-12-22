"""FastAPI deps -- JWT auth."""

from __future__ import annotations

import logging
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone

import jwt as pyjwt
from fastapi import Depends, Header, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.core.http_errors import http_exception_factory
from app.core.log_throttle import ThrottledLogger
from app.core.security import decode_access_token
from app.db.models.operator import Operator
from app.db.models.user import User
from app.db.session import get_session
from app.services.case_lock import lock_operator_row

logger = logging.getLogger(__name__)

_bearer = HTTPBearer(auto_error=False)

#: ``OPS_JOB_TOKEN`` に要求する最小長。``secrets.token_urlsafe(32)``（43文字・256bit）を
#: 想定し、短い値は「未設定」として扱う（弱いトークンで機械経路が開くのを防ぐ）。
OPS_JOB_TOKEN_MIN_LENGTH = 32
#: 不一致がこの回数（プロセス内累計）に達したら運営へ warning アラート（総当たり・設定ずれの検知）。
OPS_JOB_TOKEN_MISMATCH_ALERT_THRESHOLD = 5
_ops_token_too_short_throttle = ThrottledLogger()
_ops_token_mismatch_throttle = ThrottledLogger()
_ops_token_mismatch_count = 0


def _note_ops_token_mismatch() -> None:
    """不一致を数え、閾値で運営へアラート（値は記録しない。alerts 側のクールダウンで連打抑止）。"""
    global _ops_token_mismatch_count
    _ops_token_mismatch_count += 1
    _ops_token_mismatch_throttle.emit(
        lambda: logger.warning(
            "ops: X-Ops-Token が一致しないリクエストがありました（累計 %s 回・値は記録しない）",
            _ops_token_mismatch_count,
        )
    )
    if _ops_token_mismatch_count >= OPS_JOB_TOKEN_MISMATCH_ALERT_THRESHOLD:
        from app.services import alerts  # 循環 import 回避のため遅延 import

        alerts.fire_and_forget(
            alerts.send_alert(
                "運営ジョブの共有トークン不一致が続いています",
                f"X-Ops-Token の不一致が累計 {_ops_token_mismatch_count} 回になりました。"
                "GitHub Secrets と Render の OPS_JOB_TOKEN のずれ、または第三者の探索の可能性があります。"
                "ずれなら scripts/ops_bootstrap.py で再登録、探索なら Render 側でトークンを変更してください。",
                severity="warning",
                key="ops_token_mismatch",
            )
        )

_CRED_EXC = http_exception_factory(
    status_code=status.HTTP_401_UNAUTHORIZED,
    detail="Invalid credentials. Please log in again.",
    headers={"WWW-Authenticate": "Bearer"},
)


def _decode(credentials: HTTPAuthorizationCredentials | None) -> dict:
    if credentials is None or not credentials.credentials:
        raise _CRED_EXC()
    try:
        payload = decode_access_token(credentials.credentials)
    except pyjwt.PyJWTError as exc:
        raise _CRED_EXC() from exc
    # reauth_token（LINE連携付与用の短命step-upトークン）等の用途限定トークンは
    # "purpose" クレームを持つ。通常のaccess_tokenにはこのクレームが無いため、
    # ここで弾かないと発行から5分間、通常の認証必須エンドポイント全てで
    # セッショントークン相当として通用してしまう（security review Medium指摘対応。
    # core/security.py の create_reauth_token のコメントは元々この分離を前提に
    # 書かれていたが、実際にはここでの検証が抜けていた）。
    if payload.get("purpose") is not None:
        raise _CRED_EXC()
    return payload


def _epoch_seconds(moment: datetime) -> int:
    """DB から読んだ時刻を、JWT の iat と同じ「UTC の epoch 秒（秒未満切り捨て）」に揃える。

    PyJWT は datetime の iat を ``timegm(utctimetuple())``（秒未満切り捨て）で int に
    エンコードするため、比較する側も int 切り捨てで揃える。SQLite は tz-naive な
    datetime を返すため、tzinfo が無ければ UTC を補ってから変換する（tz なしのまま
    timestamp() するとローカルタイム解釈になりズレるため）。
    """
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return int(moment.timestamp())


def _is_session_revoked_by_suspension(account: User | Operator, payload: dict) -> bool:
    """運営の停止に伴うセッション失効（``sessions_revoked_at``）に該当すれば True を返す。

    依頼者・業者共通の判定本体（``is_user_token_revoked`` / ``is_operator_token_revoked``
    からのみ呼ぶ）。admin.py の停止操作が停止時刻を ``sessions_revoked_at`` に記録し、
    実際の解除（停止→解除）では解除時刻へ進める（NULL には戻さない）。これにより、停止前に
    発行されたトークン（有効期限 7 日）が停止解除後に再び使えるようになるのを防ぎ、利用者に
    再ログインを求める。停止中はログインできず新しいトークンが無いため、解除時に境界を
    進めても失効するのは停止前と停止に競合したログインのトークンだけで、旧コードで停止され
    境界が無いアカウントも解除時に塞がる。

    - 停止中（``is_suspended``）は判定しない（False）。停止中の応答は
      ``assert_user_not_suspended`` / ``assert_operator_not_suspended`` の 403
      ``account_suspended`` に任せ、web の停止案内（``/login?reason=suspended``）を
      従来どおり出すため（ここで 401 にすると web は停止案内ではなく「セッション切れ」を
      出す）。したがって呼び出し側は必ず停止判定と併用すること（必須認証の各依存と
      auth.line_exchange は失効判定の直後に停止判定を行い、任意認証は
      ``get_optional_user`` が停止中を None にし、``get_optional_operator`` の結果は
      配信側 ``case_photos.serve_file`` が停止中を 403 にする）。
    - 境界が NULL（一度も停止されていない）なら失効しない。
    - iat を持たないトークンは発行時刻を示せないため失効扱いにする（fail closed。
      ``create_access_token`` は常に iat を付けるため、正規のトークンには影響しない）。
    - 比較は秒単位で「境界と同一秒も失効」とする（パスワード変更ゲートより 1 秒厳しい）。
      iat は秒精度のため同一秒内の前後は区別できないが、停止中はログイン・LINE 連携・
      パスワード変更のいずれも 403 で新しいトークンが発行されないため、同一秒の
      トークンは「停止前」または「停止と競合したログイン」で発行されたものとみなし、
      失効側に倒す。パスワード変更ゲートが同一秒を許すのは、変更直後に同じ
      リクエスト内で新トークンを発行するためで、本ゲートにはその事情が無い
      （代償は「解除と同じ秒に再ログインした」場合に再ログインをもう一度求めるだけ）。
    """
    if account.is_suspended:
        return False
    revoked_at = account.sessions_revoked_at
    if revoked_at is None:
        return False
    iat = payload.get("iat")
    if iat is None:
        return True
    return int(iat) <= _epoch_seconds(revoked_at)


def is_user_token_revoked(user: User, payload: dict) -> bool:
    """退会（論理削除）済み・停止に伴うセッション失効・パスワード変更後の旧トークンなら True を返す
    （例外を投げない判定本体）。

    - 論理削除ゲート: deleted_at が設定済みのアカウントの旧トークンは即時失効させる。
    - 停止に伴うセッション失効ゲート: 運営が停止した時刻（sessions_revoked_at）以前に
      発行されたトークンを、停止解除後も拒否する。停止中は判定せず
      ``assert_user_not_suspended`` の 403 に任せる（詳細は
      ``_is_session_revoked_by_suspension``）。
    - パスワード変更失効ゲート: JWT の iat が password_changed_at より古い場合に拒否する。
      iat は PyJWT により epoch 秒の int にエンコードされるため、比較も int 切り捨てで行い
      同一秒内に発行された新トークンを誤って弾かないようにする（tz-naive 値の扱いは
      ``_epoch_seconds``）。

    必須認証は ``assert_user_not_revoked``（401）、任意認証の ``get_optional_user`` は
    本関数を直接使う（失効の定義を1か所に保ったまま、401 を raise→捕捉する遠回りを
    避けるため）。
    """
    if user.deleted_at is not None:
        return True
    if _is_session_revoked_by_suspension(user, payload):
        return True

    if user.password_changed_at is None:
        return False
    iat = payload.get("iat")
    if iat is None:
        return False
    return int(iat) < _epoch_seconds(user.password_changed_at)


def assert_user_not_revoked(user: User, payload: dict) -> None:
    """退会（論理削除）済み・停止に伴うセッション失効・パスワード変更後の旧トークンを 401 で失効させる。

    判定条件は ``is_user_token_revoked`` に一本化している。停止中の応答（403）は
    直後に呼ぶ ``assert_user_not_suspended`` が担う。

    ``auth.py`` の ``line_exchange``（Bearer付き連携経路）でも同一ゲートを適用するため
    モジュール関数として公開する（旧名 ``_assert_user_not_revoked`` から改名・再利用）。
    """
    if is_user_token_revoked(user, payload):
        raise _CRED_EXC()


# 依頼者停止時の 403 detail（security review L-2対応）。従来は文言のみの文字列
# だったため、web 側が文字列一致でしかハンドリングできなかった。code を機械可読な
# 識別子として付与し、web が「停止中」表示を汎用エラーと区別できるようにする
# （FastAPI の HTTPException.detail は dict を許容する）。auth.py の signup/
# line_exchange 経路の同種チェックからも同じ定数を参照する（DRY・文言の分岐防止）。
SUSPENDED_ACCOUNT_DETAIL: dict[str, str] = {
    "code": "account_suspended",
    "message": "このアカウントは利用停止中です。お問い合わせ窓口までご連絡ください。",
}


def assert_user_not_suspended(user: User) -> None:
    """停止中（is_suspended）依頼者の旧トークンを 403 で失効させる。

    ``assert_operator_not_suspended`` の依頼者側対応（r3-verify-operator ADD-2）。
    ``get_current_user`` / ``get_current_actor`` の user 分岐、および ``auth.py`` の
    ``user_login`` / ``line_exchange``（Bearer付き連携経路・user分岐）で同一ゲートを
    適用するためにモジュール関数として公開する。公開API（/vendors 等・認証不要の
    エンドポイント）はこのゲートを経由しないため影響しない。
    """
    if user.is_suspended:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=SUSPENDED_ACCOUNT_DETAIL,
        )


def is_operator_token_revoked(operator: Operator, payload: dict) -> bool:
    """退会（論理削除）済み・停止に伴うセッション失効の旧トークンなら True を返す（例外を投げない判定本体）。

    ``is_user_token_revoked`` の業者側対応。必須認証は ``assert_operator_not_revoked``（401）、
    任意認証の ``get_optional_operator`` は本関数を直接使う（失効の定義を1か所に保つ）。
    停止に伴うセッション失効の判定は依頼者側と共通の ``_is_session_revoked_by_suspension``
    （停止中は判定せず ``assert_operator_not_suspended`` の 403 に任せる）。依頼者側の
    パスワード変更ゲートは、業者にパスワード変更経路が無いため持たない（経路を追加する
    際はここへ足す）。
    """
    if operator.deleted_at is not None:
        return True
    return _is_session_revoked_by_suspension(operator, payload)


def assert_operator_not_revoked(operator: Operator, payload: dict) -> None:
    """退会（論理削除）済み・停止に伴うセッション失効の業者の旧トークンを 401 で失効させる。

    ``assert_user_not_revoked`` の業者側対応。本人退会（``DELETE /operator/me``）・
    運営による強制削除（``DELETE /admin/operators/{id}``）後の旧トークンを、業者を
    解決する**全経路**で失効させるための単一の判定点。従来は ``get_current_operator``
    にだけインラインで書かれており、``get_current_actor`` の operator 分岐と
    ``auth.py`` の ``line_exchange``（Bearer付き連携経路・operator分岐）が素通しだった。
    匿名化（``operator_profile._delete_and_anonymize_operator``）は is_suspended /
    vendor_status を変えないため停止ゲート・閲覧ゲートでも止まらず、削除済み業者が
    旧トークンで案件・成約（完了取引の依頼者住所・メール）・チャットの閲覧や
    レビュー投稿を続けられた（security review 指摘対応）。
    停止解除後の「停止前に発行されたトークン」も同じ判定点で失効させる（トークンの
    iat を見るため、検証済みのペイロードを必ず渡す）。

    停止判定（``assert_operator_not_suspended``）より先に呼ぶこと。退会は停止と違い
    復帰しないため、403 ``account_suspended``（問い合わせ導線）ではなく 401
    （再ログイン要求）を返す。判定条件は ``is_operator_token_revoked`` に一本化している。
    """
    if is_operator_token_revoked(operator, payload):
        raise _CRED_EXC()


def assert_operator_not_suspended(operator: Operator) -> None:
    """停止中（is_suspended）業者の旧トークンを 403 で失効させる。

    ``get_current_operator`` / ``get_current_actor`` に元々インラインで書かれていた
    判定を抽出したもの。``auth.py`` の ``line_exchange``（Bearer付き連携経路・
    operator分岐）でも同一ゲートを適用するために再利用する。

    security review N-6 / R-L3対応: 従来は detail が文字列のままで依頼者側
    （``assert_user_not_suspended``）とは非対称だったため、web 側が
    ``detailCode==="account_suspended"`` の機械可読判定に乗れず、停止業者は
    自動サインアウトや停止案内への誘導がされなかった。依頼者側と同一の
    ``SUSPENDED_ACCOUNT_DETAIL`` を共用することで契約を一本化する。
    """
    if operator.is_suspended:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=SUSPENDED_ACCOUNT_DETAIL,
        )


# ── 案件閲覧ゲート（r12 決定1・プライバシー優先）────────────────────────────
# 案件は「他人の自宅の写真・所在地・生活実態」という高機微データの集合であり、
# 運営が実在性を確認していない業者（vendor_status="pending"／"rejected"）へ
# 開示してよい情報ではない。従来は cases.py 側に「pending にも公開案件を見せる」
# 分岐（閲覧可・入札不可の非対称）を置いていたが、審査に通らない相手にまで
# 依頼者の資産情報が渡る設計そのものが不適当なため撤去し、閲覧も承認後に限定する。
#
# ``account_suspended``（停止中）とは別コードにする。停止は「一度承認された業者が
# 事後に止められた」状態で、web 側の導線（解除依頼の問い合わせ）が異なるため。
OPERATOR_APPROVAL_REQUIRED_DETAIL: dict[str, str] = {
    "code": "approval_required",
    "message": "運営の承認後に案件を閲覧できます。",
}

#: 案件の閲覧を許可する vendor_status。"limited" は入札不可のレガシー値だが、
#: 「一度は運営が実在性を確認した」区分のため閲覧は許可する（入札は
#: get_verified_operator が active のみに絞る）。
OPERATOR_CASE_VIEW_STATUSES: frozenset[str] = frozenset({"active", "limited"})


def assert_operator_case_access(operator: Operator) -> None:
    """未承認業者（pending / rejected 等）の案件閲覧を 403 で止める。

    停止中の判定を先に行い ``account_suspended`` を優先する（停止中の active 業者に
    ``approval_required`` を返すと、web が「承認待ち」という誤った案内を出すため）。
    さらにその前に退会（論理削除）済みを 401 で止める（多層防御。通常は
    ``get_current_actor`` が先に弾くが、匿名化は vendor_status を変えないため、
    別経路で解決した業者がここへ渡されると削除済みでも閲覧が通ってしまう）。
    本ゲートはトークンを受け取らないため、停止に伴うセッション失効（iat の判定）は
    見ない。それはトークンから業者を解決する側（``get_current_actor`` 等の
    ``assert_operator_not_revoked``）の責務（空のペイロードで判定すると、一度でも
    停止された業者が解除後の新しいトークンでも弾かれてしまうため流用しない）。
    """
    if operator.deleted_at is not None:
        raise _CRED_EXC()
    assert_operator_not_suspended(operator)
    if operator.vendor_status not in OPERATOR_CASE_VIEW_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=OPERATOR_APPROVAL_REQUIRED_DETAIL,
        )


def get_current_user_claims(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> dict:
    """依頼者トークンの検証済みクレーム（sub/typ/role/iat/exp）を返す。

    ``get_current_user`` と併用し、トークンの発行時刻（iat）に依存する step-up 判定
    （例: LINE 専用ユーザーの振込口座変更は「直近ログイン」のトークンのみ許可）で使う。
    typ の検証は行うが、失効ゲート（退会・パスワード変更）は ``get_current_user`` 側が担う。
    """
    payload = _decode(credentials)
    if payload.get("typ") != "user":
        raise _CRED_EXC()
    return payload


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    session: AsyncSession = Depends(get_session),
) -> User:
    payload = _decode(credentials)
    if payload.get("typ") != "user":
        raise _CRED_EXC()
    user = await session.get(User, uuid.UUID(payload["sub"]))
    if user is None:
        raise _CRED_EXC()
    assert_user_not_revoked(user, payload)
    assert_user_not_suspended(user)
    return user


async def get_current_admin(
    user: User = Depends(get_current_user),
) -> User:
    if user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access required.",
        )
    return user


async def get_ops_or_admin(
    x_ops_token: str | None = Header(default=None, alias="X-Ops-Token"),
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    session: AsyncSession = Depends(get_session),
) -> User | None:
    """運営ジョブ（/admin/jobs/*）専用の認可。共有トークンか管理者 JWT のどちらかで通す。

    - ``X-Ops-Token`` ヘッダが ``OPS_JOB_TOKEN`` と一致 → ``None`` を返す（機械実行。
      GitHub Actions の定期ジョブなど、人のログインを介さない経路）。
    - それ以外は従来どおり管理者 JWT（``get_current_admin`` と同じ判定）→ ``User`` を返す。

    トークン未設定時はヘッダ経路そのものを無効にする（空文字同士の一致で素通りさせない）。
    ``OPS_JOB_TOKEN_MIN_LENGTH`` 未満の値も未設定扱い（総当たりに耐える長さを強制）。
    比較は ``secrets.compare_digest`` でタイミング差を出さない。**冪等な定期処理にしか
    付けない**こと——一覧閲覧や停止・昇格などの個別操作は引き続き JWT 限定（自動運用・r13）。
    ヘッダが不一致のときはトークン値をログに残さず（不一致があった事実だけを 60 秒
    スロットリングで warning）、JWT 判定へフォールバックする（管理者が誤った古い
    トークンを送ってもログインしていれば動く）。
    """
    expected = get_settings().ops_job_token
    if x_ops_token is not None and expected:
        if len(expected) < OPS_JOB_TOKEN_MIN_LENGTH:
            _ops_token_too_short_throttle.emit(
                lambda: logger.warning(
                    "ops: OPS_JOB_TOKEN が %s 文字未満のため無効として扱います（機械経路は閉じたまま）",
                    OPS_JOB_TOKEN_MIN_LENGTH,
                )
            )
        elif secrets.compare_digest(x_ops_token.encode("utf-8"), expected.encode("utf-8")):
            return None
        else:
            _note_ops_token_mismatch()
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access required.",
        )
    user = await get_current_user(credentials, session)
    return await get_current_admin(user)


async def get_current_operator(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    session: AsyncSession = Depends(get_session),
) -> Operator:
    payload = _decode(credentials)
    if payload.get("typ") != "operator":
        raise _CRED_EXC()
    operator = await session.get(Operator, uuid.UUID(payload["sub"]))
    if operator is None:
        raise _CRED_EXC()
    # 論理削除ゲート（依頼者側 assert_user_not_revoked と同じ趣旨・r8-M6）:
    # 退会済み業者の旧トークンは即時失効させる。これが無いと、退会直後の
    # 発行済みトークンで最長トークン有効期限ぶん操作を続けられてしまう。
    # 停止解除後の停止前トークン（sessions_revoked_at）も同じ判定で失効させる。
    # 判定は全経路共通の assert_operator_not_revoked に一本化する。
    assert_operator_not_revoked(operator, payload)
    assert_operator_not_suspended(operator)
    return operator


async def get_verified_operator(
    operator: Operator = Depends(get_current_operator),
) -> Operator:
    """入札等のフル稼働操作を許可するゲート。

    全業者は admin 承認必須。vendor_status="active" の業者のみ許可する
    （"pending"=未承認、"limited"=レガシー値のいずれも入札不可）。
    案件の**閲覧**はこれより一段緩い ``assert_operator_case_access``
    （active / limited を許可）で判定する（r12 決定1: 従来 pending にも
    公開案件を見せていた分岐は撤去済み）。
    """
    assert_operator_verified(operator)
    return operator


def assert_operator_verified(operator: Operator) -> None:
    """未承認（vendor_status が "active" 以外）・停止中の業者を 403 で止める。"""
    if operator.vendor_status != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="アカウントは承認待ちです。運営の承認完了後に入札などの操作ができるようになります。",
        )
    # N-6対応: assert_operator_not_suspended と同一の dict detail を使う
    # （複製されていた文字列 detail を残すと契約が再度非対称に戻るため）。
    assert_operator_not_suspended(operator)


async def recheck_user(session: AsyncSession, user: User) -> None:
    """認証の後（本文の受信中など）に退会・失効（401）・停止（403）していないかを確かめ直す。"""
    before = (user.sessions_revoked_at, user.password_changed_at)
    await session.refresh(user)
    if user.deleted_at is not None:
        raise _CRED_EXC()
    # 停止は失効の時刻も同時に動かすため、先に判定して停止の案内（403）を返す。
    assert_user_not_suspended(user)
    if (user.sessions_revoked_at, user.password_changed_at) != before:
        raise _CRED_EXC()


async def relock_operator(session: AsyncSession, operator: Operator) -> None:
    """業者行をロックし、退会・失効（401）・停止（403）を最新の状態で確かめ直す。

    認証の判定は依存の解決時点のスナップショットのため、その後のロック待ちや本文の受信中に
    退会・停止されうる。書き込みの直前に呼ぶ。ロックは呼び出し元の commit まで保持する。
    案件行もロックする場合は Case → Operator の順（services/case_lock.py の規約）。
    """
    sessions_revoked_at = operator.sessions_revoked_at
    if await lock_operator_row(session, operator.id) is not None:
        raise _CRED_EXC()
    await session.refresh(operator)
    assert_operator_not_suspended(operator)
    # 認証の後に失効の時刻が動いた（停止と解除・パスワード再設定）なら、このトークンは失効済み。
    if operator.sessions_revoked_at != sessions_revoked_at:
        raise _CRED_EXC()


@dataclass
class Actor:
    """Either user or operator principal."""

    typ: str
    user: User | None = None
    operator: Operator | None = None

    @property
    def id(self) -> uuid.UUID:
        obj = self.user if self.typ == "user" else self.operator
        assert obj is not None
        return obj.id


async def get_current_actor(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    session: AsyncSession = Depends(get_session),
) -> Actor:
    payload = _decode(credentials)
    typ = payload.get("typ")
    subject_id = uuid.UUID(payload["sub"])
    if typ == "user":
        user = await session.get(User, subject_id)
        if user is None:
            raise _CRED_EXC()
        assert_user_not_revoked(user, payload)
        assert_user_not_suspended(user)
        return Actor(typ="user", user=user)
    if typ == "operator":
        operator = await session.get(Operator, subject_id)
        if operator is None:
            raise _CRED_EXC()
        # user 分岐の assert_user_not_revoked と対称。従来はここに論理削除ゲートが無く、
        # 退会・強制削除済み業者の旧トークンが Actor 経由の全エンドポイント（案件・
        # 成約・チャット・レビュー・/auth/me）で通用していた（security review 指摘）。
        assert_operator_not_revoked(operator, payload)
        assert_operator_not_suspended(operator)
        return Actor(typ="operator", operator=operator)
    raise _CRED_EXC()


async def get_case_viewer_actor(
    actor: Actor = Depends(get_current_actor),
) -> Actor:
    """案件系エンドポイント（一覧・詳細・入札一覧）の共通閲覧ゲート（r12 決定1）。

    依頼者・運営は従来どおり素通し、業者のみ ``assert_operator_case_access`` を適用する。
    個々のハンドラで vendor_status を判定すると新規エンドポイント追加時に漏れるため、
    Depends 側に一本化する（``cases.py`` / ``bids.py`` から共用）。
    """
    if actor.typ == "operator":
        assert actor.operator is not None
        assert_operator_case_access(actor.operator)
    return actor


async def get_optional_operator(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    session: AsyncSession = Depends(get_session),
) -> Operator | None:
    """Authorization ヘッダがあれば業者を解決する「任意認証」（無ければ None）。

    ``GET /files/{storage_key}``（無認証の capability URL。``<img>`` から Authorization
    ヘッダ無しで叩かれる前提のため必須認証にはできない）に案件写真の閲覧ゲートを
    後付けするための依存。トークンが無い・壊れている・依頼者トークンである場合は
    ``None`` を返して従来どおりの配信に委ねる（既存の無認証配信を 401 化しない）。
    業者トークンとして正当に解決できた場合のみ、停止・未承認のゲートを適用できる。

    セッションは ``Depends`` で受けるが、``AsyncSession`` の生成自体は DB 接続を
    借りない（最初のクエリ発行時に初めてチェックアウトされる）。したがって
    トークンを持たない大多数の画像リクエストではプール消費がゼロのままになる。
    """
    if credentials is None or not credentials.credentials:
        return None
    try:
        payload = decode_access_token(credentials.credentials)
    except pyjwt.PyJWTError:
        return None
    if payload.get("purpose") is not None or payload.get("typ") != "operator":
        return None
    subject = payload.get("sub")
    if not subject:
        return None
    try:
        operator_id = uuid.UUID(str(subject))
    except ValueError:
        return None
    operator = await session.get(Operator, operator_id)
    # 退会・強制削除済み、および停止解除後の停止前トークンは、壊れたトークンと同じく
    # None（トークン無し扱い）に倒す（上記の「401 化しない」方針。capability URL のため
    # 401 にしてもヘッダを外せば同じ画像が取れ、防御上の差は無い）。判定条件は
    # assert_operator_not_revoked と同一の is_operator_token_revoked を例外なしで使う
    # （停止中はここでは None にせず業者を返し、配信側の停止ゲートで 403 にする）。
    if operator is None or is_operator_token_revoked(operator, payload):
        return None
    return operator


async def get_optional_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    session: AsyncSession = Depends(get_session),
) -> User | None:
    """Authorization ヘッダがあれば依頼者を解決する「任意認証」（無ければ None）。

    公開フォーム ``POST /contact`` で、ログイン中の依頼者の送信だけを送信者アカウント
    （``contact_messages.user_id``）に紐付けるための依存。退会時の問い合わせ記録の
    匿名化を「メールアドレス一致」ではなく本人の送信分に限定するために使う
    （signup はメールの所有確認をしないため、メール一致では他人の問い合わせを
    消せてしまう・security review 指摘対応）。

    トークンが無い・壊れている・期限切れ・用途限定トークン・業者トークン・退会済み・
    停止中・停止解除後の停止前トークン・パスワード変更前の旧トークンは、いずれも
    ``None``（匿名送信扱い）を返し 401/403 にはしない。停止中の依頼者は
    ``SUSPENDED_ACCOUNT_DETAIL`` の案内でお問い合わせ窓口へ誘導されるため、ここで
    弾くと唯一の連絡手段が塞がる（web の共通処理も 401/403 を受けるとサインアウト
    してしまう）。
    失効判定は必須認証と同じ ``is_user_token_revoked`` を例外なしで使う。
    """
    if credentials is None or not credentials.credentials:
        return None
    try:
        payload = decode_access_token(credentials.credentials)
    except pyjwt.PyJWTError:
        return None
    if payload.get("purpose") is not None or payload.get("typ") != "user":
        return None
    subject = payload.get("sub")
    if not subject:
        return None
    try:
        user_id = uuid.UUID(str(subject))
    except ValueError:
        return None
    try:
        user = await session.get(User, user_id)
    except (SQLAlchemyError, OSError) as exc:
        # 紐付けは付加情報にすぎないため、DB 障害で送信自体を 500 にしない。匿名送信として
        # 続行し、呼び出し側（contact.py）の「保存に失敗してもメール通知と 202 は維持する」
        # 経路へ委ねる（ログイン中の問い合わせだけが DB 障害で消える事態を防ぐ）。
        logger.warning(
            "get_optional_user: 送信者アカウントの解決に失敗したため匿名扱いで続行 - %s",
            type(exc).__name__,
        )
        try:
            await session.rollback()
        except (SQLAlchemyError, OSError):
            pass
        return None
    if user is None or user.is_suspended or is_user_token_revoked(user, payload):
        return None
    return user

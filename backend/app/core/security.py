"""パスワードハッシュ（stdlib scrypt）と JWT（PyJWT / HS256）。

外部依存を最小化するため bcrypt ではなく hashlib.scrypt を採用する。
フォーマット: "scrypt$<salt_hex>$<hash_hex>"（N=2^14, r=8, p=1）。
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

import anyio
import jwt
from anyio import to_thread

from app.config import get_settings
from app.core.http_errors import http_exception_factory

logger = logging.getLogger(__name__)

_SCRYPT_N = 2**14
_SCRYPT_R = 8
_SCRYPT_P = 1

# 照合する相手が無い（アカウント不在・パスワード未設定・保存形式の不正）ときに使うダミー。
# 形式と長さは本物と同じなので照合の計算量も同じになる。ダイジェストは乱数そのもので、
# どのパスワードとも一致しない（起動時に scrypt を回す必要も無い）。
_DUMMY_PASSWORD_HASH = f"scrypt${os.urandom(16).hex()}${os.urandom(64).hex()}"

# ワーカースレッドで scrypt を回せるのは、プロセス全体で同時に1つ（1回あたり約16MBを使う）。
# 1 にしてあるのは回数制限のためでもある: ログインはこの枠を取ってから password_attempt の
# 予約をするので、照合中の予約が別の照合の判定に数えられることがない（2以上にすると、
# 正しいパスワードの同時ログインが 429 になりうる）。
# 順番待ちには上限があり、超えたら 503 にする（正しいパスワードのログインは回数制限に
# 数えないため、上限が無いと待ち行列が際限なく伸びる）。
_SCRYPT_MAX_WAITERS = 30


class _ScryptSlot:
    """待ち人数に上限のあるロック（``async with`` で使う）。"""

    def __init__(self) -> None:
        self._lock = anyio.Lock()

    @property
    def waiting(self) -> int:
        return self._lock.statistics().tasks_waiting

    async def __aenter__(self) -> None:
        if self.waiting >= _SCRYPT_MAX_WAITERS:
            raise _SCRYPT_BUSY()
        await self._lock.acquire()

    async def __aexit__(self, *_exc_info: object) -> None:
        self._lock.release()


_SCRYPT_BUSY = http_exception_factory(
    status_code=503,
    detail="ただいま混み合っています。少し待ってから、もう一度お試しください。",
    headers={"Retry-After": "5"},
)
SCRYPT_SLOT = _ScryptSlot()

# 待ち行列が半分埋まったら、1つのアカウントが同時に持てるログインの照合（待ちを含む）を絞り、
# 残り半分をほかの人に空けておく。正しいパスワードのログインは回数制限に数えないため、これが
# 無いと1人の連打で行列が埋まり、全員が 503 になる。空いている間は絞らない。
# IP では区切らない（Vercel 経由のログインは多くの利用者が同じ IP に見える）。
_CROWDED_WAITERS = 15
_MAX_LOGINS_PER_ACCOUNT_WHEN_CROWDED = 3
_logins_in_progress: dict[str, int] = {}


@contextmanager
def limit_logins_in_progress(account_key: str) -> Iterator[None]:
    """混んでいる間だけ、同じアカウントの同時ログインを絞る。超えたら 503（``SCRYPT_SLOT`` より先に使う）。"""
    count = _logins_in_progress.get(account_key, 0)
    if count >= _MAX_LOGINS_PER_ACCOUNT_WHEN_CROWDED and SCRYPT_SLOT.waiting >= _CROWDED_WAITERS:
        raise _SCRYPT_BUSY()
    _logins_in_progress[account_key] = count + 1
    try:
        yield
    finally:
        remaining = _logins_in_progress[account_key] - 1
        if remaining:
            _logins_in_progress[account_key] = remaining
        else:
            del _logins_in_progress[account_key]

TokenType = Literal["user", "operator"]


def hash_password(password: str) -> str:
    """平文パスワードを scrypt でハッシュ化して保存形式の文字列を返す。"""
    salt = os.urandom(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P
    )
    return f"scrypt${salt.hex()}${digest.hex()}"


def _parse_password_hash(stored: str) -> tuple[bytes, bytes] | None:
    """保存形式を (salt, digest) に分解する。形式不正・未知のアルゴリズムは None。"""
    try:
        algo, salt_hex, hash_hex = stored.split("$", 2)
        if algo != "scrypt":
            return None
        # digest も bytes に直してから比較する（str のままだと非 ASCII 混入時に
        # compare_digest が TypeError になり、そのアカウントだけ 500 になる）。
        return bytes.fromhex(salt_hex), bytes.fromhex(hash_hex)
    except (ValueError, AttributeError):
        return None


def verify_password(password: str, stored: str | None) -> bool:
    """保存形式の文字列と平文を比較する（定数時間比較）。

    ``stored`` が None（アカウント不在・パスワード未設定）や形式不正でも、scrypt を
    必ず1回実行してから False を返す。すぐに返すと応答時間の差で登録の有無が分かる。
    """
    parsed = None if stored is None else _parse_password_hash(stored)
    if stored is not None and parsed is None:
        logger.error("verify_password: 保存形式が不正なパスワードハッシュを検出しました")
    salt, expected = parsed or _parse_password_hash(_DUMMY_PASSWORD_HASH)
    digest = hashlib.scrypt(
        password.encode("utf-8"), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P
    )
    return hmac.compare_digest(digest, expected) and parsed is not None


async def verify_password_async(password: str, stored: str | None) -> bool:
    """``verify_password`` をワーカースレッドで実行する（イベントループを塞がない）。

    呼び出し側が ``async with SCRYPT_SLOT:`` を持った状態で呼ぶこと。
    """
    return await to_thread.run_sync(verify_password, password, stored)


async def hash_password_async(password: str) -> str:
    """``hash_password`` をワーカースレッドで実行する（``SCRYPT_SLOT`` はここで取る）。"""
    async with SCRYPT_SLOT:
        return await to_thread.run_sync(hash_password, password)


def create_access_token(
    subject_id: uuid.UUID,
    token_type: TokenType,
    role: str,
    expires_minutes: int | None = None,
    issued_at: datetime | None = None,
) -> str:
    """JWT を発行する。payload: sub / typ / role / exp / iat。

    ``issued_at`` は通常 None（現在時刻）。発行時刻に依存するゲート（step-up 認証の
    「直近ログイン」判定等）のテストで過去時刻のトークンを作るためにのみ指定する。
    """
    settings = get_settings()
    minutes = expires_minutes if expires_minutes is not None else settings.jwt_expire_minutes
    now = issued_at if issued_at is not None else datetime.now(timezone.utc)
    payload: dict[str, Any] = {
        "sub": str(subject_id),
        "typ": token_type,
        "role": role,
        "iat": now,
        "exp": now + timedelta(minutes=minutes),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm="HS256")


def decode_access_token(token: str) -> dict[str, Any]:
    """JWT を検証してペイロードを返す。不正・期限切れは jwt.PyJWTError を送出。"""
    settings = get_settings()
    return jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])


# ──────────────────────────── 再認証トークン（LINE連携専用） ────────────────────────────
# パスワード設定済みアカウントが LINE 連携を新規に「付与」する際の再認証に使う
# 短命トークン。通常の access_token（"typ"="user"/"operator"）とはクレーム体系を
# 分離し、"purpose" クレームを持たせることで get_current_user 等の通常認証ゲートを
# 誤って通過できないようにする（用途限定トークン）。
#
# "typ"（"user"/"operator"）は通常の access_token と同じクレーム名で持たせる。
# user 用・operator 用の再認証トークンはどちらも purpose="line_link" で
# 見分けが付かないため、"typ" を必須検証項目に加えることで、user が発行した
# reauth_token を operator 側の line_exchange に流用する（またはその逆）
# アカウント種別跨ぎの誤通過を構造的に防ぐ（security review H-1対応）。

REAUTH_PURPOSE_LINE_LINK = "line_link"
REAUTH_TOKEN_EXPIRE_MINUTES = 5


def create_reauth_token(subject_id: uuid.UUID, subject_type: TokenType) -> str:
    """LINE連携の再認証用トークンを発行する（有効期限5分・purpose="line_link"）。

    payload: sub / typ / purpose / iat / exp。
    """
    settings = get_settings()
    now = datetime.now(timezone.utc)
    payload: dict[str, Any] = {
        "sub": str(subject_id),
        "typ": subject_type,
        "purpose": REAUTH_PURPOSE_LINE_LINK,
        "iat": now,
        "exp": now + timedelta(minutes=REAUTH_TOKEN_EXPIRE_MINUTES),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm="HS256")

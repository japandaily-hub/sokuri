"""リクエスト本文の大きさの上限（認証より前に働くメモリ保護）。

FastAPI は本文モデルを持つルートで、依存（認証・回数制限）の解決より前に本文を全部読む。
上限が無いと、未ログインのまま巨大な JSON を並列で送るだけでメモリを使い切れる。
Content-Length の申告だけでなく実際に受け取った量も数える（chunked 送信は申告が無い）。

各ルートの上限（写真 10MB 等）はそれぞれのエンドポイントが従来どおり判定する。ここは
それより少し大きい外枠で、正規の要求がこの上限に当たることはない。
"""

from __future__ import annotations

import jwt
from fastapi import status
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.http_errors import http_exception_factory
from app.core.security import decode_access_token
from app.services.storage import MAX_UPLOAD_BYTES

#: 通常の JSON API の上限。最も大きい案件作成（写真キーと品物名の一覧）でも数十KB。
DEFAULT_BODY_LIMIT = 1024 * 1024
#: 写真・許可証の本体（multipart の境界などの余裕を含む）。
UPLOAD_BODY_LIMIT = MAX_UPLOAD_BYTES + 1024 * 1024
#: 画像を base64（4/3 倍）で受ける /analyze。
ANALYZE_BODY_LIMIT = MAX_UPLOAD_BYTES * 4 // 3 + 1024 * 1024

_DETAIL = "送信内容が大きすぎます。"
_BODY_TOO_LARGE = http_exception_factory(
    status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail=_DETAIL
)


def _has_valid_token(authorization: str) -> bool:
    """Bearer トークンの署名と期限だけを確かめる（DB は見ない。認証そのものはルートが行う）。"""
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer":
        return False
    try:
        decode_access_token(token.strip())
    except jwt.PyJWTError:
        return False
    return True


def body_limit_for(path: str, authorization: str = "") -> int:
    """パスごとの本文の上限（バイト）。

    /analyze は本文モデルを持ち、認証より先に本文が全部読まれる。大きい本文は、
    有効なトークンを持つ要求にだけ許す。
    """
    if path == "/api/v1/analyze":
        return ANALYZE_BODY_LIMIT if _has_valid_token(authorization) else DEFAULT_BODY_LIMIT
    if path == "/api/v1/upload/presign":
        return DEFAULT_BODY_LIMIT
    if path == "/api/v1/operator/license-image" or path.startswith("/api/v1/upload/"):
        return UPLOAD_BODY_LIMIT
    return DEFAULT_BODY_LIMIT


class BodyLimitMiddleware:
    """本文が上限を超えたら 413 を返す純粋な ASGI ミドルウェア（本文を溜めない）。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        limit = body_limit_for(scope["path"], headers.get("authorization", ""))
        declared = headers.get("content-length", "")
        if declared.isdecimal() and int(declared) > limit:
            await JSONResponse({"detail": _DETAIL}, status_code=413)(scope, receive, send)
            return

        received = 0

        async def _counted_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    # HTTPException はルートの本文読み取りをそのまま抜け、413 の応答になる。
                    raise _BODY_TOO_LARGE()
            return message

        await self.app(scope, _counted_receive, send)

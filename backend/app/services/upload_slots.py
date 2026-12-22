"""画像アップロードの同時実行数と受信時間の上限（メモリ保護）。

以前は認証で取った DB 接続を本文の受信中も持ち続けていたため、接続プール（5+5）が
結果的に同時アップロード数の上限になっていた。接続は受信前に返すようにしたので、
1件最大10MB の本文がメモリに積み上がらないよう、ここで明示的に絞る
（本番は単一プロセスのため、プロセス内の Semaphore で足りる）。
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import status

from app.core.http_errors import http_exception_factory

#: 本文の受信〜保存を同時に実行する上限（10MB × 6 件。除去処理の複製を含めても数百MB未満）。
MAX_CONCURRENT_UPLOADS = 6
#: 1アカウントが同時に持てる枠（待ちを含む）。画面は1枚ずつ送るので、通信断の直後の送り直しを
#: 含めても 2 で足りる。これが無いと、1人の遅い送信6本で全員のアップロードが止まる。
MAX_UPLOADS_PER_ACCOUNT = 2
#: 空きを待つ上限（秒）。超えたら 503 で返し、待ち行列を際限なく伸ばさない。
UPLOAD_SLOT_WAIT_SEC = 20.0
#: 本文を受け切るまでの上限（秒）。遅い・止まった送信が枠を占有し続けないようにする
#: （10MB を約 60KB/秒で送れる長さ）。
UPLOAD_RECEIVE_DEADLINE_SEC = 180.0

_UPLOAD_BUSY = http_exception_factory(
    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
    detail="ただいまアップロードが混み合っています。しばらくしてからもう一度お試しください。",
    headers={"Retry-After": "10"},
)
_TOO_MANY_UPLOADS = http_exception_factory(
    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
    detail="前のアップロードがまだ終わっていません。少し待ってから、もう一度お試しください。",
    headers={"Retry-After": "10"},
)
UPLOAD_RECEIVE_TIMEOUT = http_exception_factory(
    status_code=status.HTTP_408_REQUEST_TIMEOUT,
    detail="ファイルの送信が時間内に終わりませんでした。通信環境を確認して、もう一度お試しください。",
)

# asyncio.Semaphore はイベントループに束縛されるため、初回の利用時に作る
# （services/vision.py の Gemini 用 Semaphore と同じ）。
_semaphore: asyncio.Semaphore | None = None
_uploads_in_progress: dict[uuid.UUID, int] = {}


@asynccontextmanager
async def upload_slot(account_id: uuid.UUID) -> AsyncIterator[None]:
    """アップロード枠を1つ確保する。DB 接続を返してから使うこと（枠待ちで接続を占有しない）。

    Raises:
        HTTPException: ``UPLOAD_SLOT_WAIT_SEC`` 待っても空かない場合は 503。
            同じアカウントが ``MAX_UPLOADS_PER_ACCOUNT`` 件を使っている場合は 429。
    """
    global _semaphore
    if _semaphore is None:
        _semaphore = asyncio.Semaphore(MAX_CONCURRENT_UPLOADS)
    semaphore = _semaphore
    count = _uploads_in_progress.get(account_id, 0)
    if count >= MAX_UPLOADS_PER_ACCOUNT:
        raise _TOO_MANY_UPLOADS()
    _uploads_in_progress[account_id] = count + 1
    try:
        try:
            async with asyncio.timeout(UPLOAD_SLOT_WAIT_SEC):
                await semaphore.acquire()
        except TimeoutError as exc:
            raise _UPLOAD_BUSY() from exc
        try:
            yield
        finally:
            semaphore.release()
    finally:
        remaining = _uploads_in_progress[account_id] - 1
        if remaining:
            _uploads_in_progress[account_id] = remaining
        else:
            del _uploads_in_progress[account_id]

"""画像アップロードの同時実行数と受信時間の上限（メモリ保護）。

以前は認証で取った DB 接続を本文の受信中も持ち続けていたため、接続プール（5+5）が
結果的に同時アップロード数の上限になっていた。接続は受信前に返すようにしたので、
1件最大10MB の本文がメモリに積み上がらないよう、ここで明示的に絞る
（本番は単一プロセスのため、プロセス内の Semaphore で足りる）。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import status

from app.core.http_errors import http_exception_factory

#: 本文の受信〜保存を同時に実行する上限（10MB × 6 件。除去処理の複製を含めても数百MB未満）。
MAX_CONCURRENT_UPLOADS = 6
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
UPLOAD_RECEIVE_TIMEOUT = http_exception_factory(
    status_code=status.HTTP_408_REQUEST_TIMEOUT,
    detail="ファイルの送信が時間内に終わりませんでした。通信環境を確認して、もう一度お試しください。",
)

# asyncio.Semaphore はイベントループに束縛されるため、初回の利用時に作る
# （services/vision.py の Gemini 用 Semaphore と同じ）。
_semaphore: asyncio.Semaphore | None = None


@asynccontextmanager
async def upload_slot() -> AsyncIterator[None]:
    """アップロード枠を1つ確保する。DB 接続を返してから使うこと（枠待ちで接続を占有しない）。

    Raises:
        HTTPException: ``UPLOAD_SLOT_WAIT_SEC`` 待っても空かない場合は 503。
    """
    global _semaphore
    if _semaphore is None:
        _semaphore = asyncio.Semaphore(MAX_CONCURRENT_UPLOADS)
    semaphore = _semaphore
    try:
        async with asyncio.timeout(UPLOAD_SLOT_WAIT_SEC):
            await semaphore.acquire()
    except TimeoutError as exc:
        raise _UPLOAD_BUSY() from exc
    try:
        yield
    finally:
        semaphore.release()

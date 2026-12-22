"""応答を送る前に、リクエストのセッションが持つ DB 接続を返す全ルート共通の依存。

``get_session``（yield 依存・既定の scope="request"）の後始末は、応答の送信と
BackgroundTasks（通知・AI 解析。最長120秒）が**終わった後**に走る。commit 後の応答用の
読み直しや、読み取りだけのハンドラが始めたトランザクションは接続を持ったままになるため、
背景処理の間プール（5+5）を占有し、無関係な API まで待たせる。

本依存は scope="function" の yield 依存で、ハンドラの実行と応答の組み立てが終わった後・
応答を送る前に後始末が走る。api_router（app/api/v1/router.py）に一度だけ指定し、
エンドポイントごとの書き忘れが起きないようにしている
（tests/test_db_connection_release.py が全ルートを検査する）。
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator

from fastapi import Depends
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import ORMExecuteState

from app.core.error_summary import describe_exception
from app.db.session import get_session

logger = logging.getLogger(__name__)


async def release_db_connection_before_response(
    # get_session の scope は指定しない（認証などの依存と同じ指定にして、同じ1本の
    # セッションを受け取る。指定を変えると依存キャッシュが分かれて2本になる）。
    session: AsyncSession = Depends(get_session),
) -> AsyncIterator[None]:
    """ハンドラが正常に終わったら、応答を送る前にトランザクションを終えて接続を返す。

    commit せずに残した書き込みは、flush 済みの変更や ``execute(update(...))`` も含めて
    保存しない（応答後の後始末で破棄していた従来の結果と同じ。書き忘れなので error ログを出す）。
    書き込みが無ければ ``commit()`` で接続だけを返す。``close()`` を常用しないのは、
    読み込み済みのオブジェクトを切り離さないため。例外で終わった場合は ``yield`` から先を
    実行せず、``get_session`` の後始末に任せる（背景処理は走らない）。
    """
    uncommitted = False

    def _mark_flush(*_args: object) -> None:
        nonlocal uncommitted
        uncommitted = True

    def _mark_dml(state: ORMExecuteState) -> None:
        nonlocal uncommitted
        if state.is_insert or state.is_update or state.is_delete:
            uncommitted = True

    def _clear(*_args: object) -> None:
        nonlocal uncommitted
        uncommitted = False

    listeners = (
        ("after_flush", _mark_flush),
        ("do_orm_execute", _mark_dml),
        ("after_commit", _clear),
        ("after_rollback", _clear),
    )
    for name, listener in listeners:
        event.listen(session.sync_session, name, listener)
    try:
        yield
        if not session.in_transaction():
            return
        pending = session.new or session.deleted or any(session.is_modified(o) for o in session.dirty)
        if uncommitted or pending:
            logger.error("db_release: commit されていない書き込みを破棄しました（commit の書き忘れ）")
            await session.close()
            return
        try:
            await session.commit()
        except Exception as exc:  # noqa: BLE001 -- 書き込みは確定済み。接続の後始末で 500 にしない
            logger.warning("db_release: 接続の解放に失敗 - %s", describe_exception(exc))
            await session.close()
    finally:
        for name, listener in listeners:
            event.remove(session.sync_session, name, listener)

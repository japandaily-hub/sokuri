"""start.sh が保存する alembic の出力（``/tmp/alembic-last.log``）の読み出しと要約（``/readyz`` 用）。

生の出力には SQL 文・例外の DETAIL（行の値）・内部ホスト名が入りうるため、``DIAG_TOKEN`` を持たない
相手には返さない。代わりに :func:`summarize_migration_log` の要約だけを返す。要約に入るのは
「実在する例外クラス名」「リビジョン ID の形の文字列」「固定の分類語」だけで、ログの本文は写さない
（伏せ字の漏れに依存せず、値が出る経路そのものを持たない）。全文は start.sh が Render のログへ
出力している。
"""

from __future__ import annotations

import builtins
import re
import socket
import sqlite3
import ssl
from pathlib import Path

import alembic.util.exc
import asyncpg.exceptions
import sqlalchemy.exc

from app.core.masking import mask_sensitive_in_text

#: start.sh の ``alembic upgrade head`` の出力先。
MIGRATION_LOG_PATH = Path("/tmp/alembic-last.log")

#: 読み込む上限（末尾から）。/readyz は無認証で何度でも叩けるため、大きさに上限を置く。
_MAX_READ_BYTES = 256 * 1024
#: ``DIAG_TOKEN`` を持つ相手に返す末尾の行数。
_TAIL_LINES = 30
#: 要約に並べる例外名の上限。
_MAX_ERROR_TYPES = 10

#: 要約に出してよい例外名（実在する例外クラスの名前だけ）。
_KNOWN_ERROR_NAMES = frozenset(
    name
    for module in (builtins, socket, ssl, sqlite3, sqlalchemy.exc, asyncpg.exceptions, alembic.util.exc)
    for name, value in vars(module).items()
    if isinstance(value, type) and issubclass(value, BaseException)
)
_ERROR_NAME_RE = re.compile(r"\b(?:[A-Za-z_]\w*(?:Error|Exception)|gaierror)\b", re.ASCII)
#: alembic が実行直前に出す行（``Running upgrade 0045_x -> 0046_y, 説明``）の移行先。
_RUNNING_RE = re.compile(
    r"^INFO\s+\[alembic\.runtime\.migration\] Running (?:upgrade|downgrade) [0-9a-z_, ]*-> "
    r"(\d{4}_[a-z0-9_]{1,120})\b",
    re.MULTILINE | re.ASCII,
)
#: 例外クラス名が出ない失敗の分類（固定の文言の有無 → 固定の語）。
_HINTS: tuple[tuple[str, str], ...] = (
    # DB のほうが新しい（コードを古い版へ戻した等）。
    ("Can't locate revision identified by", "unknown_revision"),
    ("Multiple head revisions", "multiple_heads"),
)
_DB_URL_RE = re.compile(r"postgres(?:ql)?(?:\+\w+)?://\S+")


def read_migration_log() -> str | None:
    """alembic の出力（末尾 ``_MAX_READ_BYTES`` まで）。無い・読めないときは None。"""
    try:
        with MIGRATION_LOG_PATH.open("rb") as handle:
            size = handle.seek(0, 2)
            handle.seek(max(0, size - _MAX_READ_BYTES))
            return handle.read().decode("utf-8", errors="replace")
    except OSError:
        return None


def summarize_migration_log(log_text: str | None) -> dict[str, object]:
    """無認証で返してよい要約。ログが無ければ ``log_found=False``。

    末尾の行だけでは SQL の長い失敗で例外名を取りこぼすため、読み込んだ全体を見る。
    """
    text = log_text or ""
    error_types = dict.fromkeys(
        name for name in _ERROR_NAME_RE.findall(text) if name in _KNOWN_ERROR_NAMES
    )
    revisions = _RUNNING_RE.findall(text)
    return {
        "log_found": log_text is not None,
        "error_types": list(error_types)[:_MAX_ERROR_TYPES],
        "last_running_revision": revisions[-1] if revisions else None,
        "hints": [hint for needle, hint in _HINTS if needle in text],
    }


def redacted_migration_log_tail(log_text: str) -> list[str]:
    """``DIAG_TOKEN`` を持つ相手向けの生の末尾。接続文字列・メール等は伏せる。"""
    return [
        mask_sensitive_in_text(_DB_URL_RE.sub("[REDACTED_URL]", line))
        for line in log_text.splitlines()[-_TAIL_LINES:]
    ]

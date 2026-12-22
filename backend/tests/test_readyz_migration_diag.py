"""``/readyz`` のマイグレーション失敗の診断: 無認証には要約だけ、生の出力は ``DIAG_TOKEN`` 一致時だけ。"""

from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

import app.main as main_module
from app.config import Settings
from app.core import migration_log

_SECRETS = ("taro@example.com", "090-1234-5678", "dpg-internal-host", "s3cretpw", "INSERT INTO")

_LOG = """INFO  [alembic.runtime.migration] Context impl PostgresqlImpl.
INFO  [alembic.runtime.migration] Running upgrade 0045_a -> 0046_messages_kind_length, widen
Traceback (most recent call last):
asyncpg.exceptions.UniqueViolationError: duplicate key value violates unique constraint
DETAIL:  Key (email)=(taro@example.com) already exists. tel 090-1234-5678
sqlalchemy.exc.IntegrityError: (sqlalchemy.dialects.postgresql.asyncpg.IntegrityError) TaroError
[SQL: INSERT INTO users VALUES (1)]
""" + "x\n" * 40 + """postgresql+asyncpg://user:s3cretpw@dpg-internal-host/db
"""


def _settings(diag_token: str) -> Settings:
    return Settings(
        _env_file=None, APP_ENV="development", jwt_secret="a" * 64, diag_token=diag_token
    )


async def _get_readyz(db_engine, monkeypatch, diag_token: str, **kwargs):
    monkeypatch.setattr(main_module, "engine", db_engine)
    app = main_module.create_app(_settings(diag_token))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        return await ac.get("/readyz", **kwargs)


@pytest.fixture
async def broken_schema(db_engine):
    """主要テーブルを1つ落としてスキーマ未達（503）にする。

    alembic.ini を読めない環境（日本語 Windows の cp932 等）ではテーブルの有無で判定するため、
    alembic_version の有無だけに頼らない。
    """
    async with db_engine.begin() as conn:
        await conn.execute(text("DROP TABLE messages"))


@pytest.fixture
def log_file(tmp_path, monkeypatch):
    path = tmp_path / "alembic-last.log"
    path.write_text(_LOG, encoding="utf-8")
    monkeypatch.setattr(migration_log, "MIGRATION_LOG_PATH", path)
    return path


@pytest.mark.parametrize(
    ("diag_token", "kwargs"),
    [
        ("", {}),
        ("", {"headers": {"X-Diag-Token": "anything"}}),
        ("secret-diag-token", {}),
        ("secret-diag-token", {"headers": {"X-Diag-Token": "wrong"}}),
        ("secret-diag-token", {"headers": {"X-Diag-Token": "あ".encode()}}),
        ("secret-diag-token", {"params": {"token": "secret-diag-token"}}),
    ],
)
async def test_unauthorized_gets_summary_only(
    db_engine, broken_schema, monkeypatch, log_file, diag_token, kwargs
):
    r = await _get_readyz(db_engine, monkeypatch, diag_token, **kwargs)

    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "degraded"
    assert "migration_log_tail" not in body
    assert body["migration_error_summary"] == {
        "log_found": True,
        "error_types": ["UniqueViolationError", "IntegrityError"],
        "last_running_revision": "0046_messages_kind_length",
        "hints": [],
    }
    for secret in (*_SECRETS, "TaroError"):
        assert secret not in r.text


@pytest.mark.parametrize(
    "kwargs",
    [{"headers": {"X-Diag-Token": "secret-diag-token"}}],
)
async def test_matching_token_gets_redacted_tail(db_engine, broken_schema, monkeypatch, log_file, kwargs):
    r = await _get_readyz(db_engine, monkeypatch, "secret-diag-token", **kwargs)

    tail = r.json()["migration_log_tail"]
    assert len(tail) == 30
    assert tail[-1] == "[REDACTED_URL]"
    assert "s3cretpw" not in r.text


async def test_missing_log_keeps_503(db_engine, broken_schema, monkeypatch, tmp_path):
    monkeypatch.setattr(migration_log, "MIGRATION_LOG_PATH", tmp_path / "none.log")

    r = await _get_readyz(db_engine, monkeypatch, "")

    assert r.status_code == 503
    assert r.json()["migration_error_summary"]["log_found"] is False


async def test_ready_schema_has_no_diagnostics(db_engine, monkeypatch, log_file):
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    try:
        head = ScriptDirectory.from_config(Config("alembic.ini")).get_current_head()
    except UnicodeDecodeError:  # cp932 の環境。/readyz もテーブルの有無で判定する
        head = None
    if head is not None:
        async with db_engine.begin() as conn:
            await conn.execute(text("CREATE TABLE alembic_version (version_num VARCHAR(255))"))
            await conn.execute(text("INSERT INTO alembic_version VALUES (:rev)"), {"rev": head})

    r = await _get_readyz(db_engine, monkeypatch, "")

    assert r.status_code == 200
    assert "migration_error_summary" not in r.json()


def test_unknown_revision_is_reported_as_fixed_hint():
    summary = migration_log.summarize_migration_log(
        "ERROR [alembic.util.messaging] Can't locate revision identified by '0099_future'\n"
    )
    assert summary["hints"] == ["unknown_revision"]
    assert summary["error_types"] == []


def test_read_is_capped(tmp_path, monkeypatch):
    path = tmp_path / "big.log"
    path.write_bytes(b"a" * (migration_log._MAX_READ_BYTES + 100))
    monkeypatch.setattr(migration_log, "MIGRATION_LOG_PATH", path)

    assert len(migration_log.read_migration_log()) == migration_log._MAX_READ_BYTES

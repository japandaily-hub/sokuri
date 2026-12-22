"""Test fixtures - in-memory SQLite DB with JSONB -> JSON override."""
from __future__ import annotations
import os

import pytest
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool
from sqlalchemy.orm import configure_mappers
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.dialects.postgresql import JSONB
from app.db.base import Base

# テスト全体で APP_ENCRYPTION_KEY を固定する（operator_applications の口座暗号化テスト用）。
# get_settings() は lru_cache されるため、Settings が最初にインスタンス化される前に
# 環境変数を設定しておく必要がある（モジュールロード時点で設定する）。
os.environ.setdefault("APP_ENCRYPTION_KEY", Fernet.generate_key().decode("utf-8"))
# 認証系レート制限を既存テストでは既定で無効化する（get_settings() は lru_cache
# されるため、Settings 初回生成より前に設定する必要がある）。レート制限自体の
# テストは app.dependency_overrides[get_rate_limiter] でテスト専用の有効なインスタンスを
# 注入して行うため、このグローバル設定には一切依存しない（tests/test_rate_limit_api.py）。
os.environ.setdefault("RATE_LIMIT_ENABLED", "false")
# 写真ストレージは常にローカルディスクを使う（R2 未設定の CI/ローカル実行で
# 実 R2 を叩きに行かないため）。get_settings() は lru_cache されるため、
# Settings 初回生成より前に設定する必要がある。
os.environ.setdefault("STORAGE_BACKEND", "local")

# Override JSONB -> JSON for SQLite (JSONB is PG-specific, SQLite uses JSON)
@compiles(JSONB, "sqlite")
def _compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"

import app.db.models.channel
import app.db.models.item
import app.db.models.routing
import app.db.models.assessment
import app.db.models.defect
# カタヅケ
import app.db.models.case
import app.db.models.contact_message
import app.db.models.operator
import app.db.models.operator_application
import app.db.models.operator_profile
import app.db.models.bid
import app.db.models.message
import app.db.models.transaction
import app.db.models.user
import app.db.models.user_identity_document
import app.db.models.invite
import app.db.models.password_reset_token
configure_mappers()

@pytest.fixture(autouse=True)
def _reset_daily_mail_counter():
    """メール送信数の日次カウンタ（プロセス内のグローバル）をテストごとに初期化する。

    数がテスト間で積み上がると、280 通超えで新着チャット通知メールが止まり（QA M-4）、
    無関係なテストが実行順によって落ちるため。
    """
    from app.services import notify

    notify.reset_daily_send_state_for_tests()
    yield
    notify.reset_daily_send_state_for_tests()


@pytest.fixture
async def db_engine():
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        echo=False,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    yield engine
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
    await engine.dispose()

@pytest.fixture
async def db_session(db_engine, monkeypatch) -> AsyncSession:
    session_factory = async_sessionmaker(
        bind=db_engine,
        expire_on_commit=False,
        autoflush=False,
    )
    # BackgroundTasks から開かれる「新しいセッション」（cases.py の AI 解析など、
    # app.db.session.get_background_session_factory() 経由）もテスト用エンジンへ向ける。
    # これをしないと本物の AsyncSessionLocal（PostgreSQL）へ接続を試みてしまう。
    monkeypatch.setattr("app.db.session.AsyncSessionLocal", session_factory)
    async with session_factory() as session:
        yield session
        await session.rollback()


@pytest.fixture(autouse=True)
def _reset_operator_application_mail_limits():
    """業者事前申込のメール送信上限（プロセス内の状態）をテストごとに初期化する。

    app.services.operator_application_mail_limits は、受付確認の送信件数・運営宛まとめ通知の
    保留件数とタイマーをモジュール変数に持つ。初期化しないと、申込を送る別ファイルのテストの
    件数が積み上がり、実行順しだいで無関係なテストの途中に上限到達（WARNING・運営アラート）が
    起きる。import は Settings の生成より後にするため関数内で行う。
    """
    from app.services import operator_application_mail_limits

    operator_application_mail_limits.reset_state_for_tests()
    yield
    operator_application_mail_limits.reset_state_for_tests()

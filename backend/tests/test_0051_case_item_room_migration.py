"""0051_case_item_room（品物を撮った部屋の列の追加）の回帰テスト。

alembic の env.py が内部で ``asyncio.run()`` を呼ぶため同期テストにしている。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

from alembic import command
from alembic.config import Config

_ALEMBIC_DIR = Path(__file__).resolve().parents[1] / "alembic"
_REVISION = "0051_case_item_room"
_DOWN_REVISION = "0050_alert_states"


def _alembic_config() -> Config:
    # alembic.ini を読ませない理由は tests/test_0028_migration_dedup.py と同じ。
    cfg = Config()
    cfg.set_main_option("script_location", str(_ALEMBIC_DIR))
    cfg.set_main_option("prepend_sys_path", ".")
    cfg.set_main_option("version_path_separator", "os")
    cfg.set_main_option("path_separator", "os")
    return cfg


def _columns(db_path: Path) -> set[str]:
    conn = sqlite3.connect(str(db_path))
    try:
        return {r[1] for r in conn.execute("PRAGMA table_info('case_items')")}
    finally:
        conn.close()


def test_0051_adds_nullable_room_and_downgrade_removes_it(tmp_path, monkeypatch):
    from app.config import get_settings

    db_path = tmp_path / "0051.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite+aiosqlite:///{db_path}")
    get_settings.cache_clear()
    try:
        conn = sqlite3.connect(str(db_path))
        try:
            conn.execute("CREATE TABLE case_items (id TEXT PRIMARY KEY, name VARCHAR(64))")
            conn.execute("INSERT INTO case_items (id, name) VALUES ('1', 'ソファ')")
            conn.commit()
        finally:
            conn.close()

        cfg = _alembic_config()
        command.stamp(cfg, _DOWN_REVISION)
        command.upgrade(cfg, _REVISION)
        conn = sqlite3.connect(str(db_path))
        try:
            # 既存の行は残り、部屋は未指定（NULL）になる。
            assert conn.execute("SELECT name, room FROM case_items").fetchall() == [("ソファ", None)]
        finally:
            conn.close()

        command.downgrade(cfg, _DOWN_REVISION)
        assert _columns(db_path) == {"id", "name"}
        command.upgrade(cfg, _REVISION)
        assert "room" in _columns(db_path)
    finally:
        get_settings.cache_clear()


def test_0051_is_the_single_head_chained_from_0050():
    from alembic.script import ScriptDirectory

    script = ScriptDirectory.from_config(_alembic_config())
    assert script.get_heads() == [_REVISION]
    rev = script.get_revision(_REVISION)
    assert rev.down_revision == _DOWN_REVISION
    # 過去の alembic_version VARCHAR(32) 全断障害の再発防止ガード。
    assert len(rev.revision) <= 32

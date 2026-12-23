"""0050_alert_states（運営アラートの発報状態の表の新設）の回帰テスト。

alembic の env.py が内部で ``asyncio.run()`` を呼ぶため同期テストにしている。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

from alembic import command
from alembic.config import Config

_ALEMBIC_DIR = Path(__file__).resolve().parents[1] / "alembic"
_REVISION = "0050_alert_states"
_DOWN_REVISION = "0049_erase_identity_images"


def _alembic_config() -> Config:
    # alembic.ini を読ませない理由は tests/test_0028_migration_dedup.py と同じ。
    cfg = Config()
    cfg.set_main_option("script_location", str(_ALEMBIC_DIR))
    cfg.set_main_option("prepend_sys_path", ".")
    cfg.set_main_option("version_path_separator", "os")
    cfg.set_main_option("path_separator", "os")
    return cfg


def test_0050_upgrade_and_downgrade(tmp_path, monkeypatch):
    from app.config import get_settings

    db_path = tmp_path / "0050.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite+aiosqlite:///{db_path}")
    get_settings.cache_clear()
    try:
        cfg = _alembic_config()
        command.stamp(cfg, _DOWN_REVISION)
        command.upgrade(cfg, _REVISION)

        conn = sqlite3.connect(str(db_path))
        try:
            columns = {r[1]: (r[3], r[5]) for r in conn.execute("PRAGMA table_info('alert_states')")}
            assert columns == {"key": (1, 1), "last_seen_at": (1, 0), "suppressed_count": (1, 0)}
            conn.execute("INSERT INTO alert_states (key, last_seen_at) VALUES ('k', '2026-12-22')")
            assert conn.execute("SELECT suppressed_count FROM alert_states").fetchone()[0] == 0
            conn.commit()
        finally:
            conn.close()

        command.downgrade(cfg, _DOWN_REVISION)
        conn = sqlite3.connect(str(db_path))
        try:
            assert conn.execute(
                "SELECT count(*) FROM sqlite_master WHERE name = 'alert_states'"
            ).fetchone()[0] == 0
        finally:
            conn.close()
        command.upgrade(cfg, _REVISION)
    finally:
        get_settings.cache_clear()


def test_0050_is_chained_from_0049_on_a_single_head():
    # head そのものの固定は最新リビジョンのテスト（現在は test_0051_case_item_room_migration.py）が持つ。
    from alembic.script import ScriptDirectory

    script = ScriptDirectory.from_config(_alembic_config())
    assert len(script.get_heads()) == 1
    rev = script.get_revision(_REVISION)
    assert rev.down_revision == _DOWN_REVISION
    # 過去の alembic_version VARCHAR(32) 全断障害の再発防止ガード。
    assert len(rev.revision) <= 32

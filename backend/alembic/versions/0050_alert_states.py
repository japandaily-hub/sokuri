"""運営アラートの発報状態の表（alert_states）を新設する。

Revision ID: 0050_alert_states
Revises: 0049_erase_identity_images
Create Date: 2026-12-22

alembic revision id は過去の alembic_version 全断障害の再発防止のため32文字以内を
厳守する（本リビジョンは17文字）。

背景:
- 運営アラート（services/alerts.py）の「発報中」はプロセス内メモリだけにあり、再起動・
  再デプロイをまたぐと復旧通知が永久に出なかった（運営の方針は「復旧連絡が来ない＝未解決」）。
  復旧通知のある少数の固定 key だけを保存し、起動後の復旧判定に使う。
- 保存するのは key（固定名）・最後に発報した時刻・抑制した件数だけ。本文や宛先などの
  個人情報は持たない。
- 既存表には触れない新規表の作成のみ。PostgreSQL では他のリビジョンと同じく lock_timeout を
  短くする（3s）。downgrade は表を削除する（発報中の記録が消えるだけで、コード側は
  表が無くてもアラートを送り、メモリだけで動く）。
- 反映はマイグレーション先行の2段（このリビジョンだけを先に反映して /readyz で head を
  確認してから、表を読むコードを反映する）。
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0050_alert_states"
down_revision: str | None = "0049_erase_identity_images"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "alert_states"


def _shorten_lock_timeout_on_postgresql() -> None:
    """PostgreSQL のみ: DDL の前に lock_timeout を短くする（docstring 参照）。"""
    if op.get_bind().dialect.name == "postgresql":
        op.execute(sa.text("SET LOCAL lock_timeout = '3s'"))


def upgrade() -> None:
    _shorten_lock_timeout_on_postgresql()
    op.create_table(
        _TABLE,
        sa.Column("key", sa.String(length=64), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("suppressed_count", sa.Integer(), server_default="0", nullable=False),
        sa.PrimaryKeyConstraint("key", name=op.f("pk_alert_states")),
    )


def downgrade() -> None:
    _shorten_lock_timeout_on_postgresql()
    op.drop_table(_TABLE)

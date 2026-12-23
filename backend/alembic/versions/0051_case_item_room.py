"""品物を撮った部屋（case_items.room）の列を足す。

Revision ID: 0051_case_item_room
Revises: 0050_alert_states
Create Date: 2026-12-23

alembic revision id は過去の alembic_version 全断障害の再発防止のため32文字以内を
厳守する（本リビジョンは19文字）。

背景:
- 出品を「一軒まるごと」の単位にし、品物を部屋ごとに整理して業者に見せる。部屋は
  画面の選択肢（リビング・台所など）から選ぶ短い札で、住所や個人情報は入れない。
- NULL 可の列を足すだけで、既存の行は NULL（部屋の指定なし）のまま。PostgreSQL では
  表の書き換えは起きない。ALTER TABLE のロック待ちで後続を止めないよう lock_timeout を
  短くする（3s）。downgrade は列を削除する（部屋の札だけが消える）。
- 反映はマイグレーション先行の2段（このリビジョンだけを先に反映して /readyz で head を
  確認してから、列を読むコードを反映する）。
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0051_case_item_room"
down_revision: str | None = "0050_alert_states"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "case_items"
_COLUMN = "room"


def _shorten_lock_timeout_on_postgresql() -> None:
    """PostgreSQL のみ: DDL の前に lock_timeout を短くする（docstring 参照）。"""
    if op.get_bind().dialect.name == "postgresql":
        op.execute(sa.text("SET LOCAL lock_timeout = '3s'"))


def upgrade() -> None:
    _shorten_lock_timeout_on_postgresql()
    op.add_column(_TABLE, sa.Column(_COLUMN, sa.String(length=16), nullable=True))


def downgrade() -> None:
    _shorten_lock_timeout_on_postgresql()
    op.drop_column(_TABLE, _COLUMN)

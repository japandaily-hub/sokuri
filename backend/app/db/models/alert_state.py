"""AlertState モデル — 復旧通知を待っている運営アラート（alembic 0050）。

``services/alerts.py`` の ``RECOVERABLE_KEYS`` だけを保存し、再起動後の復旧判定に使う。
本文・宛先は持たない（固定の key・時刻・件数のみ）。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class AlertState(Base):
    __tablename__ = "alert_states"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    #: 最後に発報（抑制した分も含む）した時刻。保存期限の起点。
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    suppressed_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )

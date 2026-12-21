"""ORM モデルパッケージ。

Alembic の autogenerate および ``Base.metadata`` の完全性のため、本パッケージの
import 時に全モデルモジュールを読み込む。
"""

from __future__ import annotations

from app.db.base import Base
from app.db.models.alert_state import AlertState

# NOTE: Album / AlbumItem / AlbumStatus は Phase 2 機能（一括査定アルバム永続化）。
# Railway alembic デプロイで pg_enum(AlbumStatus) 関連の問題が解消するまで
# モデル import を一時停止。Phase 2 復旧時に下の commented-out import を有効化。
# from app.db.models.album import Album, AlbumItem
from app.db.models.assessment import Assessment, AssessmentRecommendation
from app.db.models.channel import AffiliateMeta, Channel
from app.db.models.defect import DefectEvidence
from app.db.models.enums import (
    AffiliateNetwork,
    AssessmentStatus,
    CategoryTier,
    ChannelType,
    ItemCondition,
    RewardType,
    RoutingMethod,
)
# from app.db.models.enums import AlbumStatus  # Phase 2 で復活
from app.db.models.item import Item
from app.db.models.routing import RoutingRule

# ── カタヅケ（クローズドβ） ──────────────────────────────────────
from app.db.models.case import Case, CaseItem, CasePhoto
from app.db.models.contact_message import ContactMessage
from app.db.models.operator import Operator
from app.db.models.operator_application import OperatorApplication
from app.db.models.operator_profile import OperatorProfile
from app.db.models.bid import Bid, BidWithdrawal
from app.db.models.message import Message
from app.db.models.transaction import Cancellation, ReductionRequest, Review, Transaction
from app.db.models.user import User
from app.db.models.user_identity_document import UserIdentityDocument
from app.db.models.invite import Invite
from app.db.models.password_reset_token import PasswordResetToken

__all__ = [
    "Base",
    "AlertState",
    "Item",
    "Assessment",
    "AssessmentRecommendation",
    "Channel",
    "AffiliateMeta",
    "DefectEvidence",
    "RoutingRule",
    "CategoryTier",
    "ItemCondition",
    "ChannelType",
    "AssessmentStatus",
    "RoutingMethod",
    "AffiliateNetwork",
    "RewardType",
    # カタヅケ
    "Case",
    "CaseItem",
    "CasePhoto",
    "ContactMessage",
    "Operator",
    "OperatorApplication",
    "OperatorProfile",
    "Bid",
    "BidWithdrawal",
    "Message",
    "Transaction",
    "ReductionRequest",
    "Review",
    "Cancellation",
    "User",
    "UserIdentityDocument",
    "Invite",
    "PasswordResetToken",
]

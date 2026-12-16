"""r12 導線監査で確定した backend 側の是正の統合テスト。

対象:
- 決定1: 未承認業者（vendor_status=pending / rejected）の案件閲覧を 403
         ``approval_required`` で止める（一覧・詳細・入札一覧・案件写真配信）。
         停止中は従来どおり ``account_suspended``。
- 決定2: 業者向け応答から他社の入札額・順位を落とす方針だったが、2026-09-07に
         ユーザー決定で開示へ転換。他社分は金額のみ匿名開示（社名・コメント・
         業者IDは非開示のまま）。入札一覧に自社/他社判別用の ``is_mine`` を追加し、
         案件詳細には他社最高額 ``top_bid_amount`` と自社が首位かの
         ``is_top_bidder`` を追加した。依頼者・運営は従来どおり全件見える。
- 決定3: リマインド定期処理（訪問日超過 / 入札ゼロ放置）の対象抽出と
         二重送信防止、``POST /admin/jobs/reminders`` の手動実行。

フィクスチャの作法は tests/test_r10_backend_fixes.py と同じ
（in-memory SQLite + ASGITransport をローカルに複製する）。
"""

from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from typing import AsyncIterator
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.router import api_router
from app.config import get_settings
from app.core.security import create_access_token, hash_password
from app.db.models.bid import Bid
from app.db.models.case import Case, CasePhoto
from app.db.models.operator import Operator
from app.db.models.transaction import Transaction
from app.db.models.user import User
from app.db.session import get_session
from app.services.reminders import (
    BIDS_PENDING_GRACE_DAYS,
    JST,
    REMINDER_LOOKBACK_DAYS,
    ReminderDispatchTally,
    _ALL_UNREACHABLE_MIN_ATTEMPTED,
    _dispatch_and_tally,
    run_reminders,
)


def create_test_app(session: AsyncSession) -> FastAPI:
    app = FastAPI()

    async def override_session() -> AsyncIterator[AsyncSession]:
        yield session

    app.dependency_overrides[get_session] = override_session
    app.include_router(api_router, prefix="/api/v1")
    return app


@pytest.fixture
async def client(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    test_app = create_test_app(db_session)
    async with AsyncClient(
        transport=ASGITransport(app=test_app), base_url="http://test"
    ) as ac:
        yield ac


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# 構造として正しい最小の JPEG（1×1 グレー。Pillow で生成し実デコードを確認済み）。
# 写真の受信・配信はメタデータ除去（services/image_metadata.py）で JPEG の構造を
# 解釈するため、先頭のマジックバイトだけの偽バイト列は受信で 415・配信で 404 に
# なる。メタデータを持たないので、除去の前後でバイト列は変わらない。
_MINIMAL_JPEG = bytes.fromhex(
    "ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b"
    "0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ff"
    "c0000b080001000101011100ffc40014000100000000000000000000000000000000ffc4001410010000000000"
    "0000000000000000000000ffda0008010100003f003fffd9"
)


async def _make_user(
    db_session: AsyncSession, email: str, *, role: str = "user"
) -> tuple[User, str]:
    user = User(
        email=email, password_hash=hash_password("userpass123"), name="依頼者", role=role
    )
    db_session.add(user)
    await db_session.commit()
    await db_session.refresh(user)
    return user, create_access_token(user.id, "user", role)


async def _make_operator(
    db_session: AsyncSession,
    email: str,
    *,
    vendor_status: str = "active",
    company: str = "A社",
) -> tuple[Operator, str]:
    operator = Operator(
        company_name=company,
        contact_email=email,
        password_hash=hash_password("operatorpass1"),
        vendor_status=vendor_status,
    )
    db_session.add(operator)
    await db_session.commit()
    await db_session.refresh(operator)
    return operator, create_access_token(operator.id, "operator", "operator")


async def _make_case(
    db_session: AsyncSession,
    user: User,
    *,
    status: str = "open",
    created_at: datetime | None = None,
) -> Case:
    case = Case(
        user_id=user.id,
        purpose="遺品整理",
        status=status,
        prefecture="東京都",
        city="世田谷区",
        address_detail="桜丘1-2-3",
    )
    db_session.add(case)
    await db_session.commit()
    if created_at is not None:
        # server_default(now()) を上書きして「作成から N 日経過」を再現する。
        case.created_at = created_at
        await db_session.commit()
    await db_session.refresh(case)
    return case


# ──────────────────────── 決定1: 未承認業者の閲覧制限 ────────────────────────


@pytest.mark.parametrize("vendor_status", ["pending", "rejected"])
async def test_unapproved_operator_gets_403_on_case_endpoints(
    client: AsyncClient, db_session: AsyncSession, vendor_status: str
):
    """pending / rejected の業者は案件一覧・詳細・入札一覧のすべてで 403。"""
    user, _ = await _make_user(db_session, f"owner_{vendor_status}@example.com")
    case = await _make_case(db_session, user)
    _, op_token = await _make_operator(
        db_session, f"unapproved_{vendor_status}@example.com", vendor_status=vendor_status
    )

    for path in (
        "/api/v1/cases",
        f"/api/v1/cases/{case.id}",
        f"/api/v1/cases/{case.id}/bids",
    ):
        r = await client.get(path, headers=_auth(op_token))
        assert r.status_code == 403, f"{path}: {r.text}"
        assert r.json()["detail"] == {
            "code": "approval_required",
            "message": "運営の承認後に案件を閲覧できます。",
        }


async def test_active_operator_can_view_cases_and_suspended_keeps_account_suspended(
    client: AsyncClient, db_session: AsyncSession
):
    """承認済み（active）は 200。停止中は approval_required ではなく account_suspended。"""
    user, _ = await _make_user(db_session, "owner_active@example.com")
    case = await _make_case(db_session, user)
    operator, op_token = await _make_operator(db_session, "active_op@example.com")

    r = await client.get("/api/v1/cases", headers=_auth(op_token))
    assert r.status_code == 200, r.text
    assert [c["id"] for c in r.json()] == [str(case.id)]
    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(op_token))
    assert r.status_code == 200, r.text
    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(op_token))
    assert r.status_code == 200, r.text

    # 停止は「一度承認された業者が事後に止められた」状態で web の導線が異なるため
    # コードを分ける（承認前の approval_required に潰さない）。
    operator.is_suspended = True
    await db_session.commit()
    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(op_token))
    assert r.status_code == 403
    assert r.json()["detail"]["code"] == "account_suspended"


async def test_case_photo_delivery_blocks_unapproved_operator_token(
    client: AsyncClient, db_session: AsyncSession, tmp_path, monkeypatch
):
    """案件写真の配信は、未承認業者トークン付きのリクエストだけを 403 にする。

    無認証（``<img>`` 経由）と承認済み業者は従来どおり配信される（capability URL の
    互換性を壊さないための多層防御という位置づけ）。
    """
    monkeypatch.setattr(get_settings(), "storage_dir", str(tmp_path))
    user, _ = await _make_user(db_session, "photo_owner@example.com")
    case = await _make_case(db_session, user)
    storage_key = f"{uuid.uuid4().hex}.jpg"
    db_session.add(CasePhoto(case_id=case.id, storage_key=storage_key, sort_order=0))
    await db_session.commit()
    # 画像でないバイト列は配信時のメタデータ除去で fail closed（404）になるため、
    # 実在する形式の最小 JPEG を置く。
    (tmp_path / storage_key).write_bytes(_MINIMAL_JPEG)

    _, pending_token = await _make_operator(
        db_session, "photo_pending@example.com", vendor_status="pending"
    )
    _, active_token = await _make_operator(db_session, "photo_active@example.com")

    r = await client.get(f"/api/v1/files/{storage_key}", headers=_auth(pending_token))
    assert r.status_code == 403
    assert r.json()["detail"]["code"] == "approval_required"

    assert (await client.get(f"/api/v1/files/{storage_key}")).status_code == 200
    r = await client.get(f"/api/v1/files/{storage_key}", headers=_auth(active_token))
    assert r.status_code == 200


# ──────────────────── 決定2 → 2026-09-07 方針転換: 他社入札額の匿名開示 ────────────────────


async def test_operator_bid_list_shows_other_operators_amount_anonymously(
    client: AsyncClient, db_session: AsyncSession
):
    """業者向け入札一覧は全件（取り下げ済み除く）を amount 降順で返す。

    他社分は amount は見えるが operator/message/transaction_id は非開示（匿名）。
    自社分のみ ``is_mine=True`` かつ全フィールド（operator込み）が見える。
    """
    user, user_token = await _make_user(db_session, "bidlist_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    op1, op1_token = await _make_operator(db_session, "bidlist_op1@example.com", company="A社")
    op2, _ = await _make_operator(db_session, "bidlist_op2@example.com", company="B社")
    db_session.add_all(
        [
            Bid(
                case_id=case.id,
                operator_id=op1.id,
                amount=40000,
                status="pending",
                message="A社からのメッセージ",
            ),
            Bid(case_id=case.id, operator_id=op2.id, amount=55000, status="pending"),
        ]
    )
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(op1_token))
    assert r.status_code == 200, r.text
    body = r.json()
    # amount 降順（他社の55000が先頭）
    assert [b["amount"] for b in body] == [55000, 40000]
    other, mine = body[0], body[1]
    assert other["is_mine"] is False
    assert other["operator"] is None
    assert other["message"] is None
    assert other["transaction_id"] is None
    assert mine["is_mine"] is True
    assert mine["operator"]["company_name"] == "A社"
    assert mine["message"] == "A社からのメッセージ"
    # 社名・コメントはどこにも露出しない（金額のみ開示）
    assert "B社" not in r.text
    assert "A社からのメッセージ" in r.text  # 自社分としては見える

    # 依頼者側は従来どおり全件（社名込み）見える
    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(user_token))
    assert r.status_code == 200, r.text
    owner_body = r.json()
    assert sorted(b["amount"] for b in owner_body) == [40000, 55000]
    assert all(b["operator"] is not None for b in owner_body)
    assert "B社" in r.text


async def test_operator_bid_list_hides_withdrawn_bids_from_other_operators(
    client: AsyncClient, db_session: AsyncSession
):
    """取り下げ済み入札は他社にも自社にも一覧へ現れない。"""
    user, _ = await _make_user(db_session, "bidlist_withdrawn_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    op1, op1_token = await _make_operator(db_session, "withdrawn_op1@example.com", company="A社")
    op2, _ = await _make_operator(db_session, "withdrawn_op2@example.com", company="B社")
    db_session.add_all(
        [
            Bid(case_id=case.id, operator_id=op1.id, amount=40000, status="pending"),
            Bid(case_id=case.id, operator_id=op2.id, amount=99000, status="withdrawn"),
        ]
    )
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(op1_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body) == 1
    assert body[0]["amount"] == 40000
    assert "99000" not in r.text


async def test_case_masked_out_exposes_top_bid_amount_and_top_bidder_flag(
    client: AsyncClient, db_session: AsyncSession
):
    """業者向け案件詳細は他社最高額（top_bid_amount）と自社が首位かを開示する。

    自社入札（my_bid）と件数（bid_count）も維持する。社名は含まれない。
    """
    user, _ = await _make_user(db_session, "masked_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    op1, op1_token = await _make_operator(db_session, "masked_op1@example.com", company="A社")
    op2, op2_token = await _make_operator(db_session, "masked_op2@example.com", company="B社")
    db_session.add_all(
        [
            Bid(case_id=case.id, operator_id=op1.id, amount=40000, status="pending"),
            Bid(case_id=case.id, operator_id=op2.id, amount=99000, status="pending"),
        ]
    )
    await db_session.commit()

    # 劣位側（op1）: 自社40000 < 他社最高99000 → is_top_bidder=False
    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(op1_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["bid_count"] == 2
    assert body["top_bid_amount"] == 99000
    assert body["my_bid"]["amount"] == 40000
    assert body["is_top_bidder"] is False
    assert "B社" not in r.text  # 社名は非開示のまま

    # 首位側（op2）: 自社99000 >= 他社最高99000（=自社自身）→ is_top_bidder=True
    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(op2_token))
    assert r.status_code == 200, r.text
    body2 = r.json()
    assert body2["top_bid_amount"] == 99000
    assert body2["is_top_bidder"] is True


async def test_case_masked_out_my_bid_marks_is_mine(
    client: AsyncClient, db_session: AsyncSession
):
    """案件詳細（業者向け）の my_bid には is_mine=True が明示される。"""
    user, _ = await _make_user(db_session, "mybid_ismine_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    op1, op1_token = await _make_operator(db_session, "mybid_ismine_op1@example.com", company="A社")
    db_session.add(Bid(case_id=case.id, operator_id=op1.id, amount=40000, status="pending"))
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(op1_token))
    assert r.status_code == 200, r.text
    assert r.json()["my_bid"]["is_mine"] is True


async def test_requester_case_out_unaffected_by_bid_disclosure_change(
    client: AsyncClient, db_session: AsyncSession
):
    """依頼者向け案件応答（CaseOut）に top_bid_amount / is_top_bidder / is_mine は現れない。"""
    user, user_token = await _make_user(db_session, "requester_unaffected@example.com")
    case = await _make_case(db_session, user, status="bidding")
    op1, _ = await _make_operator(db_session, "req_unaffected_op1@example.com", company="A社")
    db_session.add(Bid(case_id=case.id, operator_id=op1.id, amount=40000, status="pending"))
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(user_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert "top_bid_amount" not in body
    assert "is_top_bidder" not in body
    assert body["bid_count"] == 1

    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(user_token))
    assert r.status_code == 200, r.text
    assert r.json()[0]["operator"]["company_name"] == "A社"


# ──────────────── security review 是正: 落札額の事後開示・開示先の限定 ────────────────


async def test_closed_case_hides_other_bids_and_top_bid_from_operator(
    client: AsyncClient, db_session: AsyncSession
):
    """案件が closed になった後は、業者へは自社分のみ・top_bid_amount/is_top_bidder は None。

    落札確定後に他社額を開示すると「落札額の事後開示」になるため（security review
    Medium指摘対応）。
    """
    user, _ = await _make_user(db_session, "closed_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    op1, op1_token = await _make_operator(db_session, "closed_op1@example.com", company="A社")
    op2, _ = await _make_operator(db_session, "closed_op2@example.com", company="B社")
    db_session.add_all(
        [
            Bid(case_id=case.id, operator_id=op1.id, amount=40000, status="pending"),
            Bid(case_id=case.id, operator_id=op2.id, amount=99000, status="selected"),
        ]
    )
    await db_session.commit()
    case.status = "closed"
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(op1_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body) == 1
    assert body[0]["is_mine"] is True
    assert "99000" not in r.text
    assert "B社" not in r.text

    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(op1_token))
    assert r.status_code == 200, r.text
    detail = r.json()
    assert detail["top_bid_amount"] is None
    assert detail["is_top_bidder"] is None
    assert detail["bid_count"] == 2  # 件数の集計自体は従来どおり


async def test_limited_vendor_status_operator_sees_only_own_bid(
    client: AsyncClient, db_session: AsyncSession
):
    """vendor_status="limited" の業者は閲覧できるが、他社分は非開示（自社分のみ）。

    security review Medium指摘対応: 他社金額の開示先は vendor_status="active" のみ。
    """
    user, _ = await _make_user(db_session, "limited_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    limited_op, limited_token = await _make_operator(
        db_session, "limited_op@example.com", vendor_status="limited", company="限定社"
    )
    active_op, _ = await _make_operator(
        db_session, "limited_active_op@example.com", company="有効社"
    )
    db_session.add_all(
        [
            Bid(case_id=case.id, operator_id=limited_op.id, amount=30000, status="pending"),
            Bid(case_id=case.id, operator_id=active_op.id, amount=90000, status="pending"),
        ]
    )
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(limited_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body) == 1
    assert body[0]["is_mine"] is True
    assert "90000" not in r.text

    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(limited_token))
    assert r.status_code == 200, r.text
    detail = r.json()
    assert detail["top_bid_amount"] is None
    assert detail["is_top_bidder"] is None
    assert detail["bid_count"] == 2


async def test_suspended_and_deleted_operator_bids_excluded_from_top_bid_disclosure(
    client: AsyncClient, db_session: AsyncSession
):
    """停止中・退会済み業者の入札は、他社への開示対象・top_bid_amount の算出から除外する。

    select_bid でも選択できない入札を「幻の最高額」として見せない
    （security review Medium指摘対応）。bid_count には引き続き含まれる。
    """
    user, _ = await _make_user(db_session, "phantom_owner@example.com")
    case = await _make_case(db_session, user, status="bidding")
    viewer, viewer_token = await _make_operator(
        db_session, "phantom_viewer@example.com", company="閲覧社"
    )
    suspended_op, _ = await _make_operator(
        db_session, "phantom_suspended@example.com", company="停止社"
    )
    deleted_op, _ = await _make_operator(
        db_session, "phantom_deleted@example.com", company="退会社"
    )
    suspended_op.is_suspended = True
    deleted_op.deleted_at = datetime.now(timezone.utc)
    db_session.add_all(
        [
            Bid(case_id=case.id, operator_id=viewer.id, amount=10000, status="pending"),
            Bid(case_id=case.id, operator_id=suspended_op.id, amount=99000, status="pending"),
            Bid(case_id=case.id, operator_id=deleted_op.id, amount=88000, status="pending"),
        ]
    )
    await db_session.commit()

    r = await client.get(f"/api/v1/cases/{case.id}/bids", headers=_auth(viewer_token))
    assert r.status_code == 200, r.text
    body = r.json()
    # 自社分のみが残り、停止・退会業者の分は開示対象から除外される。
    assert [b["is_mine"] for b in body] == [True]
    assert "99000" not in r.text
    assert "88000" not in r.text

    r = await client.get(f"/api/v1/cases/{case.id}", headers=_auth(viewer_token))
    assert r.status_code == 200, r.text
    detail = r.json()
    # 停止・退会業者を除いた自社分（10000）のみが母集団のため、自社が首位になる。
    assert detail["top_bid_amount"] == 10000
    assert detail["is_top_bidder"] is True
    assert detail["bid_count"] == 3  # 件数の集計自体は従来どおり（除外しない）


# ──────────────────────── 決定3: リマインド定期処理 ────────────────────────


async def _make_transaction(
    db_session: AsyncSession,
    case: Case,
    operator: Operator,
    *,
    visit_date: date,
    status: str,
) -> Transaction:
    bid = Bid(case_id=case.id, operator_id=operator.id, amount=30000, status="selected")
    db_session.add(bid)
    await db_session.commit()
    await db_session.refresh(bid)
    txn = Transaction(
        case_id=case.id,
        bid_id=bid.id,
        initial_amount=30000,
        fee_amount=0,
        status=status,
        visit_date=visit_date,
    )
    db_session.add(txn)
    await db_session.commit()
    await db_session.refresh(txn)
    return txn


async def test_overdue_visit_reminder_selects_and_marks_once(db_session: AsyncSession):
    """訪問日超過の成約だけを拾い、依頼者・業者の双方へ1回だけ通知する。"""
    today = datetime.now(timezone.utc).date()
    user, _ = await _make_user(db_session, "overdue_owner@example.com")
    operator, _ = await _make_operator(db_session, "overdue_op@example.com")

    overdue_case = await _make_case(db_session, user, status="closed")
    overdue = await _make_transaction(
        db_session,
        overdue_case,
        operator,
        visit_date=today - timedelta(days=1),
        status="visiting",
    )
    # 対象外1: 訪問日が未来
    future_case = await _make_case(db_session, user, status="closed")
    future = await _make_transaction(
        db_session,
        future_case,
        operator,
        visit_date=today + timedelta(days=1),
        status="visiting",
    )
    # 対象外2: 既に完了（終端ステータス）
    done_case = await _make_case(db_session, user, status="closed")
    done = await _make_transaction(
        db_session,
        done_case,
        operator,
        visit_date=today - timedelta(days=5),
        status="completed",
    )

    with patch(
        "app.services.notify_dispatch.dispatch_visit_overdue",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch:
        result = await run_reminders(db_session)

    assert result["overdue"] == 1
    # 依頼者宛・業者宛の2通（recipient_party が両方揃う）
    assert dispatch.await_count == 2
    assert {call.args[3] for call in dispatch.await_args_list} == {"user", "operator"}
    assert all(call.args[2] == str(overdue.id) for call in dispatch.await_args_list)

    await db_session.refresh(overdue)
    await db_session.refresh(future)
    await db_session.refresh(done)
    assert overdue.overdue_reminded_at is not None
    assert future.overdue_reminded_at is None
    assert done.overdue_reminded_at is None

    # 2周目は送信済みマーカーにより1通も飛ばない（二重送信防止）
    with patch(
        "app.services.notify_dispatch.dispatch_visit_overdue",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch2:
        again = await run_reminders(db_session)
    assert again["overdue"] == 0
    assert dispatch2.await_count == 0


async def test_no_bid_reminder_selects_and_marks_once(db_session: AsyncSession):
    """作成から3日超・入札0・open の案件だけを拾い、依頼者へ1回だけ通知する。"""
    now = datetime.now(timezone.utc)
    user, _ = await _make_user(db_session, "nobid_owner@example.com")
    operator, _ = await _make_operator(db_session, "nobid_op@example.com")

    stale = await _make_case(db_session, user, created_at=now - timedelta(days=4))
    # 対象外1: まだ3日経っていない
    fresh = await _make_case(db_session, user, created_at=now - timedelta(days=1))
    # 対象外2: 3日超だが入札が付いている
    bid_case = await _make_case(db_session, user, created_at=now - timedelta(days=10))
    db_session.add(
        Bid(case_id=bid_case.id, operator_id=operator.id, amount=10000, status="pending")
    )
    # 対象外3: 3日超・入札0 だが取り下げ済み（open ではない）
    cancelled = await _make_case(
        db_session, user, status="cancelled", created_at=now - timedelta(days=10)
    )
    await db_session.commit()

    with patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch:
        result = await run_reminders(db_session)

    assert result["no_bid"] == 1
    assert dispatch.await_count == 1
    assert dispatch.await_args.args[2] == str(stale.id)

    for case in (stale, fresh, bid_case, cancelled):
        await db_session.refresh(case)
    assert stale.no_bid_reminded_at is not None
    assert fresh.no_bid_reminded_at is None
    assert bid_case.no_bid_reminded_at is None
    assert cancelled.no_bid_reminded_at is None

    with patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch2:
        again = await run_reminders(db_session)
    assert again["no_bid"] == 0
    assert dispatch2.await_count == 0


async def test_no_bid_reminder_email_skipped_when_owner_opted_out(db_session: AsyncSession):
    """依頼者の email_notify_opt_in=False では、実際のメール送信まで抑止される。

    dispatch_no_bid_reminder 自体はモックせず（reminders.py が実値を正しく
    引き渡すかを検証するため）、内側の notify.send_no_bid_reminder のみを
    モックする。LINE 未連携のためメールが唯一の配送経路——それでも opt-out
    ユーザーには送らない。
    """
    now = datetime.now(timezone.utc)
    user, _ = await _make_user(db_session, "nobid_optout_owner@example.com")
    user.email_notify_opt_in = False
    await db_session.commit()

    stale = await _make_case(db_session, user, created_at=now - timedelta(days=4))

    with patch(
        "app.services.notify.send_no_bid_reminder", new_callable=AsyncMock
    ) as email_mock:
        result = await run_reminders(db_session)

    assert result["no_bid"] == 1
    email_mock.assert_not_called()
    await db_session.refresh(stale)
    assert stale.no_bid_reminded_at is not None, "opt-out でも送信済みマーカーは立てる（二重処理防止）"


async def _make_bid_with_created_at(
    db_session: AsyncSession,
    case: Case,
    operator: Operator,
    *,
    status: str,
    created_at: datetime,
    amount: int = 10000,
) -> Bid:
    """created_at を指定できる Bid を作る（_make_case と同じ二段階 commit で server_default を上書き）。"""
    bid = Bid(case_id=case.id, operator_id=operator.id, amount=amount, status=status)
    db_session.add(bid)
    await db_session.commit()
    bid.created_at = created_at
    await db_session.commit()
    await db_session.refresh(bid)
    return bid


async def test_bids_pending_reminder_selects_and_marks_once(db_session: AsyncSession):
    """入札は届いているが2日超・未決定のまま bidding の案件だけを拾い、依頼者へ1回だけ通知する。"""
    now = datetime.now(timezone.utc)
    user, _ = await _make_user(db_session, "bidspending_owner@example.com")
    operator, _ = await _make_operator(db_session, "bidspending_op@example.com")

    stale = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session, stale, operator, status="pending", created_at=now - timedelta(days=3)
    )
    # 対象外1: 入札が届いてからまだ2日経っていない
    fresh = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session, fresh, operator, status="pending", created_at=now - timedelta(days=1)
    )
    # 対象外2: 全入札が取り下げ済み（決めるべき入札が残っていない）
    withdrawn_only = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session, withdrawn_only, operator, status="withdrawn", created_at=now - timedelta(days=5)
    )
    # 対象外3: まだ入札が1件も無い（open のまま。no_bid リマインドの対象であってこちらではない）
    no_bid_case = await _make_case(db_session, user, created_at=now - timedelta(days=5))
    # 対象外4: 既に決定済み（closed）
    decided = await _make_case(db_session, user, status="closed")
    await _make_bid_with_created_at(
        db_session, decided, operator, status="selected", created_at=now - timedelta(days=5)
    )
    # 対象外5: 唯一の pending 入札が停止中業者のもの（依頼者は実際には選べない。
    # security review Medium-1 対応 — bids.py の select_bid が弾く条件と揃える）。
    suspended_op, _ = await _make_operator(db_session, "bidspending_suspended_op@example.com")
    suspended_op.is_suspended = True
    await db_session.commit()
    suspended_only = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session, suspended_only, suspended_op, status="pending", created_at=now - timedelta(days=5)
    )

    with patch(
        "app.services.notify_dispatch.dispatch_bids_pending_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch, patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ):
        result = await run_reminders(db_session)

    assert result["bids_pending"] == 1
    assert dispatch.await_count == 1
    assert dispatch.await_args.args[2] == str(stale.id)

    for case in (stale, fresh, withdrawn_only, no_bid_case, decided, suspended_only):
        await db_session.refresh(case)
    assert stale.bids_pending_reminded_at is not None
    assert fresh.bids_pending_reminded_at is None
    assert withdrawn_only.bids_pending_reminded_at is None
    assert no_bid_case.bids_pending_reminded_at is None
    assert decided.bids_pending_reminded_at is None
    assert suspended_only.bids_pending_reminded_at is None

    with patch(
        "app.services.notify_dispatch.dispatch_bids_pending_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch2, patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ):
        again = await run_reminders(db_session)
    assert again["bids_pending"] == 0
    assert dispatch2.await_count == 0


async def test_bids_pending_reminder_email_skipped_when_owner_opted_out(
    db_session: AsyncSession,
):
    """依頼者の email_notify_opt_in=False では、実際のメール送信まで抑止される
    （test_no_bid_reminder_email_skipped_when_owner_opted_out と同型の検証）。
    """
    now = datetime.now(timezone.utc)
    user, _ = await _make_user(db_session, "bidspending_optout_owner@example.com")
    user.email_notify_opt_in = False
    await db_session.commit()
    operator, _ = await _make_operator(db_session, "bidspending_optout_op@example.com")

    stale = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session, stale, operator, status="pending", created_at=now - timedelta(days=3)
    )

    with patch(
        "app.services.notify.send_bids_pending_reminder", new_callable=AsyncMock
    ) as email_mock, patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder", new_callable=AsyncMock
    ):
        result = await run_reminders(db_session)

    assert result["bids_pending"] == 1
    email_mock.assert_not_called()
    await db_session.refresh(stale)
    assert stale.bids_pending_reminded_at is not None


async def test_bids_pending_reminder_grace_days_boundary(db_session: AsyncSession):
    """猶予日数ちょうどの境界（未経過は含めない・厳密不等号）を確認する（QA review 推奨）。"""
    now = datetime.now(timezone.utc)
    user, _ = await _make_user(db_session, "bidspending_boundary_owner@example.com")
    operator, _ = await _make_operator(db_session, "bidspending_boundary_op@example.com")

    # 対象外: 猶予にまだ1分足りない（テスト実行中の実時間経過で境界がずれても
    # 判定が揺れないよう、ちょうど0ではなく1分のマージンを取る）。
    just_under_grace = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session,
        just_under_grace,
        operator,
        status="pending",
        created_at=now - timedelta(days=BIDS_PENDING_GRACE_DAYS) + timedelta(minutes=1),
    )
    # 対象: 猶予を1分でも超えたら対象
    just_over_grace_case = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session,
        just_over_grace_case,
        operator,
        status="pending",
        created_at=now - timedelta(days=BIDS_PENDING_GRACE_DAYS, minutes=1),
    )

    with patch(
        "app.services.notify_dispatch.dispatch_bids_pending_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch, patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ):
        result = await run_reminders(db_session)

    assert result["bids_pending"] == 1
    assert dispatch.await_args.args[2] == str(just_over_grace_case.id)

    await db_session.refresh(just_under_grace)
    await db_session.refresh(just_over_grace_case)
    assert just_under_grace.bids_pending_reminded_at is None, "猶予に届いていないので対象外"
    assert just_over_grace_case.bids_pending_reminded_at is not None


async def test_bids_pending_reminder_respects_lookback_window(db_session: AsyncSession):
    """遡り窓（REMINDER_LOOKBACK_DAYS）より古い放置は諦めて対象外にする（QA review 推奨）。

    _run_no_bid_reminders と同じ「デプロイ直後の一斉送信防止」ロジックだが、
    こちらは集約サブクエリ（最古の pending 入札）を経由した比較のため
    別立てで検証する。
    """
    now = datetime.now(timezone.utc)
    user, _ = await _make_user(db_session, "bidspending_window_owner@example.com")
    operator, _ = await _make_operator(db_session, "bidspending_window_op@example.com")

    within_window = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session,
        within_window,
        operator,
        status="pending",
        created_at=now - timedelta(days=BIDS_PENDING_GRACE_DAYS + REMINDER_LOOKBACK_DAYS - 1),
    )
    # 対象外: 遡り窓の外（今さら催促しても意味が無いほど古い放置）
    too_old = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session,
        too_old,
        operator,
        status="pending",
        created_at=now - timedelta(days=BIDS_PENDING_GRACE_DAYS + REMINDER_LOOKBACK_DAYS + 1),
    )

    with patch(
        "app.services.notify_dispatch.dispatch_bids_pending_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch, patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ):
        result = await run_reminders(db_session)

    assert result["bids_pending"] == 1
    assert dispatch.await_args.args[2] == str(within_window.id)

    await db_session.refresh(within_window)
    await db_session.refresh(too_old)
    assert within_window.bids_pending_reminded_at is not None
    assert too_old.bids_pending_reminded_at is None, "遡り窓の外は対象外"


async def test_admin_jobs_reminders_requires_admin_and_returns_counts(
    client: AsyncClient, db_session: AsyncSession
):
    """POST /admin/jobs/reminders は admin 限定で {overdue, no_bid, bids_pending} を返す。"""
    user, user_token = await _make_user(db_session, "job_user@example.com")
    _, admin_token = await _make_user(db_session, "job_admin@example.com", role="admin")
    operator, op_token = await _make_operator(db_session, "job_op@example.com")

    today = datetime.now(timezone.utc).date()
    overdue_case = await _make_case(db_session, user, status="closed")
    await _make_transaction(
        db_session,
        overdue_case,
        operator,
        visit_date=today - timedelta(days=2),
        status="visiting",
    )
    await _make_case(
        db_session, user, created_at=datetime.now(timezone.utc) - timedelta(days=5)
    )

    # 依頼者は 403（admin ロールなし）、業者トークンは 401（typ が user でない）
    assert (
        await client.post("/api/v1/admin/jobs/reminders", headers=_auth(user_token))
    ).status_code == 403
    assert (
        await client.post("/api/v1/admin/jobs/reminders", headers=_auth(op_token))
    ).status_code == 401

    with patch(
        "app.services.notify_dispatch.dispatch_visit_overdue",
        new_callable=AsyncMock,
        return_value="delivered",
    ), patch(
        "app.services.notify_dispatch.dispatch_no_bid_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ), patch(
        "app.services.notify_dispatch.dispatch_bids_pending_reminder",
        new_callable=AsyncMock,
        return_value="delivered",
    ):
        r = await client.post("/api/v1/admin/jobs/reminders", headers=_auth(admin_token))
        assert r.status_code == 200, r.text
        assert r.json() == {
            "overdue": 1,
            "no_bid": 1,
            "bids_pending": 0,
            "undelivered": 0,
            "unreachable": 0,
        }

        # 連打しても二重に送らない（マーカーで冪等）
        r = await client.post("/api/v1/admin/jobs/reminders", headers=_auth(admin_token))
        assert r.json() == {
            "overdue": 0,
            "no_bid": 0,
            "bids_pending": 0,
            "undelivered": 0,
            "unreachable": 0,
        }


async def test_overdue_reminder_covers_pending_and_respects_jst_boundary_and_window(
    db_session: AsyncSession,
):
    """pending + visit_date 経路・JST の日付境界・遡り窓を1本で押さえる（r12-review L-3 / H-1）。

    - ``pending``（日程は入っているが visiting へ進んでいない）も対象に含める。
    - JST の「今日」は対象外、「昨日」は対象（UTC 判定だと日本の 0:00〜9:00 の間だけ
      1日ズレる。UTC の日付を使うと today_jst が UTC 日付より先行する時間帯で
      境界がズレるため、判定は必ず JST で行う）。
    - :data:`REMINDER_LOOKBACK_DAYS` より古い放置は拾わない（デプロイ直後の一斉送信防止）。
    """
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    user, _ = await _make_user(db_session, "jst_owner@example.com")
    operator, _ = await _make_operator(db_session, "jst_op@example.com")

    async def _txn(visit_date, status: str) -> Transaction:
        case = await _make_case(db_session, user, status="closed")
        return await _make_transaction(
            db_session, case, operator, visit_date=visit_date, status=status
        )

    yesterday_pending = await _txn(today_jst - timedelta(days=1), "pending")
    today_visiting = await _txn(today_jst, "visiting")
    too_old = await _txn(today_jst - timedelta(days=REMINDER_LOOKBACK_DAYS + 1), "visiting")

    with patch(
        "app.services.notify_dispatch.dispatch_visit_overdue",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch:
        result = await run_reminders(db_session)

    assert result["overdue"] == 1
    assert {call.args[2] for call in dispatch.await_args_list} == {str(yesterday_pending.id)}

    for txn in (yesterday_pending, today_visiting, too_old):
        await db_session.refresh(txn)
    assert yesterday_pending.overdue_reminded_at is not None
    assert today_visiting.overdue_reminded_at is None, "JST の当日は対象外"
    assert too_old.overdue_reminded_at is None, "遡り窓の外は対象外"


async def test_reminder_claims_before_dispatch_and_never_resends_on_failure(
    db_session: AsyncSession,
):
    """通知前にマーカーを確定（claim→commit→通知）し、通知失敗でも再送しない（H-2 / M-5）。

    dispatch の内側から同じ DB を読み、その時点で既に ``overdue_reminded_at`` が
    入っていることを確認する（= 二重送信の窓が閉じている）。さらに外部 HTTP 呼び出しの
    境界（``line_notify.push_visit_overdue``）が例外を投げても1周は完走し、次周で
    再送されないことを確認する。

    patch 対象は ``dispatch_visit_overdue`` 自体ではなく ``line_notify.push_visit_overdue``
    （外部 HTTP 呼び出しの直前）に限定する。``dispatch_*`` を直接 patch すると
    ``_best_effort`` のラップより外側で差し替わってしまい、_best_effort が例外を
    FAILED へ畳む契約そのものを検証できない（過去にこれが原因で本不具合を検出
    できていなかった＝偽陰性）。
    """
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    user, _ = await _make_user(db_session, "claim_owner@example.com")
    operator, _ = await _make_operator(db_session, "claim_op@example.com")
    # LINE 連携済みにしておく（未連携だと push_visit_overdue が一度も呼ばれず
    # メールへフォールバックしてしまい、この境界での失敗を再現できない）。
    user.line_user_id = "Uclaim-owner-0000000000000000"
    operator.line_user_id = "Uclaim-op-00000000000000000000"
    await db_session.commit()
    case = await _make_case(db_session, user, status="closed")
    txn = await _make_transaction(
        db_session, case, operator, visit_date=today_jst - timedelta(days=1), status="visiting"
    )

    marked_at_dispatch_time: list[bool] = []

    async def _explode(*args, **kwargs) -> bool:
        marked = await db_session.scalar(
            select(Transaction.overdue_reminded_at).where(Transaction.id == txn.id)
        )
        marked_at_dispatch_time.append(marked is not None)
        raise RuntimeError("LINE API down")

    with patch(
        "app.services.line_notify.push_visit_overdue", side_effect=_explode
    ), patch(
        # 渡されたコルーチンは close() する（未 await の RuntimeWarning を出さない）。
        "app.services.reminders.alerts.fire_and_forget",
        side_effect=lambda coro: coro.close(),
    ) as fire:
        result = await run_reminders(db_session)

    assert result["overdue"] == 1
    assert marked_at_dispatch_time == [True, True], "通知の時点でマーカーが未確定（二重送信の窓）"
    # 失敗のたびに個別発報せず、1周の合算結果を1本のアラートへ集約する（新方式）。
    assert fire.call_count == 1, "1周につき1本のアラートへ集約されていない"

    # 2周目: 失敗した通知は再送しない（同じ催促が何通も飛ぶ害の方が大きい）。
    with patch(
        "app.services.notify_dispatch.dispatch_visit_overdue",
        new_callable=AsyncMock,
        return_value="delivered",
    ) as dispatch2:
        again = await run_reminders(db_session)
    assert again["overdue"] == 0
    assert dispatch2.await_count == 0


# ──────────── DispatchOutcome 導入後: 配送失敗の集約アラート（1周1本）契約 ────────────
#
# ここから先は notify_dispatch.dispatch_* 自体を patch しない。patch 境界は
# line_notify.push_* / notify.send_*（外部 HTTP 呼び出しの直前）に限定する
# （新しいテストルール。dispatch_* を直接 patch すると _best_effort のラップより
# 外側で差し替わり、DispatchOutcome の分岐そのものを検証できない）。


async def _make_line_connected_user(
    db_session: AsyncSession, email: str, line_user_id: str
) -> User:
    user, _ = await _make_user(db_session, email)
    user.line_user_id = line_user_id
    await db_session.commit()
    await db_session.refresh(user)
    return user


async def _make_line_connected_operator(
    db_session: AsyncSession, email: str, line_user_id: str
) -> Operator:
    operator, _ = await _make_operator(db_session, email)
    operator.line_user_id = line_user_id
    await db_session.commit()
    await db_session.refresh(operator)
    return operator


async def test_overdue_reminder_dispatch_failure_sends_single_aggregated_alert(
    db_session: AsyncSession,
):
    """LINE・メールとも失敗（対象2宛先=依頼者＋業者）→ warning アラート1本、不達件数2を本文に含む。

    dispatch_* 自体は本物を通し、外部 HTTP 呼び出しの境界（line_notify.push_* /
    notify.send_*）だけを失敗させる（本不具合の核心シナリオ＝黙った False の連鎖）。
    """
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    user = await _make_line_connected_user(
        db_session, "overdue_alert_owner@example.com", "Uoverdue-owner-000000000000000"
    )
    operator = await _make_line_connected_operator(
        db_session, "overdue_alert_op@example.com", "Uoverdue-op-0000000000000000000"
    )
    case = await _make_case(db_session, user, status="closed")
    txn = await _make_transaction(
        db_session, case, operator, visit_date=today_jst - timedelta(days=1), status="visiting"
    )

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result == {
        "overdue": 1,
        "no_bid": 0,
        "bids_pending": 0,
        "undelivered": 2,
        "unreachable": 0,
    }
    send_alert.assert_called_once()
    _, kwargs = send_alert.call_args
    assert kwargs["severity"] == "warning"
    assert kwargs["key"] == "reminder_dispatch_failed"
    body = send_alert.call_args.args[1]
    assert "2 件が届いていません" in body
    assert "マーカー確定済みのため再送されません" in body
    resolve_alert.assert_not_called()

    # claim（送信済みマーカー）は通知の成否に関わらず既に確定済み。
    await db_session.refresh(txn)
    assert txn.overdue_reminded_at is not None

    # 翌周: 対象が無い（＝ delivered_total も failed_total も0）ので再送されず、
    # is_active が True でも resolve_alert は呼ばれない（確保0件の空周は復旧通知の対象外）。
    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock
    ) as push_next, patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock
    ) as send_next, patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert2, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert2, patch(
        "app.services.reminders.alerts.is_active", return_value=True
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        again = await run_reminders(db_session)

    assert again == {
        "overdue": 0,
        "no_bid": 0,
        "bids_pending": 0,
        "undelivered": 0,
        "unreachable": 0,
    }
    push_next.assert_not_called()
    send_next.assert_not_called()
    send_alert2.assert_not_called()
    resolve_alert2.assert_not_called()


async def test_overdue_reminder_recovery_sends_resolve_alert_once(db_session: AsyncSession):
    """失敗周のあと配送が復旧すると resolve_alert が1回呼ばれる（is_active=True が前提）。"""
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    user = await _make_line_connected_user(
        db_session, "overdue_recover_owner@example.com", "Uoverdue-recover-owner-0000000"
    )
    operator = await _make_line_connected_operator(
        db_session, "overdue_recover_op@example.com", "Uoverdue-recover-op-00000000000"
    )
    case = await _make_case(db_session, user, status="closed")
    await _make_transaction(
        db_session, case, operator, visit_date=today_jst - timedelta(days=1), status="visiting"
    )

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock, return_value=True
    ) as push, patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock
    ) as send, patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert, patch(
        # 前周の失敗で reminder_dispatch_failed だけが発報済み（発報中）という前提を
        # key 単位で明示的に与える（reminder_all_unreachable は発報されていない）。
        "app.services.reminders.alerts.is_active",
        side_effect=lambda key: key == "reminder_dispatch_failed",
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result["overdue"] == 1
    assert result["undelivered"] == 0
    assert push.await_count == 2, "依頼者・業者の双方へ試行する"
    send.assert_not_called()  # LINE 成功のためメールへフォールバックしない
    send_alert.assert_not_called()
    resolve_alert.assert_called_once()
    assert resolve_alert.call_args.args[0] == "reminder_dispatch_failed"


async def test_overdue_reminder_unreachable_recipients_are_not_alerted(db_session: AsyncSession):
    """LINE未連携かつ仮メールのみ（＝試行できる宛先が無い）は unreachable に計上され、失敗扱いにしない。"""
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    placeholder_user_email = f"line-{uuid.uuid4().hex}@line.katazuke.internal"
    placeholder_op_email = f"line-{uuid.uuid4().hex}@line.katazuke.internal"
    user, _ = await _make_user(db_session, placeholder_user_email)
    operator, _ = await _make_operator(db_session, placeholder_op_email)
    case = await _make_case(db_session, user, status="closed")
    await _make_transaction(
        db_session, case, operator, visit_date=today_jst - timedelta(days=1), status="visiting"
    )

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock
    ) as push, patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock
    ) as send, patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result == {
        "overdue": 1,
        "no_bid": 0,
        "bids_pending": 0,
        "undelivered": 0,
        "unreachable": 2,
    }
    push.assert_not_called()
    send.assert_not_called()
    send_alert.assert_not_called()


async def test_no_bid_reminder_dispatch_failure_sends_alert_with_no_bid_breakdown(
    db_session: AsyncSession,
):
    """入札ゼロ放置リマインドの配送失敗も同じ集約アラート契約に従う（内訳に no_bid が出る）。"""
    now = datetime.now(timezone.utc)
    user = await _make_line_connected_user(
        db_session, "nobid_alert_owner@example.com", "Unobid-alert-owner-00000000000"
    )
    await _make_case(db_session, user, created_at=now - timedelta(days=4))

    with patch(
        "app.services.line_notify.push_no_bid_reminder", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.notify.send_no_bid_reminder", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result["no_bid"] == 1
    assert result["undelivered"] == 1
    send_alert.assert_called_once()
    body = send_alert.call_args.args[1]
    assert "overdue=0 no_bid=1 bids_pending=0" in body
    resolve_alert.assert_not_called()


async def test_bids_pending_reminder_dispatch_failure_sends_alert_with_bids_pending_breakdown(
    db_session: AsyncSession,
):
    """入札未決定リマインドの配送失敗も同じ集約アラート契約に従う（内訳に bids_pending が出る）。"""
    now = datetime.now(timezone.utc)
    user = await _make_line_connected_user(
        db_session, "bidspending_alert_owner@example.com", "Ubidspending-alert-owner-000000"
    )
    operator, _ = await _make_operator(db_session, "bidspending_alert_op@example.com")
    case = await _make_case(db_session, user, status="bidding")
    await _make_bid_with_created_at(
        db_session, case, operator, status="pending", created_at=now - timedelta(days=3)
    )

    with patch(
        "app.services.line_notify.push_bids_pending_reminder",
        new_callable=AsyncMock,
        return_value=False,
    ), patch(
        "app.services.notify.send_bids_pending_reminder", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result["bids_pending"] == 1
    assert result["undelivered"] == 1
    send_alert.assert_called_once()
    body = send_alert.call_args.args[1]
    assert "overdue=0 no_bid=0 bids_pending=1" in body
    resolve_alert.assert_not_called()


async def test_reminder_mixed_cycle_aggregates_single_alert_with_partial_failure(
    db_session: AsyncSession,
):
    """混在周（overdue は失敗・no_bid は成功）→ アラートは1本のみ・内訳は overdue のみ・resolve は呼ばれない。"""
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    now = datetime.now(timezone.utc)

    overdue_user = await _make_line_connected_user(
        db_session, "mixed_overdue_owner@example.com", "Umixed-overdue-owner-0000000000"
    )
    overdue_operator = await _make_line_connected_operator(
        db_session, "mixed_overdue_op@example.com", "Umixed-overdue-op-00000000000000"
    )
    overdue_case = await _make_case(db_session, overdue_user, status="closed")
    await _make_transaction(
        db_session,
        overdue_case,
        overdue_operator,
        visit_date=today_jst - timedelta(days=1),
        status="visiting",
    )

    no_bid_user = await _make_line_connected_user(
        db_session, "mixed_nobid_owner@example.com", "Umixed-nobid-owner-000000000000"
    )
    await _make_case(db_session, no_bid_user, created_at=now - timedelta(days=4))

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.line_notify.push_no_bid_reminder", new_callable=AsyncMock, return_value=True
    ), patch(
        "app.services.notify.send_no_bid_reminder", new_callable=AsyncMock
    ) as send_no_bid, patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result["overdue"] == 1
    assert result["no_bid"] == 1
    assert result["undelivered"] == 2
    send_no_bid.assert_not_called()  # LINE 成功のためメールへフォールバックしない
    send_alert.assert_called_once()
    body = send_alert.call_args.args[1]
    assert "overdue=2 no_bid=0 bids_pending=0" in body
    resolve_alert.assert_not_called()


async def test_dispatch_failure_alert_body_excludes_destination_pii(db_session: AsyncSession):
    """失敗アラート本文には宛先そのもの（email・line_user_id）を含めない（security review Low-2）。

    本文に載せてよいのは transaction_id/case_id と当事者区分（user/operator）だけ。
    ``_best_effort`` の既存方針（宛先は本文へ出さない）が集約アラートでも守られて
    いることを、将来 context に email 等を足す改修が入ったら赤くなる形で固定する。
    """
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    owner_email = "pii_owner@example.com"
    owner_line_user_id = "Upii-owner-00000000000000000000"
    op_email = "pii_op@example.com"
    op_line_user_id = "Upii-op-000000000000000000000000"
    user = await _make_line_connected_user(db_session, owner_email, owner_line_user_id)
    operator = await _make_line_connected_operator(db_session, op_email, op_line_user_id)
    case = await _make_case(db_session, user, status="closed")
    txn = await _make_transaction(
        db_session, case, operator, visit_date=today_jst - timedelta(days=1), status="visiting"
    )

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock, return_value=False
    ), patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        await run_reminders(db_session)

    send_alert.assert_called_once()
    title, body = send_alert.call_args.args[0], send_alert.call_args.args[1]
    for leaked in (owner_email, owner_line_user_id, op_email, op_line_user_id, "@"):
        assert leaked not in title
        assert leaked not in body
    # 識別子（transaction_id・当事者区分）は載ってよい・載る。
    assert str(txn.id) in body
    assert "party=user" in body
    assert "party=operator" in body


async def test_dispatch_and_tally_unknown_outcome_is_not_counted_as_delivered() -> None:
    """DispatchOutcome の三値いずれにも一致しない戻り値は delivered へ黙って倒さない。

    security review Low-1: delivered 扱いにすると「例外もなく黙って不達」という
    本件と同種の盲点を、実装バグ経由で再生産してしまう。unknown カウンタへ分離
    されることを直接固定する（届かなかった証拠は無いため failed にも計上しない）。
    """
    tally = ReminderDispatchTally()

    async def _returns_something_unexpected(*args: object) -> str:  # type: ignore[return-value]
        return "not-a-real-outcome"

    await _dispatch_and_tally(tally, _returns_something_unexpected, context="ctx-unknown")

    assert tally.unknown == 1
    assert tally.delivered == 0
    assert tally.failed == 0
    assert tally.skipped == 0
    assert tally.attempted == 1


async def test_reminder_all_unreachable_triggers_systemic_alert(db_session: AsyncSession):
    """対象10件以上が全件 unreachable（0件送信）になると系統障害として別アラートを出す。

    failed が1件も無いまま全滅すると reminder_dispatch_failed の発報条件
    （failed_total > 0）には触れず沈黙してしまう（security review Low-3）。
    """
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    for i in range(_ALL_UNREACHABLE_MIN_ATTEMPTED // 2):
        placeholder_user_email = f"line-{uuid.uuid4().hex}@line.katazuke.internal"
        placeholder_op_email = f"line-{uuid.uuid4().hex}@line.katazuke.internal"
        user, _ = await _make_user(db_session, placeholder_user_email)
        operator, _ = await _make_operator(db_session, placeholder_op_email)
        case = await _make_case(db_session, user, status="closed")
        await _make_transaction(
            db_session, case, operator, visit_date=today_jst - timedelta(days=1 + i), status="visiting"
        )

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock
    ) as push, patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock
    ) as send, patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result["undelivered"] == 0
    assert result["unreachable"] == _ALL_UNREACHABLE_MIN_ATTEMPTED
    push.assert_not_called()
    send.assert_not_called()
    send_alert.assert_called_once()
    _, kwargs = send_alert.call_args
    assert kwargs["key"] == "reminder_all_unreachable"
    assert kwargs["severity"] == "warning"


async def test_reminder_all_unreachable_below_threshold_is_not_alerted(db_session: AsyncSession):
    """全滅でも件数が閾値未満（平常運転の範囲）なら系統障害アラートは出さない。

    既存の test_overdue_reminder_unreachable_recipients_are_not_alerted が
    reminder_dispatch_failed を出さないことは検証済みだが、こちらは
    reminder_all_unreachable も出ないことを明示的に固定する。
    """
    today_jst = datetime.now(timezone.utc).astimezone(JST).date()
    placeholder_user_email = f"line-{uuid.uuid4().hex}@line.katazuke.internal"
    placeholder_op_email = f"line-{uuid.uuid4().hex}@line.katazuke.internal"
    user, _ = await _make_user(db_session, placeholder_user_email)
    operator, _ = await _make_operator(db_session, placeholder_op_email)
    case = await _make_case(db_session, user, status="closed")
    await _make_transaction(
        db_session, case, operator, visit_date=today_jst - timedelta(days=1), status="visiting"
    )

    with patch(
        "app.services.line_notify.push_visit_overdue", new_callable=AsyncMock
    ), patch(
        "app.services.notify.send_visit_overdue", new_callable=AsyncMock
    ), patch(
        "app.services.reminders.alerts.send_alert", new_callable=AsyncMock
    ) as send_alert, patch(
        "app.services.reminders.alerts.resolve_alert", new_callable=AsyncMock
    ) as resolve_alert, patch(
        "app.services.reminders.alerts.is_active", return_value=False
    ), patch(
        "app.services.reminders.alerts.fire_and_forget", side_effect=lambda coro: coro.close()
    ):
        result = await run_reminders(db_session)

    assert result["unreachable"] == 2
    assert result["unreachable"] < _ALL_UNREACHABLE_MIN_ATTEMPTED
    send_alert.assert_not_called()
    resolve_alert.assert_not_called()

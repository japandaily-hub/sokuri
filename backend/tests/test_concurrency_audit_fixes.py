"""同時実行の監査（2026-12）で直した不具合の回帰テスト。

SQLite では行ロックが無視されるため、実際の同時実行は CI の
scripts/pg_concurrency_check.py で確かめる。ここでは「ロック待ちの間に状態が変わった」
状況を差し込みで再現し、ロック句は PostgreSQL の方言でコンパイルして固定する。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, func, select, update
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.endpoints import bids as bids_module
from app.db.models.bid import Bid
from app.db.models.operator import Operator
from app.db.models.transaction import Transaction
from app.services.visit_schedule import today_jst
from tests.test_txn_state_integrity import (
    _auth,
    _bid,
    _create_case,
    _create_transaction,
    _make_admin,
    _signup_user,
    _verified_operator,
    create_test_app,
)


@pytest.fixture
async def client(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    async with AsyncClient(
        transport=ASGITransport(app=create_test_app(db_session)), base_url="http://test"
    ) as ac:
        yield ac


async def _parties(client: AsyncClient, db_session: AsyncSession) -> tuple[str, str, str, str]:
    admin = await _make_admin(client, db_session)
    user = await _signup_user(client)
    operator, operator_id = await _verified_operator(client, admin, "audit_op@example.com")
    return admin, user, operator, operator_id


# ──────────────── 入札: ロック待ちの間の停止・退会・承認取消 ────────────────


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"is_suspended": True}, 403),
        ({"deleted_at": datetime.now(timezone.utc)}, 401),
        ({"vendor_status": "pending"}, 403),
    ],
)
async def test_create_bid_rechecks_operator_after_lock(
    client: AsyncClient, db_session: AsyncSession, monkeypatch, changes: dict, expected: int
):
    _, user, operator, operator_id = await _parties(client, db_session)
    case = await _create_case(client, user)
    original = bids_module.lock_case_row

    async def _lock_then_change(session: AsyncSession, case_id: uuid.UUID) -> None:
        await original(session, case_id)
        await session.execute(
            update(Operator)
            .where(Operator.id == uuid.UUID(operator_id))
            .values(**changes)
            .execution_options(synchronize_session=False)
        )

    monkeypatch.setattr(bids_module, "lock_case_row", _lock_then_change)
    r = await client.post(
        f"/api/v1/cases/{case['id']}/bids", json={"amount": 10000}, headers=_auth(operator)
    )
    assert r.status_code == expected, r.text
    assert await db_session.scalar(select(func.count()).select_from(Bid)) == 0


# ──────────────── 退会と業者選択の直列化 ────────────────


async def test_withdrawal_locks_own_cases_in_id_order_before_counting(
    client: AsyncClient, db_session: AsyncSession, db_engine
):
    user = await _signup_user(client)
    await _create_case(client, user)
    statements: list[str] = []

    def _capture(conn: Any, clauseelement: Any, *_args: Any) -> None:
        statements.append(str(clauseelement.compile(dialect=postgresql.dialect())))

    event.listen(db_engine.sync_engine, "before_execute", _capture)
    try:
        r = await client.request(
            "DELETE",
            "/api/v1/users/me",
            json={"confirm": True, "password": "password123"},
            headers=_auth(user),
        )
    finally:
        event.remove(db_engine.sync_engine, "before_execute", _capture)
    assert r.status_code == 200, r.text

    lock = next(
        i
        for i, sql in enumerate(statements)
        if "FROM cases" in sql and "ORDER BY cases.id FOR UPDATE" in sql
    )
    count = next(
        i for i, sql in enumerate(statements) if "count(*)" in sql and "FROM transactions" in sql
    )
    assert lock < count


# ──────────────── 終了した取引の「減額申請中」とチャットの軽い確認 ────────────────


async def _confirm_today(client: AsyncClient, user: str, txn_id: str) -> None:
    r = await client.post(
        f"/api/v1/transactions/{txn_id}/schedule/confirm",
        json={"visit_date": today_jst().isoformat(), "visit_time_slot": "時間指定なし"},
        headers=_auth(user),
    )
    assert r.status_code == 200, r.text


async def _reduce(client: AsyncClient, operator: str, txn_id: str):
    return await client.post(
        f"/api/v1/transactions/{txn_id}/reduction",
        json={"requested_amount": 20000, "reason": "想定より荷物が多かったため"},
        headers=_auth(operator),
    )


async def test_cancelled_transaction_has_no_pending_reduction_flag(
    client: AsyncClient, db_session: AsyncSession
):
    _, user, operator, _ = await _parties(client, db_session)
    _, txn_id = await _create_transaction(client, user, operator)
    await _confirm_today(client, user, txn_id)
    r = await _reduce(client, operator, txn_id)
    assert r.status_code == 201, r.text

    r = await client.get("/api/v1/transactions", headers=_auth(operator))
    assert r.json()[0]["has_pending_reduction"] is True
    r = await client.post(f"/api/v1/transactions/{txn_id}/cancel", headers=_auth(user))
    assert r.status_code == 200, r.text
    r = await client.get("/api/v1/transactions", headers=_auth(operator))
    assert r.json()[0]["has_pending_reduction"] is False


async def test_list_messages_reads_only_party_columns_and_keeps_authz(
    client: AsyncClient, db_session: AsyncSession, db_engine
):
    admin, user, operator, _ = await _parties(client, db_session)
    other_user = await _signup_user(client, "audit_other@example.com")
    other_op, _ = await _verified_operator(client, admin, "audit_op2@example.com")
    _, txn_id = await _create_transaction(client, user, operator)
    url = f"/api/v1/transactions/{txn_id}/messages"
    r = await client.post(url, json={"body": "よろしくお願いします"}, headers=_auth(user))
    assert r.status_code == 201, r.text

    statements: list[str] = []

    def _capture(conn: Any, cursor: Any, statement: str, *_args: Any) -> None:
        statements.append(statement)

    event.listen(db_engine.sync_engine, "before_cursor_execute", _capture)
    try:
        r = await client.get(url, headers=_auth(operator))
    finally:
        event.remove(db_engine.sync_engine, "before_cursor_execute", _capture)
    assert r.status_code == 200, r.text
    assert [(m["body"], m["mine"]) for m in r.json()] == [("よろしくお願いします", False)]
    # 認証 + 当事者の確認 + 本文の3文だけ。写真・入札・減額・口コミは読まない。
    assert len(statements) == 3, statements

    for token, status_code in ((user, 200), (admin, 200), (other_user, 403), (other_op, 403)):
        r = await client.get(url, headers=_auth(token))
        assert r.status_code == status_code, r.text
    r = await client.get(f"/api/v1/transactions/{uuid.uuid4()}/messages", headers=_auth(user))
    assert r.status_code == 404, r.text


# ──────────────── 減額申請の時期 ────────────────


async def test_reduction_is_accepted_only_from_the_visit_date(
    client: AsyncClient, db_session: AsyncSession
):
    _, user, operator, _ = await _parties(client, db_session)
    _, txn_id = await _create_transaction(client, user, operator)

    r = await _reduce(client, operator, txn_id)
    assert r.status_code == 409, r.text
    assert "訪問日" in r.json()["detail"]

    await _confirm_today(client, user, txn_id)
    txn = await db_session.get(Transaction, uuid.UUID(txn_id))
    assert txn is not None
    txn.visit_date = today_jst() + timedelta(days=1)
    await db_session.commit()
    r = await _reduce(client, operator, txn_id)
    assert r.status_code == 409, r.text

    # 日付を持たない確定済みの取引（旧データ）は止めない。
    txn.visit_date = None
    await db_session.commit()
    r = await _reduce(client, operator, txn_id)
    assert r.status_code == 201, r.text

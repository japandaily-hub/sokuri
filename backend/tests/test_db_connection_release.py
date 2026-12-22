"""リクエストのセッションが DB 接続を「応答の後」まで持ち続けないことの回帰テスト。

``get_session`` は yield 依存で、後始末は BackgroundTasks（通知・AI 解析。最長120秒）の後に
走る。応答用の読み直しや認証で取った接続がその間返らないと、プール（5+5）が枯渇する。

他のテストは ``get_session`` を単一セッションへ差し替えるため、この不具合を観測できない。
ここでは差し替えずに本物の ``get_session`` を使い、接続プールの貸し出し数を数える。
"""

from __future__ import annotations

import uuid
from typing import Any, AsyncIterator

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import AsyncAdaptedQueuePool

from app.api.v1.router import api_router
from app.db.base import Base
from app.db.models.operator import Operator
from app.db.models.user import User
from app.services import notify_dispatch
from tests.test_image_metadata_strip import _CLEAN_JPEG

# 保存前のメタデータ除去が受け付ける最小の JPEG。
_JPEG = _CLEAN_JPEG


@pytest.fixture
async def pool_engine(tmp_path, monkeypatch):
    """接続の貸し出し数を数えられる（QueuePool の）ファイル SQLite エンジン。"""
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{(tmp_path / 'pool.db').as_posix()}",
        poolclass=AsyncAdaptedQueuePool,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)
    monkeypatch.setattr("app.db.session.AsyncSessionLocal", factory)
    yield engine
    await engine.dispose()


@pytest.fixture
async def client(pool_engine) -> AsyncIterator[AsyncClient]:
    app = FastAPI()
    app.include_router(api_router, prefix="/api/v1")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _signup_user(client: AsyncClient) -> str:
    r = await client.post(
        "/api/v1/auth/signup",
        json={"agreed_terms": True, "email": f"u-{uuid.uuid4().hex}@example.com", "password": "password123"},
    )
    assert r.status_code == 201, r.text
    return r.json()["access_token"]


async def _signup_operator(client: AsyncClient, *, active: bool = True) -> tuple[str, uuid.UUID]:
    """業者を作る。承認（active 化）は DB を直接書き換える（admin の作成を省くため）。"""
    from app.db import session as db_session_module
    from app.db.models.invite import Invite

    code = uuid.uuid4().hex[:16]
    async with db_session_module.AsyncSessionLocal() as session:
        session.add(Invite(code=code))
        await session.commit()
    r = await client.post(
        "/api/v1/auth/operator/signup",
        json={
            "company_name": "接続検証業者",
            "email": f"o-{uuid.uuid4().hex}@example.com",
            "password": "password123",
            "license_number": "第301234567890号",
            "agreed": True,
            "invite_code": code,
        },
    )
    assert r.status_code == 201, r.text
    operator_id = uuid.UUID(r.json()["operator"]["id"])
    if active:
        async with db_session_module.AsyncSessionLocal() as session:
            operator = await session.get(Operator, operator_id)
            assert operator is not None
            operator.vendor_status = "active"
            await session.commit()
    return r.json()["access_token"], operator_id


def _case_payload() -> dict[str, Any]:
    return {
        "purpose": "片付け整理",
        "prefecture": "神奈川県",
        "city": "横浜市青葉区",
        "address_detail": "桜丘1-2-3",
        "housing_type": "マンション",
        "floor_plan": "2LDK",
    }


def _record_checkouts(monkeypatch, pool_engine, target: Any, name: str, seen: list[int]) -> None:
    """``target.name`` を、呼ばれた時点の貸し出し接続数を記録するだけの関数へ差し替える。"""

    async def _fake(*_args: Any, **_kwargs: Any) -> None:
        seen.append(pool_engine.pool.checkedout())

    monkeypatch.setattr(target, name, _fake)


# ──────────────── 応答の後（BackgroundTasks）に接続を持たない ────────────────


async def test_background_tasks_run_without_request_connection(client, pool_engine, monkeypatch):
    """案件作成・入札・引き上げ・落札の通知と解析は、接続を返した後に走る。"""
    from app.api.v1.endpoints import cases

    seen: dict[str, list[int]] = {}
    for name in (
        "dispatch_case_created",
        "dispatch_bid_received",
        "dispatch_bid_updated",
        "dispatch_bid_selected",
    ):
        seen[name] = []
        _record_checkouts(monkeypatch, pool_engine, notify_dispatch, name, seen[name])
    seen["analysis"] = []
    _record_checkouts(monkeypatch, pool_engine, cases, "_run_case_ai_analysis", seen["analysis"])

    user = await _signup_user(client)
    operator, _ = await _signup_operator(client)
    r = await client.post("/api/v1/cases", json=_case_payload(), headers=_auth(user))
    assert r.status_code == 201, r.text
    case_id = r.json()["id"]
    r = await client.post(
        f"/api/v1/cases/{case_id}/bids", json={"amount": 10000}, headers=_auth(operator)
    )
    assert r.status_code == 201, r.text
    bid_id = r.json()["id"]
    r = await client.patch(
        f"/api/v1/cases/{case_id}/bids/me", json={"amount": 20000}, headers=_auth(operator)
    )
    assert r.status_code == 200, r.text
    r = await client.post(f"/api/v1/cases/{case_id}/bids/{bid_id}/select", headers=_auth(user))
    assert r.status_code == 201, r.text

    assert seen == {name: [0] for name in seen}


def test_every_route_releases_connection_before_response():
    """構造検査: 全 API ルート（BackgroundTasks の有無を問わない）が解放の依存を持ち、
    セッションは1リクエスト1本のままである。忘れた（外した）ら落ちる。"""
    from fastapi.dependencies.models import Dependant

    from app.api.db_release import release_db_connection_before_response
    from app.db.session import get_session
    from app.main import create_app
    from tests.effective_routes import effective_api_routes

    def _walk(dependant: Dependant):
        yield dependant
        for child in dependant.dependencies:
            yield from _walk(child)

    checked_background = 0
    for route in effective_api_routes(create_app()):
        # main.py が直接持つ診断ルートは DB も BackgroundTasks も使わないため対象外。
        if not route.original.endpoint.__module__.startswith("app.api.v1."):
            continue
        nodes = list(_walk(route.dependant))
        release = [n for n in nodes if n.call is release_db_connection_before_response]
        assert release, f"接続解放の依存が無い: {route.path}"
        assert all(n.scope == "function" for n in release), route.path
        # scope の指定が混ざると依存キャッシュが分かれ、1リクエストで2セッションになる。
        session_scopes = {n.scope or "request" for n in nodes if n.call is get_session}
        assert session_scopes == {"request"}, route.path
        if any(n.background_tasks_param_name for n in nodes):
            checked_background += 1
    assert checked_background >= 20, "BackgroundTasks を使うルートを検査できていない"


# ──────────────── 共通の接続解放は、commit していない変更を保存しない ────────────────


async def test_release_dependency_discards_uncommitted_changes(db_session):
    from sqlalchemy import func, select

    from app.api.db_release import release_db_connection_before_response

    async def _run() -> None:
        dependency = release_db_connection_before_response(db_session)
        await anext(dependency)
        await db_session.execute(select(User.id))
        db_session.add(User(email="not-committed@example.com"))
        with pytest.raises(StopAsyncIteration):
            await anext(dependency)

    await _run()
    assert not db_session.in_transaction()
    assert await db_session.scalar(select(func.count()).select_from(User)) == 0


# ──────────────── 本文の受信・外部待ちの間に接続を持たない ────────────────


async def test_photo_upload_holds_no_connection_while_receiving_and_saving(
    client, pool_engine, monkeypatch
):
    from app.services import storage

    seen: list[int] = []

    async def _body() -> AsyncIterator[bytes]:
        seen.append(pool_engine.pool.checkedout())
        yield _JPEG

    async def _save(*_args: Any) -> None:
        seen.append(pool_engine.pool.checkedout())

    monkeypatch.setattr(storage, "save_bytes", _save)
    user = await _signup_user(client)
    r = await client.put(
        f"/api/v1/upload/{uuid.uuid4().hex}.jpg", content=_body(), headers=_auth(user)
    )
    assert r.status_code == 204, r.text
    assert seen == [0, 0]


async def test_license_upload_holds_no_connection_while_receiving(client, pool_engine):
    operator, _ = await _signup_operator(client, active=False)
    boundary = "kdzboundary"
    head = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\n'
        "Content-Type: image/jpeg\r\n\r\n"
    ).encode()
    seen: list[int] = []

    async def _body() -> AsyncIterator[bytes]:
        seen.append(pool_engine.pool.checkedout())
        yield head + _JPEG + f"\r\n--{boundary}--\r\n".encode()

    r = await client.post(
        "/api/v1/operator/license-image",
        content=_body(),
        headers={**_auth(operator), "Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert r.status_code == 200, r.text
    assert seen == [0]


async def test_license_upload_rechecks_operator_after_body(client, pool_engine):
    """本文の受信中に退会した業者の画像は保存しない（退会で消した書類を書き戻さない）。"""
    from datetime import datetime, timezone

    from app.db import session as db_session_module

    operator, operator_id = await _signup_operator(client)
    boundary = "kdzboundary"

    async def _body() -> AsyncIterator[bytes]:
        async with db_session_module.AsyncSessionLocal() as session:
            row = await session.get(Operator, operator_id)
            assert row is not None
            row.deleted_at = datetime.now(timezone.utc)
            await session.commit()
        yield (
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\n\r\n'
        ).encode() + _JPEG + f"\r\n--{boundary}--\r\n".encode()

    r = await client.post(
        "/api/v1/operator/license-image",
        content=_body(),
        headers={**_auth(operator), "Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert r.status_code == 401, r.text
    async with db_session_module.AsyncSessionLocal() as session:
        row = await session.get(Operator, operator_id)
        assert row is not None and row.license_image_uploaded_at is None


async def test_upload_returns_503_when_all_slots_are_busy(client, monkeypatch):
    import asyncio

    from app.services import upload_slots

    user = await _signup_user(client)
    monkeypatch.setattr(upload_slots, "_semaphore", asyncio.Semaphore(0))
    monkeypatch.setattr(upload_slots, "UPLOAD_SLOT_WAIT_SEC", 0.05)
    r = await client.put(f"/api/v1/upload/{uuid.uuid4().hex}.jpg", content=_JPEG, headers=_auth(user))
    assert r.status_code == 503, r.text
    assert r.headers["retry-after"] == "10"


async def test_analyze_waits_for_ai_without_connection_and_times_out(
    client, pool_engine, monkeypatch
):
    import asyncio

    from app.api.v1.endpoints import analyze

    seen: list[int] = []

    async def _slow(_image: str) -> None:
        seen.append(pool_engine.pool.checkedout())
        await asyncio.sleep(5)

    monkeypatch.setattr(analyze, "analyze_image", _slow)
    monkeypatch.setattr(analyze, "_ANALYZE_DEADLINE_SEC", 0.05)
    user = await _signup_user(client)
    r = await client.post(
        "/api/v1/analyze", json={"base_image": "data:image/jpeg;base64,AAAA"}, headers=_auth(user)
    )
    assert r.status_code == 503, r.text
    assert seen == [0]


async def test_add_item_photo_checks_storage_without_connection_and_after_authz(
    client, pool_engine, monkeypatch
):
    from app.services import storage

    seen: list[int] = []

    async def _exists(_key: str) -> bool:
        seen.append(pool_engine.pool.checkedout())
        return True

    monkeypatch.setattr(storage, "exists", _exists)
    owner = await _signup_user(client)
    other = await _signup_user(client)
    r = await client.post(
        "/api/v1/cases",
        json={**_case_payload(), "items": [{"name": "冷蔵庫", "photos": [{"storage_key": f"{uuid.uuid4().hex}.jpg"}]}]},
        headers=_auth(owner),
    )
    assert r.status_code == 201, r.text
    case = r.json()
    url = f"/api/v1/cases/{case['id']}/items/{case['items'][0]['id']}/photos"
    body = {"storage_key": f"{uuid.uuid4().hex}.jpg"}

    r = await client.post(url, json=body, headers=_auth(other))
    assert r.status_code == 403, r.text
    assert seen == []  # 所有者でない利用者にはファイルの有無を調べない
    r = await client.post(url, json=body, headers=_auth(owner))
    assert r.status_code == 201, r.text
    assert seen == [0]


# ──────────────── 書き忘れ・枠の漏れ・独り占め・失効（2026-12-22 レビュー指摘） ────────────────


async def test_release_dependency_discards_flushed_and_core_writes(db_session, caplog):
    """flush 済みの変更や ``execute(insert(...))`` も、commit していなければ保存しない。"""
    from sqlalchemy import func, insert, select

    from app.api.db_release import release_db_connection_before_response

    async def _flush() -> None:
        db_session.add(User(email="flushed@example.com"))
        await db_session.flush()

    async def _core() -> None:
        await db_session.execute(insert(User).values(id=uuid.uuid4(), email="core@example.com"))

    for write in (_flush, _core):
        caplog.clear()
        dependency = release_db_connection_before_response(db_session)
        await anext(dependency)
        await write()
        with pytest.raises(StopAsyncIteration):
            await anext(dependency)
        assert await db_session.scalar(select(func.count()).select_from(User)) == 0
        assert "commit されていない書き込み" in caplog.text
        await db_session.rollback()


async def _put_photo(client: AsyncClient, token: str, content: Any = _JPEG):
    return await client.put(
        f"/api/v1/upload/{uuid.uuid4().hex}.jpg", content=content, headers=_auth(token)
    )


async def _license(client: AsyncClient, token: str, body: Any):
    return await client.post(
        "/api/v1/operator/license-image",
        content=body,
        headers={**_auth(token), "Content-Type": "multipart/form-data; boundary=kdzboundary"},
    )


async def test_upload_slot_is_returned_after_failure_and_timeout(client, monkeypatch):
    """失敗（415）・受信の時間切れ（408）のあとも枠が戻り、次の人が送れる。"""
    import asyncio

    from app.api.v1.endpoints import case_photos, operator_license
    from app.services import storage, upload_slots

    async def _save(*_args: Any) -> None:
        return None

    async def _stalled() -> AsyncIterator[bytes]:
        yield b"--kdzboundary\r\n"
        await asyncio.sleep(5)

    monkeypatch.setattr(storage, "save_bytes", _save)
    monkeypatch.setattr(upload_slots, "_semaphore", asyncio.Semaphore(1))
    monkeypatch.setattr(upload_slots, "UPLOAD_SLOT_WAIT_SEC", 0.5)
    user = await _signup_user(client)
    operator, _ = await _signup_operator(client)

    assert (await _put_photo(client, user, b"not an image")).status_code == 415
    with monkeypatch.context() as short:
        short.setattr(case_photos, "UPLOAD_RECEIVE_DEADLINE_SEC", 0.05)
        short.setattr(operator_license, "UPLOAD_RECEIVE_DEADLINE_SEC", 0.05)
        assert (await _put_photo(client, user, _stalled())).status_code == 408
        assert (await _license(client, operator, _stalled())).status_code == 408
    r = await _put_photo(client, user)
    assert r.status_code == 204, r.text
    assert upload_slots._uploads_in_progress == {}


async def test_one_account_cannot_hold_all_upload_slots(client, monkeypatch):
    import asyncio

    from app.services import storage, upload_slots

    async def _save(*_args: Any) -> None:
        return None

    monkeypatch.setattr(storage, "save_bytes", _save)
    monkeypatch.setattr(upload_slots, "_semaphore", None)
    slow_user = await _signup_user(client)
    other = await _signup_user(client)
    release = asyncio.Event()
    started = 0

    async def _slow() -> AsyncIterator[bytes]:
        nonlocal started
        started += 1
        await release.wait()
        yield _JPEG

    slow = [asyncio.create_task(_put_photo(client, slow_user, _slow())) for _ in range(2)]
    while started < 2:
        await asyncio.sleep(0.01)
    assert (await _put_photo(client, slow_user)).status_code == 429
    assert (await _put_photo(client, other)).status_code == 204
    release.set()
    assert [r.status_code for r in await asyncio.gather(*slow)] == [204, 204]


@pytest.mark.parametrize(("suspended", "expected"), [(False, 401), (True, 403)])
async def test_uploads_are_refused_when_session_is_revoked_while_receiving(
    client, pool_engine, monkeypatch, suspended, expected
):
    """本文の受信中に停止された人（解除済みなら失効扱い）の写真・許可証は保存しない。"""
    from datetime import datetime, timezone

    from sqlalchemy import update

    from app.db import session as db_session_module
    from app.services import storage

    saved: list[Any] = []

    async def _save(*args: Any) -> None:
        saved.append(args)

    monkeypatch.setattr(storage, "save_bytes", _save)
    user = await _signup_user(client)
    operator, _ = await _signup_operator(client)

    def _revoking_body(model: Any, content: bytes):
        async def _body() -> AsyncIterator[bytes]:
            async with db_session_module.AsyncSessionLocal() as session:
                await session.execute(
                    update(model).values(
                        sessions_revoked_at=datetime.now(timezone.utc), is_suspended=suspended
                    )
                )
                await session.commit()
            yield content

        return _body()

    assert (await _put_photo(client, user, _revoking_body(User, _JPEG))).status_code == expected
    multipart = (
        b'--kdzboundary\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\n\r\n'
        + _JPEG
        + b"\r\n--kdzboundary--\r\n"
    )
    r = await _license(client, operator, _revoking_body(Operator, multipart))
    assert r.status_code == expected, r.text
    assert saved == []


async def test_serving_and_deleting_photo_hold_no_connection(client, pool_engine, monkeypatch):
    """業者トークン付きの配信と、写真の削除も、保存先を待つ間は接続を持たない。"""
    from app.services import storage

    seen: list[int] = []

    async def _read(_key: str) -> storage.StoredObject:
        seen.append(pool_engine.pool.checkedout())
        return storage.StoredObject(_JPEG, "image/jpeg")

    async def _delete(_key: str) -> None:
        seen.append(pool_engine.pool.checkedout())

    monkeypatch.setattr(storage, "read_bytes", _read)
    monkeypatch.setattr(storage, "delete_bytes", _delete)
    operator, _ = await _signup_operator(client)
    r = await client.get(f"/api/v1/files/{uuid.uuid4().hex}.jpg", headers=_auth(operator))
    assert r.status_code == 200, r.text
    assert seen == [0]

    owner = await _signup_user(client)
    photos = [{"storage_key": f"{uuid.uuid4().hex}.jpg"} for _ in range(2)]
    r = await client.post(
        "/api/v1/cases",
        json={**_case_payload(), "items": [{"name": "冷蔵庫", "photos": photos}]},
        headers=_auth(owner),
    )
    assert r.status_code == 201, r.text
    case = r.json()
    item = case["items"][0]
    seen.clear()  # 案件作成後の AI 解析も写真を読むため、ここから数え直す
    r = await client.delete(
        f"/api/v1/cases/{case['id']}/photos/{item['photos'][0]['id']}",
        headers=_auth(owner),
    )
    assert r.status_code in (200, 204), r.text
    assert seen == [0]

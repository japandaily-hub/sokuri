"""本文の大きさの上限（認証より前）の回帰テスト。"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import body_limit
from app.core.security import create_access_token
from app.main import create_app

_ORIGIN = "http://localhost:3000"


@pytest.fixture
async def client() -> AsyncIterator[AsyncClient]:
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as ac:
        yield ac


async def test_declared_oversize_is_refused_with_cors_headers(client):
    r = await client.post(
        "/api/v1/auth/login",
        content=b"x" * (body_limit.DEFAULT_BODY_LIMIT + 1),
        headers={"Content-Type": "application/json", "Origin": _ORIGIN},
    )
    assert r.status_code == 413
    assert r.headers["access-control-allow-origin"] == _ORIGIN


@pytest.mark.parametrize("path", ["/api/v1/auth/login", "/api/v1/analyze"])
async def test_chunked_oversize_is_cut_off_before_reading_everything(client, path):
    """長さを申告しない送信も、上限を超えた時点で読むのをやめる（未ログイン）。"""
    sent = 0

    async def _endless() -> AsyncIterator[bytes]:
        nonlocal sent
        for _ in range(100):
            sent += 1024 * 1024
            yield b" " * (1024 * 1024)

    r = await client.post(path, content=_endless(), headers={"Content-Type": "application/json"})
    assert r.status_code == 413, r.text
    assert sent <= body_limit.body_limit_for(path) + 2 * 1024 * 1024


def test_limits_leave_room_for_valid_requests():
    from app.schemas import _ANALYZE_BASE_IMAGE_MAX_CHARS
    from app.services.storage import MAX_UPLOAD_BYTES

    bearer = f"Bearer {create_access_token(uuid.uuid4(), 'user', 'user')}"
    analyze = body_limit.body_limit_for("/api/v1/analyze", bearer)
    assert analyze > _ANALYZE_BASE_IMAGE_MAX_CHARS + 1024
    for path in ("/api/v1/upload/a.jpg", "/api/v1/operator/license-image"):
        assert body_limit.body_limit_for(path) > MAX_UPLOAD_BYTES + 64 * 1024


@pytest.mark.parametrize("authorization", ["", "Bearer invalid", "Basic abc"])
def test_large_body_needs_a_valid_token_or_an_upload_route(authorization):
    for path in ("/api/v1/analyze", "/api/v1/upload/presign", "/api/v1/cases"):
        assert body_limit.body_limit_for(path, authorization) == body_limit.DEFAULT_BODY_LIMIT

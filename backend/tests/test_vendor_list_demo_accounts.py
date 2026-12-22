"""動作確認用の業者を公開の一覧に出さないことの回帰テスト。"""

from __future__ import annotations

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api.v1.endpoints.operator_profile import _UNLISTED_DEMO_OPERATOR_IDS
from app.api.v1.router import api_router
from app.db.models.operator import Operator
from app.db.session import get_session


async def test_demo_operators_are_not_listed_but_profile_remains(db_session):
    demo_id = _UNLISTED_DEMO_OPERATOR_IDS[0]
    listed = Operator(company_name="一覧に出る業者", contact_email="listed@example.com", vendor_status="active")
    demo = Operator(
        id=demo_id, company_name="動作確認用業者", contact_email="demo@example.com", vendor_status="active"
    )
    db_session.add_all([listed, demo])
    await db_session.commit()

    async def _session():
        yield db_session

    app = FastAPI()
    app.include_router(api_router, prefix="/api/v1")
    app.dependency_overrides[get_session] = _session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r = await client.get("/api/v1/vendors")
        profile = await client.get(f"/api/v1/vendors/{demo_id}")
    assert r.status_code == 200, r.text
    assert [v["company_name"] for v in r.json()] == ["一覧に出る業者"]
    # 取引中のチャット等から開くプロフィールはそのまま見られる。
    assert profile.status_code == 200

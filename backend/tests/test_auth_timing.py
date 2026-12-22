"""ログインの応答時間でアカウントの有無が分からないこと・scrypt の実行の仕方。

不在・パスワード未設定・保存形式の不正なアカウントでも、実在のアカウントと同じく scrypt を
1回実行する。実時間の比較は CI で不安定になるため、``hashlib.scrypt`` の呼び出し回数・
実行スレッド・同時実行数で検証する。
"""

from __future__ import annotations

import ast
import asyncio
import hashlib
import threading
import time
from datetime import datetime, timezone
from typing import Any, AsyncIterator

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.router import api_router
from app.core import security
from app.core.security import hash_password, hash_password_async, verify_password
from app.db.models.invite import Invite
from app.db.models.operator import Operator
from app.db.models.user import User
from app.db.session import get_session
from tests.test_rate_limit_concurrency import _calls_named, _endpoint_functions, _guard_scopes

_PASSWORD = "correct-Passw0rd"
_WRONG = "wrong-Passw0rd"
_EMAIL = "timing@example.com"
_PATHS = {"user": "/api/v1/auth/login", "operator": "/api/v1/auth/operator/login"}


@pytest.fixture
async def client(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    app = FastAPI()

    async def override_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    app.dependency_overrides[get_session] = override_session
    app.include_router(api_router, prefix="/api/v1")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


@pytest.fixture
def scrypt_threads(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """``hashlib.scrypt`` を呼んだスレッドの id を、呼び出しのたびに記録する。"""
    calls: list[int] = []
    original = hashlib.scrypt

    def recording_scrypt(*args: Any, **kwargs: Any) -> bytes:
        calls.append(threading.get_ident())
        return original(*args, **kwargs)

    monkeypatch.setattr(hashlib, "scrypt", recording_scrypt)
    return calls


async def _create_account(session: AsyncSession, kind: str, password_hash: str | None) -> None:
    if kind == "user":
        session.add(User(email=_EMAIL, password_hash=password_hash, role="user"))
    else:
        session.add(
            Operator(
                company_name="照合テスト株式会社",
                contact_email=_EMAIL,
                password_hash=password_hash,
                vendor_status="active",
            )
        )
    await session.commit()


@pytest.mark.parametrize("kind", ["user", "operator"])
@pytest.mark.parametrize(
    "account",
    [
        "missing",
        "no_password",
        "broken",
        "unknown_algorithm",
        "non_ascii_digest",
        "wrong_password",
    ],
)
async def test_every_failed_login_runs_scrypt_once_off_the_event_loop(
    client: AsyncClient,
    db_session: AsyncSession,
    scrypt_threads: list[int],
    kind: str,
    account: str,
) -> None:
    stored = {
        "no_password": None,
        "broken": "not-a-password-hash",
        "unknown_algorithm": "argon2$00$00",
        "non_ascii_digest": "scrypt$00$あ",
    }
    if account == "wrong_password":
        await _create_account(db_session, kind, hash_password(_PASSWORD))
    elif account != "missing":
        await _create_account(db_session, kind, stored[account])
    scrypt_threads.clear()

    res = await client.post(_PATHS[kind], json={"email": _EMAIL, "password": _WRONG})

    assert res.status_code == 401
    assert len(scrypt_threads) == 1
    assert scrypt_threads[0] != threading.get_ident()


@pytest.mark.parametrize("kind", ["user", "operator"])
async def test_successful_login_runs_scrypt_once(
    client: AsyncClient, db_session: AsyncSession, scrypt_threads: list[int], kind: str
) -> None:
    await _create_account(db_session, kind, hash_password(_PASSWORD))
    scrypt_threads.clear()

    res = await client.post(_PATHS[kind], json={"email": _EMAIL, "password": _PASSWORD})

    assert res.status_code == 200
    assert len(scrypt_threads) == 1


async def test_withdrawn_operator_runs_scrypt_once(
    client: AsyncClient, db_session: AsyncSession, scrypt_threads: list[int]
) -> None:
    db_session.add(
        Operator(
            company_name="退会済み株式会社",
            contact_email=_EMAIL,
            password_hash=hash_password(_PASSWORD),
            vendor_status="active",
            deleted_at=datetime.now(timezone.utc),
        )
    )
    await db_session.commit()
    scrypt_threads.clear()

    res = await client.post(_PATHS["operator"], json={"email": _EMAIL, "password": _PASSWORD})

    assert res.status_code == 401
    assert len(scrypt_threads) == 1


@pytest.mark.parametrize("exists", [True, False])
async def test_lone_surrogate_password_is_rejected_the_same_way(
    client: AsyncClient, db_session: AsyncSession, scrypt_threads: list[int], exists: bool
) -> None:
    """utf-8 にできない文字列は、不在でも実在でも照合の前に 422（片方だけ 500 にならない）。"""
    if exists:
        await _create_account(db_session, "user", hash_password(_PASSWORD))
    scrypt_threads.clear()

    res = await client.post(
        _PATHS["user"],
        content=b'{"email": "timing@example.com", "password": "\\ud800"}',
        headers={"content-type": "application/json"},
    )

    assert res.status_code == 422
    assert scrypt_threads == []


@pytest.mark.parametrize("kind", ["user", "operator"])
async def test_overlong_password_is_rejected_before_scrypt(
    client: AsyncClient, scrypt_threads: list[int], kind: str
) -> None:
    ok = await client.post(_PATHS[kind], json={"email": _EMAIL, "password": "a" * 128})
    assert ok.status_code == 401
    scrypt_threads.clear()

    res = await client.post(_PATHS[kind], json={"email": _EMAIL, "password": "a" * 129})

    assert res.status_code == 422
    assert scrypt_threads == []


def test_missing_hash_never_matches() -> None:
    assert verify_password("", None) is False
    assert verify_password(_PASSWORD, "broken") is False


async def test_only_one_scrypt_runs_at_a_time(monkeypatch: pytest.MonkeyPatch) -> None:
    lock = threading.Lock()
    running: list[int] = []
    peak: list[int] = []

    def slow_scrypt(*args: Any, **kwargs: Any) -> bytes:
        with lock:
            running.append(1)
            peak.append(len(running))
        time.sleep(0.02)  # 重なれる状況を作るだけ（時間は測らない）
        with lock:
            running.pop()
        return b"0" * 64

    monkeypatch.setattr(hashlib, "scrypt", slow_scrypt)

    await asyncio.gather(*(hash_password_async(_PASSWORD) for _ in range(4)))

    assert max(peak) == 1


async def _wait_until(condition: Any) -> None:
    for _ in range(500):
        if condition():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("条件が満たされなかった")


def _waiters() -> int:
    return security.SCRYPT_SLOT._lock.statistics().tasks_waiting


async def test_scrypt_queue_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(security, "_SCRYPT_MAX_WAITERS", 2)
    async with security.SCRYPT_SLOT:
        waiting = [asyncio.create_task(hash_password_async(_PASSWORD)) for _ in range(2)]
        await _wait_until(lambda: _waiters() == 2)
        with pytest.raises(HTTPException) as busy:
            await hash_password_async(_PASSWORD)
        assert busy.value.status_code == 503
        assert busy.value.headers == {"Retry-After": "5"}
    assert len(await asyncio.gather(*waiting)) == 2


@pytest.mark.parametrize("kind", ["user", "operator"])
@pytest.mark.parametrize("change", ["password", "withdrawn"])
async def test_change_while_waiting_for_scrypt_invalidates_the_login(
    client: AsyncClient, db_session: AsyncSession, kind: str, change: str
) -> None:
    """順番待ちの間に再設定・退会が済んだら、古いパスワードの一致でトークンを出さない。"""
    await _create_account(db_session, kind, hash_password(_PASSWORD))
    model = User if kind == "user" else Operator
    values = (
        {"password_hash": hash_password("new-Passw0rd-1")}
        if change == "password"
        else {"deleted_at": datetime.now(timezone.utc)}
    )
    async with security.SCRYPT_SLOT:
        login = asyncio.create_task(
            client.post(_PATHS[kind], json={"email": _EMAIL, "password": _PASSWORD})
        )
        await _wait_until(lambda: _waiters() == 1)
        await db_session.execute(
            update(model).values(**values).execution_options(synchronize_session=False)
        )
        await db_session.commit()

    assert (await login).status_code == 401


@pytest.mark.parametrize("path", ["/api/v1/auth/signup", "/api/v1/auth/operator/signup"])
async def test_signup_does_not_hold_a_transaction_while_waiting(
    client: AsyncClient, db_session: AsyncSession, path: str
) -> None:
    body = {
        "email": "new@example.com",
        "password": _PASSWORD,
        "name": "登録 花子",
        "agreed_terms": True,
        "company_name": "登録テスト株式会社",
        "license_number": "第123456789012号",
        "agreed": True,
    }
    async with security.SCRYPT_SLOT:
        signup = asyncio.create_task(client.post(path, json=body))
        await _wait_until(lambda: _waiters() == 1 or signup.done())
        assert not signup.done(), signup.result().text
        assert not db_session.in_transaction()
    assert (await signup).status_code == 201


async def test_invite_used_while_waiting_is_rejected(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    db_session.add(Invite(code="INVITE-WAIT-1"))
    await db_session.commit()
    async with security.SCRYPT_SLOT:
        signup = asyncio.create_task(
            client.post(
                "/api/v1/auth/operator/signup",
                json={
                    "email": "new@example.com",
                    "password": _PASSWORD,
                    "company_name": "登録テスト株式会社",
                    "license_number": "第123456789012号",
                    "invite_code": "INVITE-WAIT-1",
                    "agreed": True,
                },
            )
        )
        await _wait_until(lambda: _waiters() == 1 or signup.done())
        assert not signup.done(), signup.result().text
        await db_session.execute(
            update(Invite)
            .values(used_at=datetime.now(timezone.utc))
            .execution_options(synchronize_session=False)
        )
        await db_session.commit()

    assert (await signup).status_code == 403


def test_login_handlers_do_not_verify_on_the_event_loop() -> None:
    """未認証のログインは、同期の ``verify_password`` を直接呼ばない。"""
    handlers = [
        (filename, function)
        for filename, function in _endpoint_functions()
        if "login" in _guard_scopes(function)
    ]
    assert len(handlers) >= 2
    for filename, function in handlers:
        assert not _calls_named(function, "verify_password"), f"{filename} {function.name}"
        calls = _calls_named(function, "verify_password_async")
        assert len(calls) == 1, f"{filename} {function.name}"
        assert any(
            isinstance(node, ast.Await) and node.value is calls[0] for node in ast.walk(function)
        )


async def test_one_account_cannot_fill_the_login_queue(monkeypatch):
    """1つのアカウントの連打では行列は埋まり切らず、ほかの人の分が残る。終われば数は戻る。"""
    monkeypatch.setattr(security, "_CROWDED_WAITERS", 4)
    monkeypatch.setattr(security, "_SCRYPT_MAX_WAITERS", 8)

    async def _login(key: str) -> None:
        with security.limit_logins_in_progress(key):
            async with security.SCRYPT_SLOT:
                pass

    async with security.SCRYPT_SLOT:
        flood = [asyncio.create_task(_login("user:flood@example.com")) for _ in range(20)]
        await asyncio.sleep(0.05)
        assert security.SCRYPT_SLOT.waiting == 4
        other = asyncio.create_task(_login("user:other@example.com"))
        await asyncio.sleep(0.05)
        assert security.SCRYPT_SLOT.waiting == 5
    await other
    results = await asyncio.gather(*flood, return_exceptions=True)
    refused = [r for r in results if isinstance(r, HTTPException)]
    assert len(refused) == 16 and {r.status_code for r in refused} == {503}
    assert security._logins_in_progress == {}

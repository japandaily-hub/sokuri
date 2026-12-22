"""``POST /operator-applications`` のメール送信上限（受付確認・運営宛まとめ通知）の統合テスト。

ASGITransport + in-memory SQLite（conftest.py の ``db_session``）を使う。
conftest.py の ``RATE_LIMIT_ENABLED=false`` のまま実行する（IP軸レート制限の
緊急停止スイッチが効いている状態でも、本モジュール（メール送信の全体上限）が
独立して機能することの証明を兼ねる）。

【落】を付けたテストは、修正前（受付確認メールは「同一emailへの
直近1時間の送信」のみ DB クエリで抑制し、全体上限・宛先の正規化・運営宛の
まとめ通知が無い実装）では失敗する。
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import AsyncIterator, get_args

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import main as app_main
from app.api.v1.router import api_router
from app.config import get_settings
from app.core.crypto import decrypt_json
from app.db.base import Base
from app.db.models.operator_application import OperatorApplication
from app.db.session import get_session
from app.schemas_katadzuke import (
    _BANK_ACCOUNT_TEXT_FIELDS,
    _OPERATOR_APPLICATION_SINGLE_LINE_FIELDS,
    BankAccountIn,
    OperatorApplicationCreateRequest,
)
from app.services import alerts, notify
from app.services import operator_application_mail_limits as mail_limits
from tests.test_katadzuke_api import _application_payload
from tests.test_rate_limit import FakeClock

_PUBLIC_IP_HEADERS = {"X-Forwarded-For": "198.51.100.200"}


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


@pytest.fixture(autouse=True)
def clock() -> FakeClock:
    """内部タイマー・ゲート・スロットル・アラート状態を FakeClock で初期化する。"""
    fake_clock = FakeClock()
    mail_limits.reset_state_for_tests(clock=fake_clock)
    alerts.reset_state_for_tests()
    yield fake_clock
    mail_limits.reset_state_for_tests()
    alerts.reset_state_for_tests()


async def _post_application(client: AsyncClient, email: str, **payload_kwargs) -> object:
    return await client.post(
        "/api/v1/operator-applications",
        json=_application_payload(email=email, **payload_kwargs),
        headers=_PUBLIC_IP_HEADERS,
    )


# ──────────────────────────── 受付確認メールの全体上限 ────────────────────────────


async def test_eleven_applications_ten_receipts_and_one_alert(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """【落】11件申込むと受付確認は10通のみ、全体上限アラートが1回だけ発火し、
    11件とも保存自体は201になる（メール送信の抑制は申込の保存を拒否しない）。

    IP軸レート制限の緊急停止スイッチ（RATE_LIMIT_ENABLED=false）が効いた状態で
    実行し、メール送信の上限がスイッチと独立に効くことも確かめる。
    """
    assert get_settings().rate_limit_enabled is False  # conftest の前提（スイッチ停止中）
    spawned: list = []
    monkeypatch.setattr(mail_limits, "_spawn", spawned.append)
    receipt_calls: list[str] = []

    # 旧実装（宛先と会社名の2引数で呼ぶ）でも受けられるようにし、件数の差で落ちるようにする。
    async def _fake_send_receipt(to_email: str, *_args: object) -> bool:
        receipt_calls.append(to_email)
        return True

    monkeypatch.setattr(notify, "send_operator_application_received", _fake_send_receipt)

    for i in range(11):
        r = await _post_application(client, f"eleven-{i}@example.com")
        assert r.status_code == 201, r.text

    assert len(receipt_calls) == 10
    assert len(spawned) == 1  # 全体上限の warning アラートが1回だけ。
    alert = spawned[0]
    assert alert.cr_code.co_name == "send_alert"
    assert alert.cr_frame.f_locals["key"] == f"{mail_limits.RECEIPT_CAP_ALERT_KEY}:1"
    assert alert.cr_frame.f_locals["severity"] == "warning"
    for coro in spawned:
        coro.close()


async def test_alias_addresses_count_as_same_recipient(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """【落】+タグ・gmail のドット違いは同一宛先として数え、受付確認は1通のみ。"""
    receipt_calls: list[str] = []

    async def _fake_send_receipt(to_email: str, *_args: object) -> bool:
        receipt_calls.append(to_email)
        return True

    monkeypatch.setattr(notify, "send_operator_application_received", _fake_send_receipt)

    variants = [
        "alias.test@gmail.com",
        "aliastest@gmail.com",
        "alias.test+signup@gmail.com",
        "Alias.Test@GMAIL.com",
    ]
    for email in variants:
        r = await _post_application(client, email)
        assert r.status_code == 201, r.text

    assert len(receipt_calls) == 1


async def test_receipt_email_body_does_not_contain_company_name(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """【落】受付確認メールの件名・本文に申込者の入力（会社名・氏名・住所など）が一切入らない
    （宛先は誰でも入力できるため、第三者宛に攻撃者の文字列を届ける踏み台にしない）。"""
    sent: list[tuple[str, str, str]] = []

    async def _fake_send(to_email: str, subject: str, html: str) -> bool:
        sent.append((to_email, subject, html))
        return True

    monkeypatch.setattr(notify, "_send", _fake_send)

    secret_company = "極秘株式会社シークレット"
    payload = _application_payload(email="body-check@example.com", company=secret_company)
    r = await client.post(
        "/api/v1/operator-applications", json=payload, headers=_PUBLIC_IP_HEADERS
    )
    assert r.status_code == 201, r.text

    receipt_calls = [c for c in sent if c[0] == "body-check@example.com"]
    assert len(receipt_calls) == 1
    _to, subject, html = receipt_calls[0]
    assert subject == "【カタヅケ】業者登録のお申込みを受け付けました"
    user_inputs = [
        payload[field]
        for field in (
            "company_name",
            "representative_name",
            "registered_address",
            "contact_name",
            "phone",
            "message",
            "license_number",
        )
    ]
    for value in user_inputs:
        assert value not in subject
        assert value not in html


# ──────────────────────────── 運営宛まとめ通知 ────────────────────────────


async def test_admin_digest_immediate_then_batched_after_interval(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, clock: FakeClock
) -> None:
    """【落】ADMIN_EMAILS 2人で3件申込む: 1件目は即時（N=1）、2・3件目は3時間後に
    まとめて1回（N=2）通知される。"""
    monkeypatch.setattr(
        get_settings(), "admin_emails_raw", "admin-a@example.com,admin-b@example.com"
    )
    digest_calls: list[tuple[str, int]] = []

    async def _fake_send_digest(to_email: str, new_application_count: int) -> bool:
        digest_calls.append((to_email, new_application_count))
        return True

    monkeypatch.setattr(notify, "send_operator_application_admin_digest", _fake_send_digest)

    r = await _post_application(client, "digest-1@example.com")
    assert r.status_code == 201, r.text
    assert digest_calls == [
        ("admin-a@example.com", 1),
        ("admin-b@example.com", 1),
    ]
    digest_calls.clear()

    # 2件目・3件目は3時間以内なので保留のみ（pending_count が2件積み上がる）。
    r = await _post_application(client, "digest-2@example.com")
    assert r.status_code == 201, r.text
    assert digest_calls == []
    r = await _post_application(client, "digest-3@example.com")
    assert r.status_code == 201, r.text
    assert digest_calls == []

    # 3時間後のタイマー発火を、実時間で待たずコールバックを直接呼んで再現する。
    # _spawn を捕捉し、生成された send_admin_digest(...) コルーチンをここで await する。
    spawned: list = []
    monkeypatch.setattr(mail_limits, "_spawn", spawned.append)
    clock.advance(mail_limits.ADMIN_DIGEST_MIN_INTERVAL_SECONDS)
    mail_limits._admin_digest_throttle._on_timer_fire()
    assert len(spawned) == 1
    await spawned[0]

    assert digest_calls == [
        ("admin-a@example.com", 2),
        ("admin-b@example.com", 2),
    ]


# ──────────────────────────── 並列リクエストでの TOCTOU 耐性 ────────────────────────────


async def test_concurrent_same_recipient_five_requests_send_one_receipt(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """【落】同一宛先への5件同時申込でも、受付確認メールは1通だけ送られる。

    in-memory SQLite（単一コネクション）では真の並行性を再現できないため、
    ファイルベースの SQLite + NullPool で5つの独立したセッション（コネクション）
    を使う。5つのリクエストがそれぞれ ``session.commit()`` を呼ぶ直前で
    ``asyncio.Barrier(5)`` により足並みを揃えたうえで ``gather`` により同時に
    進めさせ、``plan_mail_after_application_saved``（同期・await 非分割）が
    本当に原子的に判定しているかを検証する。
    """
    receipt_calls: list[str] = []

    # 旧実装（宛先と会社名の2引数で呼ぶ）でも受けられるようにし、件数の差で落ちるようにする
    # （旧実装は commit 前の DB 件数照会で判定するため、5件とも「直近0件」で送っていた）。
    async def _fake_send_receipt(to_email: str, *_args: object) -> bool:
        receipt_calls.append(to_email)
        return True

    monkeypatch.setattr(notify, "send_operator_application_received", _fake_send_receipt)

    db_path = tmp_path / "concurrent_operator_applications.db"
    # 5本の接続が同時に commit するので、書き込みロックの待ち時間を既定（5秒）より長く取る。
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{db_path}", poolclass=NullPool, connect_args={"timeout": 30}
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)

    def _override_session_factory():
        async def _get() -> AsyncIterator[AsyncSession]:
            async with session_factory() as session:
                yield session

        return _get

    app = FastAPI()
    app.dependency_overrides[get_session] = _override_session_factory()
    app.include_router(api_router, prefix="/api/v1")

    barrier = asyncio.Barrier(5)
    original_commit = AsyncSession.commit

    async def _commit_after_barrier(self: AsyncSession, *args: object, **kwargs: object):
        await barrier.wait()
        return await original_commit(self, *args, **kwargs)

    monkeypatch.setattr(AsyncSession, "commit", _commit_after_barrier)

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as ac:
            payloads = [
                _application_payload(email="concurrent-dup@example.com", company=f"並列申込{i}")
                for i in range(5)
            ]
            # 5件そろわないと Barrier が永久に待つため、失敗時はハングせずタイムアウトで落とす。
            async with asyncio.timeout(30):
                responses = await asyncio.gather(
                    *[
                        ac.post(
                            "/api/v1/operator-applications",
                            json=payload,
                            headers=_PUBLIC_IP_HEADERS,
                        )
                        for payload in payloads
                    ]
                )
    finally:
        await engine.dispose()

    for r in responses:
        assert r.status_code == 201, r.text
    assert len(receipt_calls) == 1


# ──────────────────────────── 500 を起こさせない（5xx 急増アラート経由の送信枠の消費） ────────────────────────────

# 制御文字はソースに直接書かず chr() で組み立てる（不可視文字がファイルに混入する事故の防止）。
_NUL = chr(0x00)
_BEL = chr(0x07)
_NEWLINE = chr(0x0A)
_TAB = chr(0x09)
_CR = chr(0x0D)
_RLO = chr(0x202E)  # 双方向制御（右から左の上書き）
_LINE_SEPARATOR = chr(0x2028)
_PRIVATE_USE = chr(0xE000)
# 貼り付けで紛れ込みやすく、拒否せずに取り除く無害な不可視文字。
_ZERO_WIDTH_SPACE = chr(0x200B)
_WORD_JOINER = chr(0x2060)
_BOM = chr(0xFEFF)
_SOFT_HYPHEN = chr(0x00AD)


async def _count_applications(session: AsyncSession, email: str) -> int:
    return await session.scalar(
        select(func.count())
        .select_from(OperatorApplication)
        .where(OperatorApplication.contact_email == email)
    )


@pytest.mark.parametrize(
    ("path", "value"),
    [
        # NUL は本番の PostgreSQL の text 列に保存できず commit が 500 になっていた（H-1）。
        (("company_name",), "申込テスト" + _NUL),
        (("company_name",), "申込テスト" + _BEL),
        (("representative_name",), "代表" + _RLO + "太郎"),
        (("registered_address",), "東京都" + _NEWLINE + "千代田区"),  # 1行の欄の改行
        (("contact_name",), "担当" + _LINE_SEPARATOR + "花子"),  # 1行の欄の行区切り
        (("license_number",), "第12345" + _PRIVATE_USE + "6789号"),
        # 無害な不可視文字は取り除くが、取り除いて空になる必須の欄は min_length で 422。
        (("company_name",), _ZERO_WIDTH_SPACE + _BOM),
        (("message",), "よろしく" + _NUL + "お願いします。"),  # 複数行の欄でも NUL は不可
        (("message",), "よろしく" + _RLO + "お願いします。"),
        (("bank_account", "account_holder"), "カブシキ" + _NUL),
        (("bank_account", "branch_name"), "東京" + _RLO + "営業部"),
    ],
)
async def test_control_characters_are_rejected_422_and_not_saved(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    path: tuple[str, ...],
    value: str,
) -> None:
    """【落】制御文字を含む申込は 422 で拒否し、保存もメール送信もしない。

    修正前は検証が無く、NUL を1文字入れるだけで本番（PostgreSQL）の commit が失敗して
    500 になった。無認証で確実に 500 を起こせると、5xx の急増検知が運営アラートを繰り返し
    送り（アラートのメールも同じ Brevo の送信枠を使う）、メール送信の上限を迂回できた。
    テストの SQLite は NUL を保存できるため、500 ではなく「422 で弾かれる」ことで確かめる。
    """
    receipt_calls: list[str] = []

    async def _fake_send_receipt(to_email: str, *_args: object) -> bool:
        receipt_calls.append(to_email)
        return True

    monkeypatch.setattr(notify, "send_operator_application_received", _fake_send_receipt)

    email = f"control-{'-'.join(path)}@example.com"
    payload = _application_payload(email=email)
    target = payload
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value

    r = await client.post(
        "/api/v1/operator-applications", json=payload, headers=_PUBLIC_IP_HEADERS
    )
    assert r.status_code == 422, r.text
    assert await _count_applications(db_session, email) == 0
    assert receipt_calls == []


async def test_message_allows_newlines(client: AsyncClient, db_session: AsyncSession) -> None:
    """複数行の「ご質問・備考」だけは改行を許す（textarea の通常の入力を拒否しない）。"""
    email = "message-newline@example.com"
    payload = _application_payload(email=email)
    payload["message"] = "1行目" + _NEWLINE + "2行目"
    r = await client.post(
        "/api/v1/operator-applications", json=payload, headers=_PUBLIC_IP_HEADERS
    )
    assert r.status_code == 201, r.text
    assert await _count_applications(db_session, email) == 1


async def test_pasted_invisible_characters_are_removed_before_saving(
    client: AsyncClient, db_session: AsyncSession
) -> None:
    """Web ページ・PDF・表計算からの貼り付けで紛れ込む無害な不可視文字（ゼロ幅スペース・
    単語結合子・BOM・ソフトハイフン）は拒否せずに取り除き、タブは空白にして保存する。
    「ご質問・備考」の CR LF は LF にそろえる（正規の申込者を理由の分からない 422 で止めない）。"""
    email = "pasted-invisible@example.com"
    payload = _application_payload(email=email)
    payload["company_name"] = (
        _BOM + "申込" + _ZERO_WIDTH_SPACE + "テスト" + _SOFT_HYPHEN + "株式" + _WORD_JOINER + "会社"
    )
    payload["contact_name"] = "担当" + _TAB + "花子"
    payload["message"] = "1行目" + _CR + _NEWLINE + "2行目" + _CR + "3行目"
    payload["bank_account"]["bank_name"] = "みずほ" + _ZERO_WIDTH_SPACE + "銀行"

    r = await client.post(
        "/api/v1/operator-applications", json=payload, headers=_PUBLIC_IP_HEADERS
    )
    assert r.status_code == 201, r.text

    application = await db_session.get(
        OperatorApplication, uuid.UUID(r.json()["application_id"])
    )
    assert application is not None
    assert application.company_name == "申込テスト株式会社"
    assert application.contact_name == "担当 花子"
    assert application.message == "1行目" + _NEWLINE + "2行目" + _NEWLINE + "3行目"
    assert decrypt_json(application.bank_account_enc)["bank_name"] == "みずほ銀行"


def _schema_payload_with(path: tuple[str, ...], value: str) -> dict:
    payload = _application_payload(email="schema-check@example.com")
    target = payload
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    return payload


_ALL_TEXT_FIELD_PATHS: list[tuple[str, ...]] = [
    *[(name,) for name, _label in _OPERATOR_APPLICATION_SINGLE_LINE_FIELDS],
    ("message",),
    *[("bank_account", name) for name, _label in _BANK_ACCOUNT_TEXT_FIELDS],
]


@pytest.mark.parametrize("path", _ALL_TEXT_FIELD_PATHS, ids=lambda p: ".".join(p))
@pytest.mark.parametrize(
    "bad", [_NUL, _BEL, _RLO, _PRIVATE_USE], ids=["nul", "bel", "rlo", "private-use"]
)
def test_every_text_field_rejects_control_characters(path: tuple[str, ...], bad: str) -> None:
    """業者事前申込の文字列の欄すべてが制御文字を拒否する（検証の対象から漏れた欄を作らない）。"""
    with pytest.raises(ValidationError):
        OperatorApplicationCreateRequest.model_validate(_schema_payload_with(path, "12345" + bad))


def _str_field_names(model: type) -> set[str]:
    """モデルの欄のうち、型が str（または str | None）のものの名前（EmailStr・Literal は含まない）。"""
    names: set[str] = set()
    for name, field in model.model_fields.items():
        annotation = field.annotation
        args = set(get_args(annotation)) or {annotation}
        if str in args and args <= {str, type(None)}:
            names.add(name)
    return names


def test_control_character_checks_cover_every_str_field() -> None:
    """制御文字の検証の対象一覧が、モデルの str の欄と過不足なく一致する。

    欄を足して一覧（_OPERATOR_APPLICATION_SINGLE_LINE_FIELDS・_BANK_ACCOUNT_TEXT_FIELDS）へ
    書き忘れると、実装とそれを使う網羅テストが同時に漏れるため、モデルの定義と突き合わせる。
    """
    single_line = {name for name, _label in _OPERATOR_APPLICATION_SINGLE_LINE_FIELDS}
    assert _str_field_names(OperatorApplicationCreateRequest) == single_line | {"message"}
    assert _str_field_names(BankAccountIn) == {name for name, _label in _BANK_ACCOUNT_TEXT_FIELDS}


def test_overlong_values_are_rejected_by_max_length_without_cleaning() -> None:
    """整形の上限を超える長さの値は整形せずに max_length の検証で弾く（除去すれば上限内に
    収まる値でも、長大な入力は受け付けない）。"""
    payload = _application_payload(email="overlong@example.com")
    payload["company_name"] = "株" + _ZERO_WIDTH_SPACE * 5000
    with pytest.raises(ValidationError):
        OperatorApplicationCreateRequest.model_validate(payload)


@pytest.mark.parametrize(
    "path",
    [p for p in _ALL_TEXT_FIELD_PATHS if p != ("message",)],
    ids=lambda p: ".".join(p),
)
def test_every_single_line_field_rejects_line_breaks(path: tuple[str, ...]) -> None:
    """1行の欄はすべて改行・行区切りを拒否する（改行を許すのは「ご質問・備考」だけ）。"""
    for bad in (_NEWLINE, _CR, _LINE_SEPARATOR):
        with pytest.raises(ValidationError):
            OperatorApplicationCreateRequest.model_validate(
                _schema_payload_with(path, "12345" + bad + "6")
            )


async def test_commit_failure_returns_500_without_mail_or_pii_in_logs(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """保存（commit）に失敗したら 500 を返し、メールの送信判定もしない。ログには例外の型と
    SQLSTATE だけを出し、SQLAlchemy の例外が抱える INSERT の引数（メールアドレス・電話番号・
    会社名など）とトレースバックは出さない。"""
    plan_calls: list[object] = []
    monkeypatch.setattr(
        mail_limits,
        "plan_mail_after_application_saved",
        lambda **kwargs: plan_calls.append(kwargs),
    )
    email = "commit-failure@example.com"
    payload = _application_payload(email=email)

    async def _failing_commit(self: AsyncSession) -> None:
        raise IntegrityError(
            "INSERT INTO operator_applications ...",
            {
                "contact_email": email,
                "contact_phone": payload["phone"],
                "company_name": payload["company_name"],
            },
            Exception("boom"),
        )

    monkeypatch.setattr(AsyncSession, "commit", _failing_commit)

    with caplog.at_level(logging.ERROR, logger="app.api.v1.endpoints.operator_applications"):
        r = await client.post(
            "/api/v1/operator-applications", json=payload, headers=_PUBLIC_IP_HEADERS
        )

    assert r.status_code == 500, r.text
    assert plan_calls == []
    records = [
        record
        for record in caplog.records
        if record.name == "app.api.v1.endpoints.operator_applications"
    ]
    assert len(records) == 1
    message = records[0].getMessage()
    assert "IntegrityError" in message
    for secret in (email, payload["phone"], payload["company_name"]):
        assert secret not in message
    assert records[0].exc_info is None


async def test_mail_plan_failure_still_returns_201_and_sends_no_mail(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """申込は commit 済みなので、メールの送信判定が想定外の例外で失敗しても 500 にせず
    201 を返す（500 を見た申込者の再送で重複保存させない）。メールは送らず ERROR を残す。"""
    receipt_calls: list[str] = []

    async def _fake_send_receipt(to_email: str, *_args: object) -> bool:
        receipt_calls.append(to_email)
        return True

    def _broken_plan(**_kwargs: object) -> object:
        raise RuntimeError("plan broke")

    monkeypatch.setattr(notify, "send_operator_application_received", _fake_send_receipt)
    monkeypatch.setattr(mail_limits, "plan_mail_after_application_saved", _broken_plan)
    email = "plan-failure@example.com"

    with caplog.at_level(logging.ERROR, logger="app.api.v1.endpoints.operator_applications"):
        r = await _post_application(client, email)

    assert r.status_code == 201, r.text
    assert await _count_applications(db_session, email) == 1
    assert receipt_calls == []
    application_id = r.json()["application_id"]
    assert any(
        record.levelno == logging.ERROR and application_id in record.getMessage()
        for record in caplog.records
    )


# ──────────────────────────── 再起動後の復元 ────────────────────────────


def _restart(clock: FakeClock) -> None:
    """プロセスの再起動を再現する（メモリの状態だけが消え、DB の申込は残る）。"""
    mail_limits.reset_state_for_tests(clock=clock)
    alerts.reset_state_for_tests()


async def _add_application(session: AsyncSession, email: str, *, age: timedelta) -> None:
    session.add(
        OperatorApplication(
            company_name="復元テスト",
            representative_name="代表",
            registered_address="東京都",
            contact_name="担当",
            contact_email=email,
            contact_phone="0300000000",
            license_number="第000000000000号",
            created_at=datetime.now(timezone.utc) - age,
        )
    )
    await session.commit()


async def test_restart_does_not_give_back_the_receipt_quota(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    clock: FakeClock,
) -> None:
    """再起動をまたいでも全体上限と宛先の重複が保たれ、上限の知らせを出し直す
    （復旧の知らせと対にするため）。"""
    spawned: list = []
    monkeypatch.setattr(mail_limits, "_spawn", spawned.append)
    receipt_calls: list[str] = []

    async def _fake_send_receipt(to_email: str) -> bool:
        receipt_calls.append(to_email)
        return True

    monkeypatch.setattr(notify, "send_operator_application_received", _fake_send_receipt)
    for i in range(11):
        assert (await _post_application(client, f"restore-{i}@example.com")).status_code == 201
    assert len(receipt_calls) == 10
    for coro in spawned:
        coro.close()
    spawned.clear()
    receipt_calls.clear()

    _restart(clock)
    assert await mail_limits.restore_from_db(db_session) == 11
    assert [c.cr_code.co_name for c in spawned] == ["send_alert"]
    spawned.pop().close()

    assert (await _post_application(client, "restore-new@example.com")).status_code == 201
    assert receipt_calls == []

    # 枠が戻ったら復旧を知らせる。
    clock.advance(mail_limits.RECEIPT_WINDOW_SECONDS + 1)
    mail_limits._receipt_gate._on_recovery_timer_fire()
    assert [c.cr_code.co_name for c in spawned] == ["resolve_alert"]
    spawned.pop().close()


async def test_restore_reads_recent_rows_only(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """窓より前の申込は枠を消費しない。直近の宛先は重複として数え、退会で宛先が消えた行は
    全体の件数にだけ効く。"""
    monkeypatch.setattr(mail_limits, "_spawn", lambda coro: coro.close())
    await _add_application(db_session, "old@example.com", age=timedelta(hours=30))
    await _add_application(db_session, "recent@example.com", age=timedelta(hours=1))
    for _ in range(9):
        await _add_application(db_session, "", age=timedelta(hours=1))

    await mail_limits.restore_from_db(db_session)

    gate = mail_limits._receipt_gate
    assert gate._try_consume("recent@example.com")[0] == "recipient"
    assert gate._try_consume("old@example.com")[0] == "global"  # 直近10件で全体が満杯


async def test_restore_keeps_admin_digest_interval(
    db_session: AsyncSession, clock: FakeClock
) -> None:
    """再起動の直後の申込で運営宛を即時に送り直さず、保留分はまとめて数える。"""
    await _add_application(db_session, "d1@example.com", age=timedelta(hours=2))
    await _add_application(db_session, "d2@example.com", age=timedelta(hours=1))

    await mail_limits.restore_from_db(db_session)
    throttle = mail_limits._admin_digest_throttle

    assert throttle.record_new_application() == 0
    clock.advance(3600 + 60)  # 前回の送信（2時間前）から3時間を超える
    assert throttle.record_new_application() == 3  # d2・上の1件・この1件


async def test_lifespan_restore_failure_does_not_stop_startup(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """復元に失敗しても例外を外へ出さず、WARNING を残して空の状態で動く。"""

    async def _broken(_session: object) -> int:
        raise RuntimeError("db down")

    monkeypatch.setattr(mail_limits, "restore_from_db", _broken)
    with caplog.at_level(logging.WARNING, logger="app.main"):
        await app_main._restore_operator_application_mail_limits()

    assert any("復元できませんでした" in r.getMessage() for r in caplog.records)

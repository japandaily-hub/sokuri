"""品物の名前づけ（services/item_naming.py）と Gemini 呼び出し（vision.name_items）の単体テスト。"""

from __future__ import annotations

import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core.limits import MAX_ITEMS_PER_CASE
from app.services import item_naming as naming
from app.services import vision

# 構造として正しい最小の JPEG（送る前のメタデータ除去を通すため）。
_JPEG_DATA_URL = "data:image/jpeg;base64,/9j/wAALCAABAAEBAREA/9oACAEBAAA/AAD/2Q=="


def _item(key: str, name: str | None = None) -> naming.ItemNamingInput:
    return naming.ItemNamingInput(name=name, photo_refs=[(key, None)])


@pytest.fixture
def photos(monkeypatch: pytest.MonkeyPatch) -> None:
    """storage を読まず、storage_key をそのまま画像参照として返す。"""

    async def fake_url(storage_key: str, url: str | None) -> str | None:
        return None if storage_key.startswith("broken") else storage_key

    monkeypatch.setattr(naming, "photo_url_for_ai", fake_url)
    # Semaphore は最初に待ちが出たイベントループに結び付くため、テストごとに作り直す。
    monkeypatch.setattr(naming, "_naming_semaphore", None)


# ──────────────────────────── suggest_item_names ────────────────────────────


async def test_all_items_of_a_full_case_are_named_within_call_budget(photos, monkeypatch):
    """上限いっぱいの 1 案件でも、決めた回数の中で全品物に正しい名前が付く。"""
    calls: list[list[str]] = []

    async def fake(refs: list[str]) -> list[str | None]:
        calls.append(refs)
        return [f"名前{ref}" for ref in refs]

    monkeypatch.setattr(naming, "name_items", fake)
    names = await naming.suggest_item_names([_item(f"k{i}") for i in range(MAX_ITEMS_PER_CASE)])
    assert names == [f"名前k{i}" for i in range(MAX_ITEMS_PER_CASE)]
    assert len(calls) <= naming._MAX_GEMINI_CALLS_PER_CASE == 8


async def test_items_named_by_seller_are_not_sent(photos, monkeypatch):
    mock = AsyncMock(return_value=["ソファ", "机"])
    monkeypatch.setattr(naming, "name_items", mock)
    names = await naming.suggest_item_names([_item("a", "母のたんす"), _item("b"), _item("c", "  ")])
    assert names == [None, "ソファ", "机"]
    mock.assert_awaited_once_with(["b", "c"])


async def test_no_call_when_every_item_has_a_name(photos, monkeypatch):
    mock = AsyncMock()
    monkeypatch.setattr(naming, "name_items", mock)
    assert await naming.suggest_item_names([_item("a", "机")]) == [None]
    assert await naming.suggest_item_names([]) == []
    mock.assert_not_awaited()


async def test_broken_photo_falls_back_to_second_and_keeps_order(photos, monkeypatch):
    """写真が使えない品物を飛ばしても、ほかの品物の名前がずれない。"""

    async def fake(refs: list[str]) -> list[str | None]:
        return [f"名前{ref}" for ref in refs]

    monkeypatch.setattr(naming, "name_items", fake)
    names = await naming.suggest_item_names(
        [
            _item("broken1"),
            naming.ItemNamingInput(name=None, photo_refs=[("broken2", None), ("second", None)]),
            _item("ok"),
        ]
    )
    assert names == [None, "名前second", "名前ok"]


async def test_one_failed_call_does_not_lose_other_names(photos, monkeypatch):
    async def fake(refs: list[str]) -> list[str | None]:
        if "k0" in refs:
            raise RuntimeError("boom")
        return [f"名前{ref}" for ref in refs]

    monkeypatch.setattr(naming, "name_items", fake)
    names = await naming.suggest_item_names([_item(f"k{i}") for i in range(10)])
    assert names == [None] * 8 + ["名前k8", "名前k9"]


async def test_unexpected_photo_error_does_not_lose_other_names(monkeypatch):
    async def fake_url(storage_key: str, url: str | None) -> str | None:
        if storage_key == "k9":
            raise OSError("boom")
        return storage_key

    async def fake(refs: list[str]) -> list[str | None]:
        return [f"名前{ref}" for ref in refs]

    monkeypatch.setattr(naming, "photo_url_for_ai", fake_url)
    monkeypatch.setattr(naming, "_naming_semaphore", None)
    monkeypatch.setattr(naming, "name_items", fake)
    names = await naming.suggest_item_names([_item(f"k{i}") for i in range(10)])
    assert names == [f"名前k{i}" for i in range(8)] + [None, None]


async def test_all_calls_failed_raises(photos, monkeypatch):
    """全滅を成功として記録しない（モデル廃止などに気づけるようにする）。"""
    monkeypatch.setattr(naming, "name_items", AsyncMock(side_effect=RuntimeError("boom")))
    with pytest.raises(RuntimeError, match="boom"):
        await naming.suggest_item_names([_item("a")])


async def test_total_timeout_keeps_names_already_found(photos, monkeypatch):
    async def fake(refs: list[str]) -> list[str | None]:
        if "k0" in refs:
            await asyncio.sleep(30)
        return ["椅子" for _ in refs]

    monkeypatch.setattr(naming, "name_items", fake)
    monkeypatch.setattr(naming, "_TOTAL_TIMEOUT_SEC", 0.1)
    names = await naming.suggest_item_names([_item(f"k{i}") for i in range(9)])
    assert names == [None] * 8 + ["椅子"]


async def test_oversized_batch_is_trimmed(photos, monkeypatch):
    sent: list[list[str]] = []

    async def fake(refs: list[str]) -> list[str | None]:
        sent.append(refs)
        return ["箱" for _ in refs]

    monkeypatch.setattr(naming, "name_items", fake)
    monkeypatch.setattr(naming, "_MAX_BATCH_CHARS", 10)
    names = await naming.suggest_item_names([_item("a" * 8), _item("b" * 8), _item("c")])
    assert sent == [["a" * 8]]
    assert names == ["箱", None, None]


async def test_no_usable_photo_is_recorded_as_failure(photos, monkeypatch):
    """保存先の障害などで 1 枚も読めないとき、名前 0 件を成功にしない。"""
    mock = AsyncMock()
    monkeypatch.setattr(naming, "name_items", mock)
    with pytest.raises(ValueError, match="使える写真がありません"):
        await naming.suggest_item_names([_item("broken1"), _item("broken2")])
    mock.assert_not_awaited()


async def test_concurrent_cases_share_one_limit(photos, monkeypatch):
    """複数の出品が重なっても、写真を抱える組の数はプロセス全体で上限まで。"""
    active = peak = 0

    async def fake(refs: list[str]) -> list[str | None]:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        active -= 1
        return ["箱" for _ in refs]

    monkeypatch.setattr(naming, "name_items", fake)
    results = await asyncio.gather(
        *(naming.suggest_item_names([_item(f"c{c}-{i}") for i in range(16)]) for c in range(4))
    )
    assert all(names == ["箱"] * 16 for names in results)
    assert peak == naming._MAX_CONCURRENT_CALLS == 2


async def test_suspicious_name_is_dropped(photos, monkeypatch):
    monkeypatch.setattr(naming, "name_items", AsyncMock(return_value=["https://evil.example/phish"]))
    assert await naming.suggest_item_names([_item("a")]) == [None]


# ──────────────────────────── vision.name_items ────────────────────────────


async def _name_items(monkeypatch: pytest.MonkeyPatch, answers: list[dict[str, Any]], count: int):
    generate = AsyncMock(return_value=MagicMock(text=json.dumps({"items": answers})))
    client = MagicMock()
    client.aio.models.generate_content = generate
    monkeypatch.setattr(vision, "_gemini_semaphore", None)
    monkeypatch.setattr(vision.genai, "Client", MagicMock(return_value=client))
    return await vision.name_items([_JPEG_DATA_URL] * count), generate


async def test_name_items_matches_by_number(monkeypatch):
    """答えの順番が入れ替わっても番号で合わせ、抜け・重複は使わない。"""
    names, generate = await _name_items(
        monkeypatch,
        [
            {"number": 3, "name": "椅子"},
            {"number": 1, "name": "机"},
            {"number": 4, "name": "棚"},
            {"number": 4, "name": "時計"},
        ],
        4,
    )
    assert names == ["机", None, "椅子", None]
    contents = generate.await_args.kwargs["contents"]
    assert [c for c in contents if isinstance(c, str)] == ["番号 1", "番号 2", "番号 3", "番号 4"]


@pytest.mark.parametrize("first", [0, 2])
async def test_name_items_rejects_shifted_answers(monkeypatch, first):
    """数え方がずれた答えは、隣の品物の名前になるため使わない。"""
    with pytest.raises(ValueError, match="番号"):
        await _name_items(
            monkeypatch,
            [{"number": first, "name": "机"}, {"number": first + 1, "name": "椅子"}],
            2,
        )


async def test_name_items_error_does_not_carry_the_answer(monkeypatch):
    """壊れた答えの例外文に、写真から読み取った文字を含めない（ログと DB に残るため）。"""
    with pytest.raises(ValueError) as excinfo:
        await _name_items(monkeypatch, [{"number": "山田太郎", "name": "表札"}], 1)
    assert "山田太郎" not in str(excinfo.value)


def test_naming_asks_only_for_names():
    """状態・値段を答えさせる項目を足さない（2026-12-23 運営決定）。"""
    assert set(vision._ItemName.model_fields) == {"number", "name"}


class TestSafeAttr:
    @pytest.mark.parametrize(
        "text",
        [
            "090-1234-5678",
            "電話09012345678",
            "東京都千代田区",
            "神田1丁目の箱",
            "1-2-3",
            "山田太郎様",
            "カタヅケ御中",
            "LINE ID taro123",
            "LINE abc123",
            "横浜市青葉区美しが丘12-5",
            "1ー2ー3",
            "150-0001",
            "山田太郎様へ",
            "山田様方",
        ],
    )
    def test_personal_info_is_rejected(self, text):
        assert naming._safe_attr(text) is None

    @pytest.mark.parametrize(
        "text",
        ["2人掛けソファ", "縦型洗濯機", "木製の食器棚", "Panasonic NR-F506XPV", "都市型自転車", "府中家具のたんす", "ライン入りの皿", "町村家具の棚", "ロレックス 16-4の箱"],
    )
    def test_ordinary_names_are_kept(self, text):
        assert naming._safe_attr(text) == text

    """_safe_attr: 画像内の偽装テキストをai_summaryへ混入させないためのサニタイザ。"""

    def test_plain_brand_name_passes(self):
        assert naming._safe_attr("Apple") == "Apple"

    def test_japanese_brand_name_passes(self):
        assert naming._safe_attr("ソニー") == "ソニー"

    def test_none_returns_none(self):
        assert naming._safe_attr(None) is None

    def test_empty_string_returns_none(self):
        assert naming._safe_attr("") is None

    def test_url_is_rejected(self):
        assert naming._safe_attr("https://evil.example/phish") is None

    def test_www_domain_is_rejected(self):
        assert naming._safe_attr("www.evil-example.com") is None

    def test_email_like_string_is_rejected(self):
        assert naming._safe_attr("contact@evil.example") is None

    def test_overlong_value_is_rejected(self):
        assert naming._safe_attr("A" * 200) is None

    def test_control_characters_are_stripped_then_validated(self):
        # 制御文字除去後に許容パターンへ一致すれば通過する。
        assert naming._safe_attr("Apple\x00\x01") == "Apple"


async def test_photo_url_for_ai_skips_https_raw_url_without_calling_vision(
    monkeypatch, caplog
):
    """R3再レビュー Medium対応: ローカル保存ファイルが解決できず raw_url が
    https:// の場合、vision.name_items は N-7対応で https を全面拒否する
    設計になっているため、そのまま渡さず None を返して AI 解析をスキップする
    （案件作成自体は失敗させない）。
    """
    import logging

    monkeypatch.setattr(
        naming.storage, "read_bytes", AsyncMock(return_value=None)
    )

    with caplog.at_level(logging.WARNING):
        ref = await naming.photo_url_for_ai(
            "some-storage-key", "https://example.com/photo.jpg"
        )
    assert ref is None
    assert any(
        "photo_url_for_ai" in rec.message and "https" in rec.message
        for rec in caplog.records
    )


async def test_photo_url_for_ai_returns_none_when_no_local_file_and_no_raw_url(
    monkeypatch,
):
    """raw_url も無い（None）場合も同様に None を返す（従来通りの挙動を維持）。"""
    monkeypatch.setattr(
        naming.storage, "read_bytes", AsyncMock(return_value=None)
    )
    ref = await naming.photo_url_for_ai("some-storage-key", None)
    assert ref is None


async def test_photo_url_for_ai_encodes_stored_object_as_data_url(monkeypatch):
    """保存済みオブジェクトが取得できた場合、bytes を base64 データURL化して返す。"""
    stored = naming.storage.StoredObject(
        # 構造として正しい最小の JPEG（Gemini へ送る前にメタデータ除去を通すため）。
        data=bytes.fromhex("ffd8ffc0000b080010001001011100ffda0008010100003f0000ffd9"),
        content_type="image/jpeg",
    )
    monkeypatch.setattr(
        naming.storage, "read_bytes", AsyncMock(return_value=stored)
    )
    ref = await naming.photo_url_for_ai("some-storage-key", None)
    assert ref is not None
    assert ref.startswith("data:image/jpeg;base64,")


async def test_photo_url_for_ai_skips_photo_on_storage_unavailable(monkeypatch, caplog):
    """ストレージ側の一時障害時は当該写真をスキップする（案件作成自体は失敗させない）。"""
    import logging

    monkeypatch.setattr(
        naming.storage,
        "read_bytes",
        AsyncMock(side_effect=naming.StorageUnavailableError("boom")),
    )
    with caplog.at_level(logging.WARNING):
        ref = await naming.photo_url_for_ai("some-storage-key", None)
    assert ref is None
    assert any("photo_url_for_ai" in rec.message for rec in caplog.records)

"""品物の名前づけ — 出品者が名前を入れていない品物に、写真から短い名前を付ける。

AI（Gemini）に任せるのは名前だけにする（2026-12-23 運営決定）。状態の判定・説明文・値段の推定は
しない。誤った「傷なし」や値段の目安は、引き取り時の減額やもめごとの元になり、業者は写真と現物で
判断できるため。

1 回の呼び出しに複数の品物の写真をまとめて渡し、1 案件の全品物（``MAX_ITEMS_PER_CASE``）を
``_MAX_GEMINI_CALLS_PER_CASE`` 回以内で名づける。
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass

from app.services import storage
from app.services.image_metadata import (
    IMAGE_MIME_TYPES,
    ImageMetadataError,
    strip_image_metadata,
)
from app.services.message_guard import contains_contact_info
from app.services.storage import StorageUnavailableError
from app.services.text_sanitize import normalize_and_strip_control_chars
from app.services.vision import name_items

logger = logging.getLogger(__name__)

# 名前は全業者に見えるため、長さに上限を設ける（画像内に長文を印字した写真への対策）。
_MAX_ATTR_LEN = 40

# 1 回の呼び出しで名づける品物の数。
_ITEMS_PER_CALL = 8
# 1 案件あたりの Gemini 呼び出しの上限（費用の上限）。
_MAX_GEMINI_CALLS_PER_CASE = 8
# プロセス全体で同時に名づける組の数。写真を読み込む前に枠を取り、順番待ちの組は写真を抱えない
# （大きい写真の出品が重なってもメモリが尽きないようにする）。
_MAX_CONCURRENT_CALLS = 2
# 1 回の呼び出しに載せる写真の合計（base64 の文字数）。Gemini のリクエストは 20MB までのため余裕を持たせる。
# web は長辺 2000px に縮めて送るので通常は届かない。
_MAX_BATCH_CHARS = 14_000_000
# 1 回の呼び出し（再試行を含む）の上限（秒）。
_CALL_TIMEOUT_SEC = 45
# 全体の上限（秒）。超えたら、そこまでに付いた名前だけを使う（cases.py の全体デッドラインより短くする）。
_TOTAL_TIMEOUT_SEC = 100
# 名づけに使う写真の候補（1 枚目が壊れていれば 2 枚目を使う）。
_MAX_PHOTO_CANDIDATES = 2


# 属性値として許容する文字種（日本語・英数字・空白・一般的な記号のみ）。
_ATTR_ALLOWED_RE = re.compile(r"^[\w\s぀-ヿ一-鿿\-.()/]{1,%d}$" % _MAX_ATTR_LEN)
# URL・連絡先・命令文らしき文字列を弾くための簡易シグナル。
_ATTR_SUSPICIOUS_RE = re.compile(r"https?://|www\.|@|\.(com|net|jp|org|io)\b", re.IGNORECASE)
# 宛名ラベル・表札・メモの写り込みから、住所・宛名・連絡先が名前として業者に見えるのを防ぐ。
# 誤って弾いても「品物 N」と表示されるだけなので、広めに弾く（氏名だけの文字列は判別できない）。
_ATTR_PERSONAL_RE = re.compile(
    r"[都道府県].+[市区町村]|[市区町村].*\d-\d|丁目|番地|号室|\d+-\d+-\d+"
    r"|(?<!\d)\d{3}-\d{4}(?!\d)"
    r"|(様|殿)(方|へ|宛|\s|$)|御中"
    r"|(line|ライン)\s*(id|アイディー)|^line\s+[a-z0-9._-]{4,}$",
    re.IGNORECASE,
)
# 番地の区切りに使われる長音符・全角のハイフン類（NFKC では半角ハイフンにならない）。
_DIGIT_SEPARATOR_RE = re.compile(r"(?<=\d)[ー‐‑–—−](?=\d)")

_naming_semaphore: asyncio.Semaphore | None = None


def _get_naming_semaphore() -> asyncio.Semaphore:
    global _naming_semaphore
    if _naming_semaphore is None:
        _naming_semaphore = asyncio.Semaphore(_MAX_CONCURRENT_CALLS)
    return _naming_semaphore


def _safe_attr(value: object) -> str | None:
    """Gemini由来の名前を業者表示用に無害化する。

    画像内に印字された任意の文字列（偽装ブランドラベル等）がGeminiの構造化
    出力を経由してそのまま全業者に配信されるのを防ぐ
    （security review Medium-1対応: 間接プロンプトインジェクション/なりすまし
    コンテンツ注入の緩和）。プロンプト側の指示（vision.pyのルール5・6）だけに
    依存せず、ここでも機械的に検証する多層防御とする。
    """
    if not value:
        return None
    # NFKC正規化 + 制御文字・Unicode双方向制御文字の除去(表示崩れ・なりすまし対策)。
    text = normalize_and_strip_control_chars(str(value))
    if not text:
        return None
    if not _ATTR_ALLOWED_RE.match(text):
        return None
    if _ATTR_SUSPICIOUS_RE.search(text):
        return None
    if _ATTR_PERSONAL_RE.search(_DIGIT_SEPARATOR_RE.sub("-", text)):
        return None
    if contains_contact_info(text):
        return None
    return text


def _encode_data_url(data: bytes, content_type: str) -> str:
    """bytes を base64 データ URL 文字列へ組み立てる（同期・CPUバウンド）。

    ``_sanitized_data_url``（``photo_url_for_ai`` から ``asyncio.to_thread`` 経由）
    からのみ呼び出すこと（イベントループを塞がないため）。
    """
    import base64

    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{content_type};base64,{encoded}"


def _sanitized_data_url(data: bytes, content_type: str) -> str:
    """位置情報等のメタデータを除いた画像を base64 データ URL にする（同期・CPUバウンド）。

    受信時の除去（case_photos.upload）より前に保存された写真は Exif の GPS 等を
    含みうるため、Gemini（外部の AI サービス）へ送る直前にも配信時
    （case_photos.serve_file）と同じ除去を通す。形式は storage_key の拡張子や
    content_type ではなく実バイトのシグネチャで決める（serve_file と同じ）。
    ``photo_url_for_ai`` から ``asyncio.to_thread`` 経由でのみ呼び出すこと（除去と
    base64 化を 1 回のスレッド移譲でまとめて行い、イベントループを塞がない）。

    データ URL の MIME も実バイトから判定した形式で決める。web は形式を判定できない写真を
    image/jpeg として presign するため、保存時の content_type は実体（PNG / WebP）と
    食い違うことがある（security review Low。判定できない形式が来た場合だけ保存時の値を使う）。

    Raises:
        ImageMetadataError: JPEG / PNG / WebP として解釈できず、除去を保証できない
            （呼び出し元は元のバイト列へフォールバックせず、当該写真を解析対象から外す）。
    """
    image_ext = storage.sniff_image_ext(data)
    if image_ext is None:
        raise ImageMetadataError("JPEG / PNG / WebP のシグネチャではありません")
    mime_type = IMAGE_MIME_TYPES.get(image_ext, content_type)
    return _encode_data_url(strip_image_metadata(data, image_ext), mime_type)


async def photo_url_for_ai(storage_key: str, raw_url: str | None) -> str | None:
    """AI に渡す画像参照を決める。保存済み写真はメタデータを除いて base64 データ URL 化する。

    R2 移行後も data URL 経由のまま（変更なし）。R2/ローカルいずれの
    バックエンドでも、取得した bytes を base64 化して Gemini に渡す方式は
    変わらない（storage.read_bytes が抽象化するため呼び出し元は無改修）。

    ストレージ側の一時障害（``StorageUnavailableError``）は当該写真をスキップ
    する（案件作成自体は失敗させない。warning ログを出す）。
    base64エンコードは同期I/O・CPUバウンドのため ``asyncio.to_thread`` で
    スレッドへ逃がし、イベントループをブロックしない（security review 指摘
    対応。呼び出し元は「実際に解析対象となる写真のみ」このタイミングで遅延
    呼び出しすること。全写真を先行してbase64化しない）。

    位置情報（EXIF の GPS 等）を含むメタデータは、base64 化と同じスレッド上で
    ``strip_image_metadata`` により除去してから送る（2026-09-25 セキュリティ
    レビューの残り: 対策前に保存された写真が GPS 付きのまま Gemini へ送られて
    いた）。除去できない写真（壊れた画像・画像でないもの）は元のバイト列を送らず、
    当該写真だけを AI 解析から除外する（warning ログ。案件作成は継続）。
    """
    try:
        obj = await storage.read_bytes(storage_key)
    except StorageUnavailableError as exc:
        logger.warning(
            "photo_url_for_ai: storage_key=%s の取得中にストレージ障害が発生した"
            "ため、当該写真をAI解析から除外します - %s: %s",
            storage.mask_key_for_log(storage_key),
            type(exc).__name__,
            str(exc)[:200],
        )
        obj = None
    if obj is not None:
        try:
            return await asyncio.to_thread(_sanitized_data_url, obj.data, obj.content_type)
        except ImageMetadataError as exc:
            # 例外のメッセージは構造上の理由だけで、画像のバイト列は含まない
            # （image_metadata.ImageMetadataError の契約）。
            logger.warning(
                "photo_url_for_ai: storage_key=%s の画像からメタデータ（位置情報等）を"
                "除去できないため、当該写真をAI解析から除外します - %s: %s",
                storage.mask_key_for_log(storage_key),
                type(exc).__name__,
                str(exc)[:200],
            )
            return None
    if raw_url and raw_url.startswith("https://"):
        # R3再レビュー Medium対応: vision.name_items は security review N-7
        # 対応（SSRF対策）により https:// URL の受け付けを全面撤廃済みのため、
        # ここで raw_url をそのまま返すと呼び出し先で必ず ValueError になり、
        # 到達すれば無意味な Gemini 呼び出し試行（＋タイムアウト待ち）だけが
        # 発生する。ここで明示的に AI 解析をスキップする
        # （None を返す＝「解析対象から除外」。案件作成は継続）。
        logger.warning(
            "photo_url_for_ai: storage_key=%s の実体を解決できず、raw_url が "
            "https のため AI 解析をスキップします（vision.name_items は "
            "https を受け付けない設計）。",
            storage.mask_key_for_log(storage_key),
        )
        return None
    return None


#: (storage_key, url) の生タプル。base64 データ URL 化は、送る直前に ``photo_url_for_ai`` で行う。
RawPhotoRef = tuple[str, "str | None"]


@dataclass
class ItemNamingInput:
    """品物 1 件分の入力。``photo_refs`` は sort_order 昇順。"""

    name: str | None
    photo_refs: list[RawPhotoRef]


async def _first_usable_photo(photo_refs: list[RawPhotoRef]) -> str | None:
    for storage_key, url in photo_refs[:_MAX_PHOTO_CANDIDATES]:
        ref = await photo_url_for_ai(storage_key, url)
        if ref is not None:
            return ref
    return None


async def suggest_item_names(items: list[ItemNamingInput]) -> list[str | None]:
    """名前の無い品物に、写真から名前を付ける（``items`` と同じ並び・同じ長さで返す）。

    出品者が名前を入れた品物は送らない（None のまま返す）。一部の呼び出しが失敗しても、
    ほかの品物の名前は使う。

    Raises:
        Exception: 使える写真が 1 枚も無い、または呼び出しがすべて失敗したとき（最後の例外を送出する。
            呼び出し元が ai_status="failed" として記録する）。
    """
    names: list[str | None] = [None] * len(items)
    targets = [i for i, item in enumerate(items) if not (item.name or "").strip() and item.photo_refs]
    if not targets:
        return names

    batches = [targets[i : i + _ITEMS_PER_CALL] for i in range(0, len(targets), _ITEMS_PER_CALL)]
    semaphore = _get_naming_semaphore()
    errors: list[Exception] = []
    succeeded = 0

    async def _run(batch: list[int]) -> None:
        nonlocal succeeded
        async with semaphore:
            sent: list[int] = []
            refs: list[str] = []
            total_chars = 0
            try:
                for index in batch:
                    ref = await _first_usable_photo(items[index].photo_refs)
                    if ref is None:
                        continue
                    if refs and total_chars + len(ref) > _MAX_BATCH_CHARS:
                        logger.warning(
                            "item_naming: 写真の合計が大きいため、この組の残りは名づけません"
                        )
                        break
                    sent.append(index)
                    refs.append(ref)
                    total_chars += len(ref)
                if not refs:
                    return
                async with asyncio.timeout(_CALL_TIMEOUT_SEC):
                    suggested = await name_items(refs)
            except Exception as exc:  # noqa: BLE001 -- 1 回の失敗でほかの品物を巻き込まない
                # 例外に画像データが含まれうるため、型名と先頭だけを記録する。
                logger.warning(
                    "item_naming: 名づけに失敗（ほかの品物は続ける）- %s: %s",
                    type(exc).__name__,
                    str(exc)[:200],
                )
                errors.append(exc)
                return
            succeeded += 1
            for index, name in zip(sent, suggested, strict=True):
                names[index] = _safe_attr(name)

    try:
        async with asyncio.timeout(_TOTAL_TIMEOUT_SEC):
            await asyncio.gather(*(_run(batch) for batch in batches[:_MAX_GEMINI_CALLS_PER_CASE]))
    except TimeoutError as exc:
        logger.warning("item_naming: 全体の上限時間を超えたため、付いた名前だけを使います")
        errors.append(exc)

    if succeeded == 0:
        # 1 度も呼び出せなかったこと（保存先の障害など）も、成功として記録しない。
        raise errors[-1] if errors else ValueError("名づけに使える写真がありませんでした。")
    logger.info(
        "item_naming: 名前を付けました - %s/%s 点", sum(n is not None for n in names), len(targets)
    )
    return names

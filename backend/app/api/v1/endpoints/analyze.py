# -*- coding: utf-8 -*-
"""POST /api/v1/analyze -- AI Vision による製品特定エンドポイント（Phase 3 実装）。

フロー:
1. app.services.vision で画像から製品情報を Structured Outputs 抽出
2. Item を DB に保存（attributes["base_market_price_jpy"] を含む）
3. AnalyzeResponse を返す

セキュリティ: FastAPI + Pydantic によるリクエスト型バリデーションで SQLi / XSS を防止。
"""

from __future__ import annotations

import asyncio
import logging

# NOTE: 元実装で openai SDK 由来の OpenAIError を catch していたが、
# 本プロジェクトの vision 層は google-genai のみを使用しており、
# openai パッケージは依存に含まれない（ModuleNotFoundError 防止のため import 削除）。
# Gemini API 通信エラーは google.genai.errors.APIError に切り替える。
from fastapi import APIRouter, Depends, HTTPException, Request, status
from google.genai.errors import APIError as GenAIAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.api.json_body_deps import require_json_body
from app.api.rate_limit_deps import RateLimitGuard
from app.db.models.item import Item
from app.db.models.user import User
from app.db.session import get_session
from app.schemas import AnalyzeRequest, AnalyzeResponse
from app.services.vision import ImageInputError, analyze_image

logger = logging.getLogger(__name__)

router = APIRouter()

#: Gemini の順番待ち・再試行を含む解析全体の上限（秒）。超えたら 503 で返す。
_ANALYZE_DEADLINE_SEC = 60.0

# security review M-4対応: Gemini の生例外メッセージ（内部エンドポイント情報等を
# 含みうる）をそのままクライアントへ返さない。詳細はサーバーログにのみ残す。
_AI_SERVICE_UNAVAILABLE_DETAIL = "AI サービスが一時的に利用できません。時間をおいて再度お試しください。"
_ANALYZE_FAILED_DETAIL = "画像を解析できませんでした。別の写真でお試しください。"


@router.post(
    "/analyze",
    response_model=AnalyzeResponse,
    status_code=status.HTTP_200_OK,
    summary="製品特定（AI Vision）",
    description=(
        "画像から製品のスペック・カテゴリ・コンディション初期値を AI で推定する。\n\n"
        "- `base_image`: base64 エンコード画像（data: URL）のみ受け付ける"
        "（外部URLは受け付けない。security review M-5）\n"
        "- `initial_condition` は AI による推定値。"
    ),
    responses={
        401: {"description": "認証が必要（要ログイン）"},
        422: {"description": "バリデーションエラー（画像形式不正など）"},
        429: {"description": "リクエストが集中しています"},
        503: {"description": "AI サービス（Gemini）が利用不可"},
    },
)
async def analyze(
    body: AnalyzeRequest,
    request: Request,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    # 依存は宣言順に実行される。認証（未認証は 401 で止まり数えない）の後、カウントより前に
    # JSON 以外の本文を 415 で止める（require_json_body 参照）。
    _json_only: None = Depends(require_json_body),
    _rl: object = Depends(RateLimitGuard("analyze")),
) -> AnalyzeResponse:
    """画像を解析して Item を永続化し、AnalyzeResponse を返す。

    影響範囲: items テーブルへの INSERT のみ。他テーブルは変更しない。

    R3-operator ADD-1対応: 従来は無認証・レート制限なしで公開されており、
    第三者が Gemini クォータを無制限に消費できた。認証必須化 + レート制限
    （AI解析(Gemini呼び出し)を伴うコストDoS対策。case_create と同じ考え方）を付与する。
    """
    # IP軸は Depends(RateLimitGuard(...)) が既にカウント・判定済み。アカウント軸は
    # user_id が Depends 解決後にしか判明しないため、ここで明示的にカウントする
    # （cases.py の create_case と同じパターン）。
    request.state.rate_limit.hit_account(str(user.id))

    # 認証で取った DB 接続を、AI の応答を待つ前に返す（順番待ちと再試行の間、接続を占有しない）。
    user_id = user.id
    await session.commit()

    # 1. AI Vision で製品情報を抽出
    try:
        async with asyncio.timeout(_ANALYZE_DEADLINE_SEC):
            vision_result = await analyze_image(body.base_image)
    except TimeoutError as exc:
        logger.warning(
            "analyze: 解析が %s 秒以内に終わりませんでした - user_id=%s",
            _ANALYZE_DEADLINE_SEC,
            user_id,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=_AI_SERVICE_UNAVAILABLE_DETAIL,
        ) from exc
    except ImageInputError as exc:
        # 利用者が送った画像に起因するもの（固定文言）だけ、メッセージをそのまま返す。
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
    except ValueError as exc:
        # Gemini 応答の解析失敗など、入力に起因しない ValueError（pydantic の ValidationError を
        # 含む）。生のメッセージには内部の実装や応答の断片が含まれうるため固定文言で返し、
        # 詳細はログにだけ残す（security review Low。応答コードは従来どおり 422）。
        logger.warning(
            "analyze: 画像の解析結果を処理できませんでした - user_id=%s %s: %s",
            user.id,
            type(exc).__name__,
            str(exc)[:200],
        )
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=_ANALYZE_FAILED_DETAIL,
        ) from exc
    except GenAIAPIError as exc:
        # Gemini 側のレート制限・タイムアウト・5xx は 503 にマップ。生例外のメッセージは
        # クライアントへ返さず固定文言にする（security review M-4）。詳細はログに残す。
        logger.exception("analyze: Gemini API 呼び出しに失敗しました - user_id=%s", user.id)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=_AI_SERVICE_UNAVAILABLE_DETAIL,
        ) from exc

    # 2. Item を DB に保存。
    #    base_market_price_jpy は内部値として attributes に保存する（応答からは除く）。
    item = Item(
        category_tier=vision_result.category_tier,
        detected_name=vision_result.detected_name,
        detected_category_label=vision_result.detected_category_label,
        condition=vision_result.initial_condition,
        condition_confidence=vision_result.condition_confidence,
        image_object_key=vision_result.image_object_key,
        attributes={
            **vision_result.attributes,
            "base_market_price_jpy": vision_result.base_market_price_jpy,
        },
    )
    session.add(item)
    await session.commit()
    await session.refresh(item)

    # 3. AnalyzeResponse を構築して返す。
    #    attributes から base_market_price_jpy を除いて返す（内部フィールド）。
    public_attributes = {
        k: v for k, v in item.attributes.items() if k != "base_market_price_jpy"
    }

    return AnalyzeResponse(
        item_id=item.id,
        detected_name=item.detected_name,
        detected_category_label=item.detected_category_label,
        category_tier=item.category_tier,
        initial_condition=item.condition,
        condition_confidence=item.condition_confidence,
        attributes=public_attributes,
    )

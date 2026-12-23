"""カタヅケ API の Pydantic スキーマ（既存 schemas.py には手を入れず分離）。"""

from __future__ import annotations

import re
import unicodedata
import uuid
from datetime import date, datetime, timezone
from typing import Annotated, Any, Literal, Self, get_args

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    ModelWrapValidatorHandler,
    StrictInt,
    ValidationInfo,
    field_validator,
    model_validator,
)

from app.core.limits import (
    MAX_COMPLETION_REQUESTS_PER_TRANSACTION,
    MAX_ITEMS_PER_CASE,
    MAX_PHOTOS_PER_CASE,
    MAX_PHOTOS_PER_ITEM,
    MAX_REDUCTION_REQUESTS_PER_TRANSACTION,
    REVIEW_COMMENT_MAX_LENGTH,
    REVIEW_HIDE_REASON_MAX_LENGTH,
)
from app.db.models.enums import ItemCondition
from app.services.message_guard import contains_contact_info
from app.services.text_sanitize import (
    normalize_and_strip_control_chars,
    reject_disallowed_display_chars,
)
from app.services.visit_schedule import (
    FIXED_VISIT_TIME_SLOTS,
    MAX_SCHEDULE_CANDIDATES,
    parse_iso_date,
    validate_time_window,
)

# ──────────────────────────── 認証 ────────────────────────────


def _assume_utc_if_naive(value: datetime) -> datetime:
    """時差情報なし（naive）の日時を UTC とみなして aware にする。

    PostgreSQL（timezone=True の列）は常に aware を返すため本番では何もしない。
    SQLite（テスト）は naive を返し、そのまま JSON にすると ``Z`` なしの文字列になり、
    ブラウザがローカル時刻として解釈して約9時間ずれる（pdca admin H-1）。
    """
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


# 出力スキーマの日時フィールド用。aware な値は変更しない（JSON 化で ``Z`` / ``+00:00`` が付く）。
UtcDatetime = Annotated[datetime, AfterValidator(_assume_utc_if_naive)]


# 照合する側のパスワードの長さ上限。登録・変更・再設定の上限（128字）と同じなので、正しい
# パスワードは弾かれない。未認証で必ず照合が走るため、巨大な入力は照合の前に 422 にする。
_PASSWORD_MAX_LENGTH = 128


class UserSignupRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    name: str | None = Field(default=None, max_length=128)
    # 「入札情報・サービスに関するメール通知を受け取る」の任意チェック。
    # 未送信（None・旧クライアント含む）は「選択なし」として扱い、
    # email_notify_opt_in は既定値 True のまま・email_notify_updated_at も
    # NULL のままにする（auth.py user_signup 参照）。
    email_notify_opt_in: bool | None = Field(default=None)
    # 利用規約・プライバシーポリシーへの同意（3周目の法務監査）。true 以外（未送信・false）は
    # 422 で登録を拒否する（判定は auth.py の _require_user_terms_agreement）。strict で
    # "true"・1 などの取り違えを同意とみなさない。
    agreed_terms: bool = Field(default=False, strict=True, description="利用規約・プライバシーポリシーへの同意")
    # 画面が表示していた規約の版数（参考値）。記録する版数はサーバーの
    # CURRENT_USER_TERMS_VERSION で確定し、この値は信用しない（業者の同意と同じ方針）。
    terms_version: str | None = Field(default=None, max_length=32)


# 依頼者向け利用規約・プライバシーポリシーの現行バージョン（/terms・/privacy の「最終改定」の日付）。
# 規約を改定したら、この値と web の USER_TERMS_VERSION（src/lib/line-consent.ts）を同じ日付に揃える。
# クライアントからは受け取らず、同意時点でサーバーがこの値を確定させて記録する
# （CURRENT_OPERATOR_TERMS_VERSION と同じ理由）。
CURRENT_USER_TERMS_VERSION = "2026-12-23"


class UserLoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(max_length=_PASSWORD_MAX_LENGTH)


# 業者向け利用規約・プライバシーポリシーの現行バージョン。
# クライアントからは受け取らず、同意時点でサーバーがこの値を確定させて記録する
# （クライアント入力のバージョン文字列は改ざん・偽装され得るため信用しない）。
CURRENT_OPERATOR_TERMS_VERSION = "2026-09-04"


class OperatorSignupRequest(BaseModel):
    invite_code: str | None = Field(default=None, max_length=64, description="招待コード（任意。有無に関わらず pending 登録＝許可証提出＋admin承認で active）")
    company_name: str = Field(min_length=1, max_length=255)
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    # 古物商許可番号は個人・法人問わず必須（カタヅケ自体は許可を取得しない）。
    # フォーマットの厳格な正規表現検証は行わない（表記ゆれが大きく誤弾きリスクの方が実利より大きいため）。
    license_number: str = Field(min_length=5, max_length=128)
    agreed: bool = Field(description="利用規約・プライバシーポリシーへの同意")


class OperatorLoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(max_length=_PASSWORD_MAX_LENGTH)


class LineExchangeRequest(BaseModel):
    """LINEログイン統合 — フロントから受け取った LINE アクセストークンをバックエンドで検証する。

    id_token/JWKS 検証は行わず、このトークンを使ってバックエンド自身が
    LINE Profile API を叩いて userId を取得する MVP 方式（将来強化: OIDC id_token 検証）。

    ``reauth_token`` は、パスワード設定済みユーザーが LINE 連携を新規に「付与」する際
    （Bearer付き経路・初回連携時のみ）に必須となる短命トークン
    （``POST /users/me/reauth-token`` で発行。purpose="line_link"）。
    LINE専用アカウント（password_hash が None）・未連携でない再送（冪等）・
    Bearerなし経路では不要。
    """

    line_access_token: str = Field(min_length=1, max_length=4096)
    reauth_token: str | None = Field(default=None, max_length=4096)
    # 利用規約・プライバシーポリシーへの同意（UserSignupRequest と同じ意味）。LINE ログインは
    # 既存ユーザーのログインと新規登録を兼ねるため、必須にするのは Bearer なしで未登録の
    # LINE アカウントから依頼者を新規作成する分岐だけ（既存ユーザーのログイン・連携では見ない）。
    agreed_terms: bool = Field(default=False, strict=True, description="利用規約・プライバシーポリシーへの同意")
    terms_version: str | None = Field(default=None, max_length=32)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    email: str
    name: str | None
    role: str


class OperatorOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    company_name: str
    contact_email: str
    license_number: str | None
    verified_at: UtcDatetime | None
    vendor_status: str
    is_suspended: bool
    created_at: UtcDatetime
    agreed_terms_version: str | None = None
    agreed_at: UtcDatetime | None = None
    # 成約後キャンセルの累計回数（運営がキャンセル常習業者を検知する唯一の材料。
    # 従来は加算のみで読み出しが1件も無かった）。OperatorOut は admin 一覧と
    # 業者自身の応答にのみ用いる（公開系は OperatorPublic*Out）。r8-M1 対応。
    cancel_count: int = 0
    # BLOB本体（license_image_data）は含めない。導出フラグのみ（Operatorモデルの
    # has_license_image プロパティから from_attributes 経由で取得する）。
    has_license_image: bool = False


class OperatorListCounts(BaseModel):
    """GET /admin/operators の ``counts``（現在の status/q 絞込に関わらず全件中の内訳）。

    web側のステータスバッジ（審査待ち等）が「現在ページの50件」だけを集計して
    しまい2ページ目以降の pending 業者を見落とす事故（承認漏れ）を防ぐため、
    全件ベースの内訳を毎回返す。
    """

    all: int
    pending: int
    limited: int
    active: int
    rejected: int
    suspended: int
    # pending かつ許可証画像が提出済み＝「いま承認できる」件数（r10 O-M4）。
    # verify_operator は has_license_image が偽だと 409 で弾くため、pending 件数
    # だけでは運営が「何件処理できるか」を判断できず、409 を踏んで初めて
    # 提出待ちだと分かる（審査待ちバッジが減らない原因の切り分け不能）。
    pending_with_license: int = 0


class OperatorListResponse(BaseModel):
    """H-1対応: GET /admin/operators の一覧応答（items + total + counts）。

    OperatorApplicationListResponse と同型の契約（items/total）に加え、
    絞込に関わらない全件内訳の ``counts`` を返す（web 担当と合意済みの契約）。
    """

    items: list[OperatorOut]
    total: int
    counts: OperatorListCounts


class OperatorPublicOut(BaseModel):
    """ユーザーに見せる業者公開情報。"""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    company_name: str
    verified_at: UtcDatetime | None
    # 口コミは常時公開（2026-09-04 決定）。入札一覧で評価の件数と抜粋を出す。
    review_count: int = 0
    # 評価の内訳（よかった／伸びしろ。常に review_count = good_count + improve_count）。
    good_count: int = 0
    improve_count: int = 0
    latest_review_comment: str | None = None


class AuthTokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    account_type: Literal["user", "operator"]
    user: UserOut | None = None
    operator: OperatorOut | None = None


# ──────────────────────────── アカウント（マイページ） ────────────────────────────

# カナ（全角カタカナ・長音符・半角/全角スペース）のみを許容する。
# 半角カナ・ひらがな混入に加え、\s だとタブ・改行等の制御空白まで通るため
# スペース2種を明示列挙する（QAレビュー指摘対応）。
_KANA_RE = r"^[ァ-ヶー 　]*$"
# 電話番号（数字・+・-・()・半角スペースのみ）。国内表記ゆれを広く許容する。
_PHONE_RE = r"^[0-9+\-() ]*$"

ResidenceArea = Literal[
    "tokyo", "kanagawa", "saitama", "chiba", "osaka", "aichi", "fukuoka", "other"
]


class UserProfileOut(BaseModel):
    email: str
    family_name: str | None
    given_name: str | None
    family_name_kana: str | None
    given_name_kana: str | None
    phone: str | None
    residence_area: str | None
    has_password: bool
    line_linked: bool
    birth_date: date | None = None
    occupation: str | None = None
    identity_status: str = "unverified"
    has_bank_account: bool = False


class UserProfileUpdateRequest(BaseModel):
    # str_strip_whitespace: 空白のみの姓名（" " / "　"）を strip→min_length で弾く
    # （フロントは trim 済みだが API 直叩き対策。QAレビュー指摘対応）。
    model_config = ConfigDict(str_strip_whitespace=True)

    family_name: str = Field(min_length=1, max_length=64)
    given_name: str = Field(min_length=1, max_length=64)
    family_name_kana: str | None = Field(default=None, max_length=64)
    given_name_kana: str | None = Field(default=None, max_length=64)
    phone: str | None = Field(default=None, max_length=20)
    residence_area: ResidenceArea | None = None
    # 既存フィールドと同じ「フルリプレース」方式（未送信=None は既存値のクリアを意味する）。
    # phone / residence_area 等と挙動を揃える（QAレビュー指摘: 部分更新セマンティクスの混在防止）。
    birth_date: date | None = None
    occupation: str | None = Field(default=None, max_length=64)

    @field_validator("family_name_kana", "given_name_kana")
    @classmethod
    def _validate_kana(cls, v: str | None) -> str | None:
        if v is not None and not re.match(_KANA_RE, v):
            raise ValueError("カナは全角カタカナで入力してください。")
        return v

    @field_validator("phone")
    @classmethod
    def _validate_phone(cls, v: str | None) -> str | None:
        if v is not None and not re.match(_PHONE_RE, v):
            raise ValueError("電話番号の形式が正しくありません。")
        return v


class UserNotificationSettingsOut(BaseModel):
    """GET/PATCH /users/me/notification-settings 共通のレスポンス形。"""

    email_notify_opt_in: bool
    email_notify_updated_at: UtcDatetime | None = None


class UserNotificationSettingsUpdateRequest(BaseModel):
    # extra="forbid"（security review L-3対応。CaseItemUpdateRequest と同じ理由）:
    # このリクエストは単一フィールドのみを持つ薄いスキーマのため、余計なキーが
    # 送られてもそのまま無視されると「送ったつもりが反映されない」静かな不具合に
    # 気づきにくい。未知フィールドは 422 で明示的に拒否する。
    model_config = ConfigDict(extra="forbid")

    email_notify_opt_in: bool


class PasswordChangeRequest(BaseModel):
    current_password: str = Field(max_length=_PASSWORD_MAX_LENGTH)
    new_password: str = Field(min_length=8, max_length=128)


class PasswordChangeResponse(BaseModel):
    detail: str
    access_token: str


# ──────────────────────────── パスワード再設定（メール） ────────────────────────────

PasswordResetAccountType = Literal["user", "operator"]


class PasswordResetRequest(BaseModel):
    """パスワード再設定の要求（POST /auth/password-reset/request）。

    応答は登録の有無にかかわらず常に同じ 202（``PasswordResetAcceptedResponse``）。
    未知フィールドは 422 で拒否する（送ったつもりの値が黙って捨てられるのを防ぐ）。
    """

    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    account_type: PasswordResetAccountType


class PasswordResetAcceptedResponse(BaseModel):
    detail: str


class PasswordResetConfirmRequest(BaseModel):
    """パスワード再設定の確定（POST /auth/password-reset/confirm）。

    ``token`` は ``secrets.token_urlsafe(32)``（43文字・URL安全な Base64 文字）を想定し、
    形式外は照合の前に 422 にする（DB を引かない）。新パスワードの要件は登録・変更と同じ
    8〜128文字（UserSignupRequest / PasswordChangeRequest と一致させる）。
    """

    model_config = ConfigDict(extra="forbid")

    token: str = Field(min_length=32, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    account_type: PasswordResetAccountType
    new_password: str = Field(min_length=8, max_length=128)


class PasswordResetConfirmResponse(BaseModel):
    detail: str


class ReauthTokenRequest(BaseModel):
    current_password: str = Field(max_length=_PASSWORD_MAX_LENGTH)


class ReauthTokenResponse(BaseModel):
    reauth_token: str
    expires_in: int = 300


class LineLinkUnlinkRequest(BaseModel):
    current_password: str = Field(max_length=_PASSWORD_MAX_LENGTH)


class AccountDeleteRequest(BaseModel):
    password: str | None = Field(default=None, max_length=_PASSWORD_MAX_LENGTH)
    confirm: bool


class AccountDeleteResponse(BaseModel):
    detail: str


class OperatorAccountDeleteRequest(BaseModel):
    """業者退会（DELETE /operator/me）のリクエストボディ（r8-review H-4対応）。

    依頼者側の ``AccountDeleteRequest`` と異なり ``confirm`` は持たない（web側の
    確認モーダルで既に同意取得済みのため、backend契約としては password 必須の
    1フィールドのみで足りる。password は operator_signup で必ず設定されるため
    ``str | None`` にはしない）。
    """

    password: str = Field(max_length=_PASSWORD_MAX_LENGTH)


# ──────────────────────────── マイページ: 住所 ────────────────────────────

# 47都道府県（表記ゆれ防止のため固定リストで検証する）。
PREFECTURES: tuple[str, ...] = (
    "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
    "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
    "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県",
    "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
    "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県",
    "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
    "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
)  # fmt: skip
_PREFECTURE_SET = frozenset(PREFECTURES)
# 都道府県 → residence_area の自動同期マップ（既存 ResidenceArea 定数と一致させる）。
_PREFECTURE_TO_RESIDENCE_AREA: dict[str, str] = {
    "東京都": "tokyo",
    "神奈川県": "kanagawa",
    "埼玉県": "saitama",
    "千葉県": "chiba",
    "大阪府": "osaka",
    "愛知県": "aichi",
    "福岡県": "fukuoka",
}


def prefecture_to_residence_area(prefecture: str) -> str:
    """都道府県名から居住エリア（ResidenceArea）を導出する。該当なしは "other"。"""
    return _PREFECTURE_TO_RESIDENCE_AREA.get(prefecture, "other")


_POSTAL_CODE_DIGITS_RE = r"^\d{7}$"


class UserAddressOut(BaseModel):
    postal_code: str | None
    prefecture: str | None
    city: str | None
    address_line1: str | None
    address_line2: str | None
    residence_area: str | None


class UserAddressUpdateRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    postal_code: str = Field(min_length=1, max_length=16)
    prefecture: str
    city: str = Field(min_length=1, max_length=64)
    address_line1: str = Field(min_length=1, max_length=255)
    address_line2: str | None = Field(default=None, max_length=255)

    @field_validator("postal_code")
    @classmethod
    def _normalize_postal_code(cls, v: str) -> str:
        # NFKC正規化で全角数字（"１５０-０００１"等）を半角に変換してから桁数検証する
        # （QAレビュー指摘対応。account_number と同じ理由）。
        digits = unicodedata.normalize("NFKC", v).replace("-", "").replace("ー", "").strip()
        if not re.match(_POSTAL_CODE_DIGITS_RE, digits):
            raise ValueError("郵便番号は数字7桁で入力してください。")
        return digits

    @field_validator("prefecture")
    @classmethod
    def _validate_prefecture(cls, v: str) -> str:
        if v not in _PREFECTURE_SET:
            raise ValueError("都道府県の指定が正しくありません。")
        return v


# ──────────────────────────── マイページ: 振込先口座 ────────────────────────────


class UserBankAccountMaskedOut(BaseModel):
    has_bank_account: bool
    bank_name: str | None = None
    branch_name: str | None = None
    account_type: str | None = None
    account_number_masked: str | None = None
    account_holder_kana: str | None = None
    updated_at: UtcDatetime | None = None


class UserBankAccountUpdateRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    bank_name: str = Field(min_length=1, max_length=64)
    branch_name: str = Field(min_length=1, max_length=64)
    account_type: Literal["普通", "当座"]
    account_number: str
    account_holder_kana: str = Field(min_length=1, max_length=64)
    # 振込口座の変更は攻撃者が乗っ取ったセッション/端末から金銭の流出先を書き換える
    # 攻撃に直結するため再認証を必須にする（security review H-1）。パスワード未設定
    # （LINEログイン専用）ユーザーは JWT 自体が LINE 認証由来であるため免除する
    # （users.py 側で user.password_hash の有無により必須/免除を分岐する）。
    current_password: str | None = Field(default=None, max_length=_PASSWORD_MAX_LENGTH)

    @field_validator("account_number")
    @classmethod
    def _validate_account_number(cls, v: str) -> str:
        # NFKC正規化で全角数字を半角に変換してから桁数検証する（QAレビュー指摘対応）。
        normalized = unicodedata.normalize("NFKC", v)
        if not re.match(r"^\d{7}$", normalized):
            raise ValueError("口座番号は数字7桁で入力してください。")
        return normalized

    @field_validator("account_holder_kana")
    @classmethod
    def _validate_account_holder_kana(cls, v: str) -> str:
        if not re.match(_KANA_RE, v) or v.strip() == "":
            raise ValueError("口座名義（カナ）は全角カタカナで入力してください。")
        return v


class UserBankAccountDeleteRequest(BaseModel):
    """振込先口座の削除。current_password の要否は PUT と同じ（security review H-1）。"""

    current_password: str | None = Field(default=None, max_length=_PASSWORD_MAX_LENGTH)


# ──────────────────────────── 写真アップロード ────────────────────────────


class PresignRequest(BaseModel):
    filename: str = Field(max_length=255)
    content_type: Literal["image/jpeg", "image/png", "image/webp"]


class PresignResponse(BaseModel):
    storage_key: str
    upload_url: str
    public_url: str


class OperatorLicenseImageUploadResponse(BaseModel):
    uploaded_at: UtcDatetime


# ──────────────────────────── 案件 ────────────────────────────


class CasePhotoIn(BaseModel):
    storage_key: str = Field(max_length=512)
    # 上限1000は運用上ありえない極端な値（DoS/DB肥大化目的の乱数投入等）を
    # 弾くための緩い上限（security review 指摘対応）。表示順の実用範囲は
    # 高々 MAX_PHOTOS_PER_ITEM/MAX_PHOTOS_PER_CASE 程度のため十分な余裕がある。
    sort_order: int = Field(default=0, ge=0, le=1000)


class CasePhotoOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    url: str | None
    sort_order: int


def _sanitize_free_text(
    value: str | None, *, max_length: int, field_label: str
) -> str | None:
    """自由入力テキスト（ユーザー入力）をサーバ側で無害化する（DRY共通関数）。

    CaseItemIn.name / CaseItemUpdateRequest.name・user_description で共通して
    使う無害化ロジック（既存の CaseItemIn._sanitize_name のロジックをここへ
    集約し、他フィールドからも再利用できるようにする）。

    - Unicode NFKC正規化 + 制御文字・双方向制御文字の除去
      （item_naming.py の _safe_attr と同じロジックを text_sanitize.py に
      共通化して再利用する）。
    - プラットフォーム外への直接連絡を誘導する電話番号・メールアドレス・
      URL の埋め込みは bids.py の入札メッセージと同様に拒否する
      （既存の contains_contact_info() を適用）。
    """
    if value is None:
        return None
    text = normalize_and_strip_control_chars(value)
    if not text:
        return None
    # Field(max_length=...) はNFKC正規化"前"の文字列に対して検証されるため、
    # 正規化によって文字数が増える文字(例: "㍿"→"株式会社"で4倍)が含まれると
    # 正規化後に上限を超えたままDBへ保存され、切り詰めエラーになりうる
    # (CaseItemIn.name の最終レビューで発見)。正規化後に再度上限を適用する。
    if len(text) > max_length:
        text = text[:max_length]
    if contains_contact_info(text):
        raise ValueError(
            f"{field_label}に電話番号・メールアドレス・URLは記載できません。"
        )
    return text


# 品物を撮った部屋。web の出品画面（web/src/lib/rooms.ts の ROOMS）と同じ並び・同じ値にする。
# 自由入力にすると氏名などが業者に見えうるため、選択肢だけを受け付ける。
CaseItemRoom = Literal[
    "リビング",
    "台所",
    "寝室",
    "個室",
    "和室",
    "洗面所・浴室",
    "玄関",
    "押し入れ・物置",
    "ベランダ・庭",
    "その他",
]


class CaseItemIn(BaseModel):
    """案件作成時に指定する商品（アルバム）1件分の入力。"""

    name: str | None = Field(default=None, max_length=64)
    room: CaseItemRoom | None = None
    sort_order: int = 0
    # 0枚（写真の紐づいていない商品アルバム）は成立しないユースケースのため
    # min_length=1 を必須にする（security review 指摘対応）。
    # 注意: Pydantic v2 はデフォルト値を検証しない(validate_default=False既定)ため、
    # default_factory=list を残したままでは photos キー自体を省略した場合に
    # min_length チェックをすり抜けて空リストが採用されてしまう(実装バグとして
    # 最終レビューで発見)。デフォルトを設けず必須フィールドにすることで、
    # 省略時も明示的な422(missing)にする。
    photos: list[CasePhotoIn] = Field(min_length=1, max_length=MAX_PHOTOS_PER_ITEM)

    @field_validator("name")
    @classmethod
    def _sanitize_name(cls, v: str | None) -> str | None:
        return _sanitize_free_text(v, max_length=64, field_label="商品名")


class CaseItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str | None
    room: str | None = None
    sort_order: int
    ai_detected_name: str | None
    # 出品者が自分で書いた状態・説明。以前の出品に残る AI の状態判定・説明（ai_condition /
    # ai_summary 列）は、誰にも見せないため応答に含めない（2026-12-23）。
    user_condition: ItemCondition | None = None
    user_description: str | None = None
    photos: list[CasePhotoOut] = []

    @model_validator(mode="wrap")
    @classmethod
    def _hide_ai_values(cls, data: Any, handler: ModelWrapValidatorHandler[Self]) -> Self:
        """出品者が書いた物に見える AI の値と、出品者が直す前の AI の名前を伏せる。

        以前の編集画面は AI の状態・説明を入力欄に入れていたため、そのまま保存した品物では
        ``user_condition`` / ``user_description`` が AI の値と同じになっている。
        """
        out = handler(data)
        if out.name and out.name != out.ai_detected_name:
            out.ai_detected_name = None
        ai_condition = getattr(data, "ai_condition", None)
        if ai_condition is not None and out.user_condition == ai_condition:
            out.user_condition = None
        ai_summary = getattr(data, "ai_summary", None)
        if ai_summary and out.user_description == normalize_and_strip_control_chars(ai_summary):
            out.user_description = None
        return out


class CaseItemUpdateRequest(BaseModel):
    """商品(CaseItem)情報のユーザー編集。単純なPUT方式（exclude_unsetは使わず、
    送られたフィールドをそのまま代入する。null を明示送信すればクリアされる）。"""

    # extra="forbid"（security review 指摘対応・L-3）: 将来 CaseItem にフィールドを
    # 追加した際、本スキーマの更新を忘れても未知フィールドが黙って無視される
    # （＝更新されるべきなのに更新されない静かな退行）ことを防ぐ。未知フィールドは
    # 422 で明示的に拒否し、スキーマの更新漏れに気づけるようにする。
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=64)
    user_condition: ItemCondition | None = None
    user_description: str | None = Field(default=None, max_length=500)

    @field_validator("name")
    @classmethod
    def _sanitize_name(cls, v: str | None) -> str | None:
        return _sanitize_free_text(v, max_length=64, field_label="商品名")

    @field_validator("user_description")
    @classmethod
    def _sanitize_user_description(cls, v: str | None) -> str | None:
        return _sanitize_free_text(v, max_length=500, field_label="商品の説明")

    @field_validator("user_condition", mode="before")
    @classmethod
    def _validate_user_condition(cls, v: object) -> object:
        """不正な値の場合、Pydantic既定の英語メッセージではなく日本語メッセージ
        に変換する（QA指摘対応・Low#5）。mode="before" で型強制（Enum変換）より
        前に検証することで、既定の英語エラーメッセージが先に確定するのを防ぐ。
        """
        if v is None or isinstance(v, ItemCondition):
            return v
        valid_values = {c.value for c in ItemCondition}
        if v not in valid_values:
            allowed = "/".join(c.value for c in ItemCondition)
            raise ValueError(f"状態は {allowed} のいずれかを指定してください。")
        return v


#: 案件の利用目的として受け付ける値。web の選択肢（片付け整理／遺品整理／引っ越し／その他）に加え、
#: 既存テスト・ローカル E2E シード（seed_local_e2e.py）で使われてきた値を後方互換のため含める。
#: 未知の値は 422（Pydantic のバリデーションエラー）とする。
#: 集合が必要な場合は ``typing.get_args(CasePurpose)`` を使うこと（r8-review M-4:
#: 同じ6値を tuple と Literal で二重管理していたため、片方だけ更新されるドリフトを
#: 確実に生んでいた。定数側を削除し Literal を単一の正本にした）。
CasePurpose = Literal[
    "片付け整理",
    "遺品整理",
    "引っ越し",
    "その他",
    "不用品処分",
    "断捨離",
]


# 対応エリア（クローズドβの提供範囲）。案件の投稿はこの4都県に限定する（r10 ADD-M10）。
# 圏外の案件を受け付けると、入札0件のまま滞留して依頼者を待たせるだけになるため、
# 「作成時に422で弾いて対応エリアを明示する」方が損失が小さい。値・順序は web 側の
# 都県セレクトと一致させること（片側だけ増やすと 422 が UI から説明できなくなる）。
# NOTE: 住所（UserAddressUpdateRequest.prefecture）は47都道府県のまま。居住地は
# 対応エリア外でもよく、制限が要るのは「訪問先」だけであるため。
ServiceAreaPrefecture = Literal["東京都", "千葉県", "埼玉県", "神奈川県"]
#: 選択肢の列挙（web への提示・テスト用）。Literal から導出し、二重定義のズレを構造的に防ぐ。
SERVICE_AREA_PREFECTURES: tuple[str, ...] = get_args(ServiceAreaPrefecture)


#: CaseCreateRequest の表示用自由記述欄 → 項目名（field_validator 側で
#: info.field_name から引く。OperatorProfileUpdateRequest と同じ理由でモジュールレベルに置く）。
_CASE_CREATE_TEXT_FIELD_LABELS: dict[str, str] = {
    "city": "市区町村",
    "address_detail": "番地・建物名・部屋番号",
    "housing_type": "住居タイプ",
    "floor_plan": "間取り",
}


class CaseCreateRequest(BaseModel):
    purpose: CasePurpose
    prefecture: ServiceAreaPrefecture
    city: str = Field(min_length=1, max_length=64)
    address_detail: str | None = None
    housing_type: str | None = Field(default=None, max_length=32)
    floor_plan: str | None = Field(default=None, max_length=32)
    floor_number: int | None = Field(default=None, ge=0, le=100)
    has_elevator: bool | None = None
    # 未分類写真（商品グループに属さない写真）。既存クライアント向けに維持する。
    photos: list[CasePhotoIn] = Field(default_factory=list, max_length=MAX_PHOTOS_PER_CASE)
    # 商品ごとにグルーピングした写真。photos と併用可能（合計枚数は model_validator で検証）。
    items: list[CaseItemIn] = Field(default_factory=list, max_length=MAX_ITEMS_PER_CASE)
    # 冪等キー（任意・クライアント発行の UUID）。AI 解析の背景化後も、通信断や
    # プロキシタイムアウトによる再送信で同一内容の案件が二重作成されうるため、
    # 同一ユーザー・同一キーの案件が直近10分に存在すれば新規作成せず 200 で
    # 既存案件を返す（r6 H-1）。未指定時は従来どおり常に新規作成する。
    idempotency_key: str | None = Field(default=None, max_length=64)

    @field_validator(*_CASE_CREATE_TEXT_FIELD_LABELS)
    @classmethod
    def _validate_display_text(cls, v: str | None, info: ValidationInfo) -> str | None:
        """業者に表示される住所・住居情報。制御文字・双方向制御文字を拒否する。

        ``address_detail`` は長さ制約が無い（Field(max_length=...) を持たない）欄だが、
        ここは mode="after"（既定）で走るため型は str | None に確定済みであり、
        制約の有無に関わらず同じ判定を適用できる。孤立サロゲートを含む場合も
        ここで日本語の理由付きで 422 になる（従来は保存時に asyncpg の
        DataError で 500 になっていた欄。docs/ops/e2e.md 参照）。
        """
        label = _CASE_CREATE_TEXT_FIELD_LABELS[info.field_name]
        return reject_disallowed_display_chars(v, field_label=label)

    @model_validator(mode="after")
    def _validate_total_photo_count(self) -> "CaseCreateRequest":
        """items 配下の全 photos + 直下の photos の合計が上限を超えないことを検証する。

        items[].photos は max_length=MAX_PHOTOS_PER_ITEM で個別に制限済みだが、
        商品数 × 商品ごとの上限を単純合算すると案件全体の上限（MAX_PHOTOS_PER_CASE）を
        超えうるため、ここで合計値を別途検証する。
        """
        total = len(self.photos) + sum(len(item.photos) for item in self.items)
        if total > MAX_PHOTOS_PER_CASE:
            raise ValueError(
                f"写真の合計枚数が上限（{MAX_PHOTOS_PER_CASE}枚）を超えています。"
            )
        return self


class CaseCancelRequest(BaseModel):
    """出品取り下げ（ユーザー向け）。TransactionCancelRequest と同型。"""

    reason: str | None = Field(default=None, max_length=2000)

    @field_validator("reason")
    @classmethod
    def _validate_display_text(cls, v: str | None) -> str | None:
        """取り下げ理由（キャンセル記録に残る自由記述）。制御文字・双方向制御文字を拒否する。

        現在はどの API からも読み出されない記録用の欄だが、同じ「理由」欄である成約の
        キャンセル理由（相手方に表示される）と基準を揃えておく。
        """
        return reject_disallowed_display_chars(v, field_label="取り下げ理由")


class CaseOut(BaseModel):
    """案件（所有ユーザー向け・住所詳細を含む）。"""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    status: str
    purpose: str
    prefecture: str
    city: str
    address_detail: str | None
    housing_type: str | None
    floor_plan: str | None
    floor_number: int | None
    has_elevator: bool | None
    # AI 解析の進捗（"pending" / "done" / "failed"）。案件作成は解析の完了を待たずに
    # 201 を返すため、フロントは "pending" の間 GET /cases/{id} をポーリングする
    # （"failed" でも案件は有効。名前の無い品物は「品物 N」と表示する）。
    ai_status: str = "done"
    created_at: UtcDatetime
    photos: list[CasePhotoOut] = []
    items: list[CaseItemOut] = []
    item_count: int = 0
    photo_count: int = 0
    bid_count: int = 0


class CaseMaskedOut(BaseModel):
    """案件（業者向け・住所詳細はマスク。落札後は /transactions で開示）。"""

    id: uuid.UUID
    status: str
    purpose: str
    prefecture: str
    city: str
    housing_type: str | None
    floor_plan: str | None
    floor_number: int | None
    has_elevator: bool | None
    created_at: UtcDatetime
    photos: list[CasePhotoOut] = []
    items: list[CaseItemOut] = []
    item_count: int = 0
    photo_count: int = 0
    bid_count: int = 0
    my_bid: BidOut | None = None
    # NOTE(r12 決定2 → 2026-09-07 ユーザー決定で開示へ転換): 他社の最高入札額
    # （匿名・金額のみ）を業者へ開示する。ただし社名・コメント・業者IDは非開示の
    # まま（入札一覧側の BidOut.is_mine=False 分と同じマスク方針。business.py 側の
    # 「競り性の外形を出さない」方針からは後退するが、ユーザーの明示判断による
    # 方針転換のため、匿名化のみを残して額そのものは返す）。
    top_bid_amount: int | None = None
    # 自社が現在の最高額以上か（自社入札が無ければ None。同額は自社を首位扱い）。
    is_top_bidder: bool | None = None
    # 自社額が最高額で、かつ他社にも同額の入札がある（並んでいる）か。自社入札が無い・
    # 最高額に届いていない場合は None／False。依頼者が業者を選ぶ方式のため自動の先着優先は
    # 無く、「同額＝自社が勝っている」とは言えない（pdca vendor V-03）。画面は
    # is_top_bidder が True でもこれが True なら「同額で並んでいます」と表示すること。
    is_tied_for_top: bool | None = None


# ──────────────────────────── 入札 ────────────────────────────


class BidCreateRequest(BaseModel):
    amount: int = Field(gt=0, le=100_000_000)
    message: str | None = Field(default=None, max_length=2000)

    @field_validator("message")
    @classmethod
    def _validate_display_text(cls, v: str | None) -> str | None:
        """依頼者に表示される入札メッセージ。制御文字・双方向制御文字を拒否する。"""
        return reject_disallowed_display_chars(v, field_label="入札メッセージ")


class BidUpdateRequest(BaseModel):
    """自社入札の引き上げ（``PATCH /cases/{case_id}/bids/me``）。

    価格競争を成立させるため一意制約（1案件1業者1入札）は維持したまま、
    自社の入札額を現在額より高い金額へ何度でも引き上げられるようにする
    （下げは不可・封印入札のまま。エンドポイント側で amount <= 現在額 を409にする）。
    """

    amount: int = Field(gt=0, le=100_000_000)
    message: str | None = Field(default=None, max_length=2000)

    @field_validator("message")
    @classmethod
    def _validate_display_text(cls, v: str | None) -> str | None:
        """依頼者に表示される入札メッセージ。制御文字・双方向制御文字を拒否する。

        省略時（キー自体を送らない）はバリデータが呼ばれないため、fields_set による
        「省略＝現状維持」判定（bids.py の PATCH /cases/{case_id}/bids/me）には影響しない。
        """
        return reject_disallowed_display_chars(v, field_label="入札メッセージ")


class BidOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    case_id: uuid.UUID
    amount: int
    message: str | None
    status: str
    created_at: UtcDatetime
    updated_at: UtcDatetime
    operator: OperatorPublicOut | None = None
    transaction_id: uuid.UUID | None = None
    # 引き上げ回数（PATCH /cases/{case_id}/bids/me）。0=まだ引き上げていない。
    revision_count: int = 0
    # 入札業者が運営により利用停止中か（web 契約: true の入札は選択不可として扱い
    # 「この業者は現在利用停止中です。運営にお問い合わせください。」を表示する）。
    # 一覧から除外はせず旗を立てる方式にした（除外すると入札が黙って消え、
    # 依頼者からは「入札が減った」ようにしか見えないため）。r6-flow ADD-1 対応。
    operator_suspended: bool = False
    # 業者向け入札一覧（GET /cases/{id}/bids）で「自社の入札か」を示す
    # （2026-09-07 決定: 他社分も金額を開示するため、閲覧側で自社/他社を
    # 判別できるようフラグを追加。他社分は operator/message/transaction_id を
    # None に落として返す＝匿名開示。依頼者・admin 向け応答では常に False の
    # ままで意味を持たない）。
    is_mine: bool = False


class ReminderJobResult(BaseModel):
    """``POST /admin/jobs/reminders`` の実行結果（r12 決定3）。

    件数は「リマインド対象として処理し、送信済みマーカーを立てた件数」。
    2回目以降の実行が 0 になるのが正常（マーカーにより冪等）。
    """

    overdue: int = Field(ge=0, description="訪問日超過リマインドを送った成約数")
    no_bid: int = Field(ge=0, description="入札ゼロ放置リマインドを送った案件数")
    bids_pending: int = Field(ge=0, description="入札未決定リマインドを送った案件数")
    undelivered: int = Field(
        default=0, ge=0, description="実際には届かなかった件数（LINE・メールとも失敗。再送はされない）"
    )
    unreachable: int = Field(
        default=0, ge=0, description="試行できる宛先が無かった件数（LINE未連携かつ仮メール等）"
    )


class AdminAuditEntry(BaseModel):
    """``ADMIN_EMAILS`` の1アドレスに対する照合結果（自動運用 r13）。"""

    email: str
    registered: bool = Field(description="users 行が存在する（退会済みは False）")
    role: str | None = Field(default=None, description="登録済みならその role")
    suspended: bool = Field(default=False, description="運営による利用停止中")
    ok: bool = Field(description="登録済み・role=admin・非停止のすべてを満たす")


class AdminAuditResult(BaseModel):
    """``POST /admin/jobs/admin-audit`` の結果。

    ``ok`` は「ADMIN_EMAILS の全アドレスが登録済みの有効な管理者」かつ「有効な
    管理者が1人以上いる」。未登録アドレスが残ると、有効 admin 不在時に限り
    そのアドレスの新規登録が自動で admin になる経路（r3 で限定済み）が生きるため、
    棚卸しを機械化して不合格時はアラートする。
    """

    ok: bool
    active_admin_count: int = Field(ge=0)
    entries: list[AdminAuditEntry]


class ContactProbeHandleResult(BaseModel):
    """``POST /admin/jobs/contacts/handle-probes`` の結果。"""

    handled: int = Field(ge=0, description="今回対応済みにした件数")
    probe_email: str | None = Field(default=None, description="対象にしたプローブ差出人（未設定なら None）")


class MailProbeResult(BaseModel):
    """``POST /admin/jobs/mail-probe`` の結果。``message_ids`` を Brevo イベント API で追う。"""

    sent: bool
    message_ids: list[str]
    recipients: int = Field(ge=0, description="送信を試みた宛先数（ADMIN_EMAILS の件数）")
    throttled: bool = Field(default=False, description="間隔制限（直近送信から20時間未満）で送らなかった")


class KeyFingerprintResult(BaseModel):
    """``POST /admin/jobs/key-fingerprint`` の結果（鍵そのものは返さない）。"""

    configured: bool
    sha256: str | None = Field(default=None, description="APP_ENCRYPTION_KEY の SHA-256（未設定なら None）")


# ──────────────────────────── 成約 ────────────────────────────


class TransactionAddressOut(BaseModel):
    """落札業者にのみ開示する住所詳細。"""

    prefecture: str
    city: str
    address_detail: str | None


class TransactionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    case_id: uuid.UUID
    bid_id: uuid.UUID
    initial_amount: int
    final_amount: int | None
    fee_amount: int
    visit_date: date | None
    visit_time_slot: str | None = None
    status: str
    created_at: UtcDatetime


class TransactionCancellationOut(BaseModel):
    """キャンセルの内訳（誰が・なぜ・いつ）。当事者双方に同じ内容を返す（r8-H2）。

    ``Cancellation`` は3経路（依頼者/業者/運営）で必ず記録されるが、従来どの API からも
    読み出されず「相手方によりキャンセルされました」以上の情報が誰にも届かなかった。
    reason は当事者が入力した自由文のためそのまま返す（web 側でエスケープ表示する契約）。
    """

    model_config = ConfigDict(from_attributes=True)

    cancelled_by: Literal["user", "operator", "admin"]
    reason: str | None = None
    # Cancellation は TimestampMixin の created_at を持つ。API 契約名は cancelled_at。
    cancelled_at: UtcDatetime = Field(validation_alias="created_at")


class TransactionDetailOut(TransactionOut):
    """当事者向け詳細。address は落札業者・所有ユーザーにのみ含める。"""

    case: CaseMaskedOut | None = None
    operator: OperatorPublicOut | None = None
    address: TransactionAddressOut | None = None
    contact_email: str | None = None
    awaiting_approval: bool = False
    reduction_requests: list[ReductionOut] = []
    reviews: list[ReviewOut] = []
    unread_count: int = 0
    # 減額申請の消費回数と上限（r10 V-M4）。業者側は「あと何回申請できるか」を
    # 事前に知らないと、2回目の却下後に初めて 409 で行き止まりを知ることになる。
    # 依頼者側にも同じ値を返し「相手はもう申請できない」を可視化する。
    # reduction_requests は却下済みも含む全件のため len と一致するが、web が
    # 配列長から独自に導出すると将来の除外条件（取り下げ等）とズレるため、
    # サーバー側の確定値として明示的に返す。
    reduction_request_count: int = 0
    reduction_request_limit: int = MAX_REDUCTION_REQUESTS_PER_TRANSACTION
    # 完了確定の依頼（POST /transactions/{id}/complete/request）の消費回数・上限・
    # 次に依頼できる時刻。旧クライアント（未対応の web）は
    # これらのフィールドを無視するだけで後方互換を保つ。available_at は24時間クールダウンが
    # 明けていれば None（今すぐ依頼できる）。
    completion_request_count: int = 0
    completion_request_limit: int = MAX_COMPLETION_REQUESTS_PER_TRANSACTION
    completion_request_available_at: UtcDatetime | None = None
    # 落札業者が利用停止中か（依頼者側にのみ意味がある。業者側は 403 の
    # detail.code=account_suspended で自身の停止を知れるため）。r6-flow H-2 対応。
    operator_suspended: bool = False
    # 依頼者が利用停止中か（業者側にのみ意味がある。停止中の依頼者は日程確定・
    # 完了確定ができず取引が pending のまま固定されるため、業者が「無応答の理由」を
    # 知れるようにする。停止事由は開示しない）。r8-M4 対応。
    user_suspended: bool = False
    # 落札業者が退会済みか（依頼者側にのみ意味がある）。r8-review M-5 対応。
    # 停止（operator_suspended）と違い**復帰しない**ため、依頼者側の導線は
    # 「待つ」ではなく「キャンセルして出し直す／運営に相談する」になる。両者を
    # 1つの旗に畳むと web が正しい案内を出せないため独立したフィールドにする
    # （入札一覧 BidOut は operator_suspended への流用のまま。選択不可という
    # 単一の意味しか要らないため）。
    operator_deleted: bool = False
    # status が cancelled の場合のみ非 None（それ以外は None）。r8-H2 対応。
    cancellation: TransactionCancellationOut | None = None


class TransactionCancelRequest(BaseModel):
    reason: str | None = Field(default=None, max_length=2000)

    @field_validator("reason")
    @classmethod
    def _validate_display_text(cls, v: str | None) -> str | None:
        """相手方に表示されるキャンセル理由。制御文字・双方向制御文字を拒否する。"""
        return reject_disallowed_display_chars(v, field_label="キャンセル理由")


class TransactionListItem(BaseModel):
    """成約一覧（当事者向け・住所詳細なし）。"""

    id: uuid.UUID
    case_id: uuid.UUID
    status: str
    initial_amount: int
    final_amount: int | None
    visit_date: date | None
    # 訪問時間帯（例: "午前"）。日程確定前は None（一覧でも詳細と同じ契約にする。r10 fix）。
    visit_time_slot: str | None = None
    created_at: UtcDatetime
    purpose: str
    prefecture: str
    city: str
    company_name: str | None = None
    has_pending_reduction: bool = False
    # ユーザー側レビュー（reviewer_type=='user'）が既に投稿済みかどうか（通知の恒久残存防止用）。
    # 業者側レビューの有無は含めない（意味は固定契約: フロントは !has_review で評価待ち通知を判定）。
    has_review: bool = False
    # 相手方から届いた未読メッセージ数（自分側の last_read_at より後のもの）。
    # 一覧での算出は GROUP BY 1本に集約する（N+1 禁止。transactions.py の
    # _unread_counts を参照）。r6-flow M-3 対応。
    unread_count: int = 0
    # 依頼者が利用停止中か（業者一覧側で「対応できない相手」を識別するため。
    # 一覧でも詳細と同じ契約を持たせる。取得は case.user_id のバッチ1クエリ）。r8-M4 対応。
    user_suspended: bool = False


# ──────────────────────────── 減額申請 ────────────────────────────


class ReductionCreateRequest(BaseModel):
    requested_amount: int = Field(gt=0)
    reason: str = Field(min_length=10, max_length=2000)

    @field_validator("reason")
    @classmethod
    def _validate_display_text(cls, v: str) -> str:
        """相手方に表示される減額理由。制御文字・双方向制御文字を拒否する。"""
        return reject_disallowed_display_chars(v, field_label="減額理由")


class ReductionDecisionRequest(BaseModel):
    action: Literal["approve", "reject"]


class ReductionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    transaction_id: uuid.UUID
    original_amount: int
    requested_amount: int
    reason: str
    status: str
    created_at: UtcDatetime


# ──────────────────────────── レビュー ────────────────────────────

# 評価（"good"＝よかった／"improve"＝伸びしろ。2026-09-25〜。旧形式の★1〜5 は alembic 0042 で撤去済み）。
ReviewVerdict = Literal["good", "improve"]


class ReviewCreateRequest(BaseModel):
    """レビュー投稿。評価は verdict（よかった／伸びしろ）で必須。

    旧形式の★（rating）は alembic 0042 で撤去済み。rating だけの投稿は verdict が無いため 422、
    rating を併せて送られても入力モデルに無い項目として無視する（保存しない）。
    """

    transaction_id: uuid.UUID
    verdict: ReviewVerdict
    # 口コミ本文は無認証の公開プロフィール・業者一覧にそのまま掲載されるため、
    # 他の自由入力（品目名・入札メッセージ・自己紹介文）と同じ無害化を必須にする
    # （NFKC 正規化・制御文字除去・連絡先/URL 拒否。security review H-1 対応）。
    # 上限は web の入力欄と同じ 300 字（唯一の定義は app/core/limits.py）。
    comment: str | None = Field(default=None, max_length=REVIEW_COMMENT_MAX_LENGTH)

    @field_validator("comment")
    @classmethod
    def _sanitize_comment(cls, v: str | None) -> str | None:
        return _sanitize_free_text(v, max_length=REVIEW_COMMENT_MAX_LENGTH, field_label="口コミ")


class ReviewOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    transaction_id: uuid.UUID
    reviewer_type: str
    verdict: ReviewVerdict
    comment: str | None
    created_at: UtcDatetime
    # 運営が非表示にした日時（公開プロフィール・集計から除外される）。
    # 削除の理由（hidden_reason）と実施者（hidden_by_admin_id）は意図して含めない（当事者に運営の
    # 判断内容・運営個人を開示しない。運営向けは AdminReviewListItem）。
    hidden_at: UtcDatetime | None = None


class ReviewHideRequest(BaseModel):
    """運営による口コミの削除（hidden=true・非表示）／元に戻す（false）（admin 専用）。

    物理削除はせず論理削除で証跡を残す（送信防止措置・発信者情報開示の申出に応じるため、また
    誤操作を戻せるようにするため）。削除（hidden=true）は理由が必須: 前後の空白を除いて 1〜200 字で、
    他の自由入力と同じ無害化（NFKC 正規化・制御文字除去・連絡先/URL 拒否）を掛ける。欠落・空白だけ
    は 422。元に戻す（hidden=false）の reason は無視する（保存しない）。
    """

    hidden: bool
    # 上限は前後の空白を除いてから数える（下の検証）。Field の max_length にしないのは、元に戻す
    # （hidden=false）では中身を見ずに捨てるためと、前後の空白で 200 字を超えただけの入力を弾かないため。
    reason: str | None = None

    @model_validator(mode="after")
    def _require_reason_when_hiding(self) -> "ReviewHideRequest":
        if not self.hidden:
            self.reason = None
            return self
        stripped = (self.reason or "").strip()
        # 無害化（NFKC 正規化）より前に長さで弾く（巨大な入力を正規化しない）。
        if len(stripped) > REVIEW_HIDE_REASON_MAX_LENGTH:
            raise ValueError(
                f"削除の理由は{REVIEW_HIDE_REASON_MAX_LENGTH}字以内で入力してください。"
            )
        reason = _sanitize_free_text(
            stripped, max_length=REVIEW_HIDE_REASON_MAX_LENGTH, field_label="削除の理由"
        )
        if reason is None:
            raise ValueError("口コミを削除する理由を入力してください。")
        self.reason = reason
        return self


class PublicReviewOut(BaseModel):
    """無認証の公開プロフィール用レビュー。内部識別子（transaction_id）や
    reviewer_type を含めない最小フィールドのみ公開する。"""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    verdict: ReviewVerdict
    comment: str | None
    created_at: UtcDatetime


# ──────────────────────────── 管理 ────────────────────────────


class InviteCreateRequest(BaseModel):
    email: EmailStr | None = None


class InviteOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    code: str
    email: str | None
    used_at: UtcDatetime | None
    operator_id: uuid.UUID | None
    lot_name: str | None
    created_at: UtcDatetime


class InviteBulkCreateRequest(BaseModel):
    count: int = Field(ge=1, le=500, description="発行件数")
    lot_name: str | None = Field(default=None, max_length=128, description="ロット名（管理用）")


class InviteBulkCreateResponse(BaseModel):
    codes: list[str]
    lot_name: str | None
    count: int


class OperatorVerifyRequest(BaseModel):
    verified: bool = True


class OperatorSuspendRequest(BaseModel):
    """業者アカウントの停止／停止解除（admin 専用）。"""

    suspended: bool


class AdminOperatorDeleteResponse(BaseModel):
    """運営による業者アカウント強制削除（匿名化）のレスポンス。"""

    id: uuid.UUID
    detail: str


class AdminCaseListItem(BaseModel):
    """案件一覧（GET /admin/cases）の1行。admin向けのため依頼者メールはマスクしない。"""

    id: uuid.UUID
    status: str
    created_at: UtcDatetime
    purpose: str
    prefecture: str
    city: str
    user_email: str | None = None
    company_name: str | None = None
    amount: int | None = None
    visit_date: date | None = None


class AdminCaseListResponse(BaseModel):
    items: list[AdminCaseListItem]
    total: int


class AdminTransactionListItem(BaseModel):
    """成約一覧（GET /admin/transactions）の1行。admin向けのため依頼者メールはマスクしない。"""

    id: uuid.UUID
    case_id: uuid.UUID
    status: str
    created_at: UtcDatetime
    user_email: str | None = None
    company_name: str | None = None
    amount: int | None = None
    visit_date: date | None = None
    # キャンセル済み成約の実行主体（'user'|'operator'|'admin'）。運営がキャンセルの
    # 偏り（特定業者の常習キャンセル等）を一覧から検知できるようにする。r8-H2 対応。
    cancelled_by: str | None = None


class AdminTransactionListResponse(BaseModel):
    items: list[AdminTransactionListItem]
    total: int


class AdminTransactionCancelRequest(BaseModel):
    """運営による成約の強制終了（r8-M5）。理由は必須（証跡として Cancellation に残す）。"""

    reason: str = Field(min_length=1, max_length=500)


class AdminTransactionCancelResponse(BaseModel):
    id: uuid.UUID
    status: str


class AdminUserListItem(BaseModel):
    """依頼者一覧（GET /admin/users）の1行（r3-verify-operator ADD-2対応）。"""

    id: uuid.UUID
    email: str
    display_name: str | None = None
    role: str
    is_suspended: bool
    suspended_at: UtcDatetime | None = None
    created_at: UtcDatetime
    case_count: int
    # 退会済み（匿名化済み）かどうかを web 側が判別できるように公開する（r10 fix）。
    # include_deleted=true で取得した行のうち、どれが退会済みかを一覧上で示すために必要。
    deleted_at: UtcDatetime | None = None


class AdminUserListResponse(BaseModel):
    items: list[AdminUserListItem]
    total: int


class UserSuspendRequest(BaseModel):
    """依頼者アカウントの停止／停止解除（admin 専用）。"""

    suspended: bool
    reason: str | None = Field(default=None, max_length=200)


class UserSuspendResponse(BaseModel):
    id: uuid.UUID
    is_suspended: bool
    suspended_at: UtcDatetime | None = None
    open_case_count: int = Field(
        default=0,
        description=(
            "停止操作時点で対象依頼者が保有する open/bidding 状態の案件数。"
            "QA未解決リスク対応: 停止のみでは案件・成約は自動的に扱いが変わらないため、"
            "運営が案件側の後続対応（キャンセル・業者への連絡等）を判断する材料として返す。"
        ),
    )


class AdminUserRoleResponse(BaseModel):
    """R3再レビュー Critical対応: 2人目以降の admin 追加/削除（promote/demote）の
    レスポンス。役割変更後の最新状態のみを返す（一覧の再取得は呼び出し元の責務）。
    """

    id: uuid.UUID
    role: str


class AdminUserDeleteResponse(BaseModel):
    """運営による依頼者アカウント強制削除（匿名化）のレスポンス。"""

    id: uuid.UUID
    detail: str


# ──────────────────────────── 業者事前申込（/business） ────────────────────────────


#: 貼り付けで紛れ込みやすい無害な不可視文字（ゼロ幅スペース・単語結合子・BOM・ソフトハイフン）は
#: 取り除き、タブは空白にしてから検証する。Web ページ・PDF・表計算からのコピーで入りやすく、
#: 拒否すると正規の申込者が理由の分からない 422 で止まり、再送で IP の回数制限まで使い切るため。
#: NUL などの制御文字・双方向制御文字・私用領域の文字は、この後の検証でこれまでどおり拒否する。
_PASTED_TEXT_TRANSLATION = str.maketrans(
    {chr(0x200B): None, chr(0x2060): None, chr(0xFEFF): None, chr(0x00AD): None, "\t": " "}
)
#: 整形する文字列の長さの上限。業者事前申込の欄の max_length（最大は message の 2000）より十分
#: 長く、これを超える値は整形せずにそのまま返して max_length の検証で 422 にする（長さに上限の
#: 無い入力に対して、検証より前に全文字を走査する処理を走らせないため）。
_PASTED_TEXT_MAX_CLEAN_LENGTH = 4096


def _clean_pasted_text(value: object, *, multiline: bool = False) -> object:
    """``_PASTED_TEXT_TRANSLATION`` を当てる（文字列以外はそのまま返し、型の検証に任せる）。

    ``multiline`` の欄は CR LF・CR を LF にそろえる（ブラウザの textarea は LF で送るが、
    手作りのリクエストや他の送信元の CR で 422 にしない）。``_PASTED_TEXT_MAX_CLEAN_LENGTH`` を
    超える値は整形しない。
    """
    if not isinstance(value, str) or len(value) > _PASTED_TEXT_MAX_CLEAN_LENGTH:
        return value
    cleaned = value.translate(_PASTED_TEXT_TRANSLATION)
    if multiline:
        cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    return cleaned


#: 振込先口座の文字列の欄と、エラー文言に使う項目名（web/src/app/business/page.tsx の表示名）。
_BANK_ACCOUNT_TEXT_FIELDS: tuple[tuple[str, str], ...] = (
    ("bank_name", "銀行名"),
    ("branch_name", "支店名"),
    ("account_number", "口座番号"),
    ("account_holder", "口座名義"),
)


class BankAccountIn(BaseModel):
    """振込先口座情報。DB保存直前に暗号化する（平文はDB・ログに残さない）。"""

    bank_name: str = Field(max_length=100)
    branch_name: str = Field(max_length=100)
    account_type: Literal["ordinary", "checking"]
    account_number: str = Field(max_length=20)
    account_holder: str = Field(max_length=100)

    @model_validator(mode="before")
    @classmethod
    def _clean_pasted_text_fields(cls, data: object) -> object:
        """貼り付けで紛れ込む無害な不可視文字を、長さ等の検証より前に取り除く。"""
        if not isinstance(data, dict):
            return data
        text_fields = {name for name, _label in _BANK_ACCOUNT_TEXT_FIELDS}
        return {
            key: _clean_pasted_text(value) if key in text_fields else value
            for key, value in data.items()
        }

    @model_validator(mode="after")
    def _reject_control_chars(self) -> BankAccountIn:
        """制御文字（NUL・双方向制御など）を拒否する（管理画面の口座表示の偽装を防ぐ）。"""
        for field_name, label in _BANK_ACCOUNT_TEXT_FIELDS:
            _reject_control_chars(getattr(self, field_name), field_label=label)
        return self


#: 業者事前申込の1行の入力欄と、エラー文言に使う項目名（web/src/app/business/page.tsx の表示名）。
_OPERATOR_APPLICATION_SINGLE_LINE_FIELDS: tuple[tuple[str, str], ...] = (
    ("company_name", "会社名・屋号"),
    ("representative_name", "代表者名"),
    ("registered_address", "所在地"),
    ("contact_name", "担当者名"),
    ("phone", "電話番号"),
    ("service_area", "主な対応エリア"),
    ("categories", "得意なカテゴリ"),
    ("license_number", "古物商許可番号"),
    ("invoice_number", "インボイス制度登録番号"),
)


class OperatorApplicationCreateRequest(BaseModel):
    company_name: str = Field(min_length=1, max_length=255)
    representative_name: str = Field(min_length=1, max_length=255)
    registered_address: str = Field(min_length=1, max_length=512)
    contact_name: str = Field(min_length=1, max_length=255)
    email: EmailStr
    phone: str = Field(min_length=1, max_length=32)
    business_type: Literal["corp", "sole"]
    service_area: str = Field(max_length=32)
    categories: str | None = Field(default=None, max_length=255)
    message: str | None = Field(default=None, max_length=2000)
    license_number: str = Field(min_length=5, max_length=128)
    invoice_number: str | None = Field(default=None, max_length=20)
    bank_account: BankAccountIn
    agreed: bool = Field(description="利用規約・プライバシーポリシーへの同意")

    @model_validator(mode="before")
    @classmethod
    def _clean_pasted_text_fields(cls, data: object) -> object:
        """貼り付けで紛れ込む無害な不可視文字を、長さ等の検証より前に取り除く。

        取り除いた結果が空になる必須の欄は、続く min_length の検証で 422 になる。
        """
        if not isinstance(data, dict):
            return data
        single_line_fields = {name for name, _label in _OPERATOR_APPLICATION_SINGLE_LINE_FIELDS}
        cleaned: dict[object, object] = {}
        for key, value in data.items():
            if key in single_line_fields:
                cleaned[key] = _clean_pasted_text(value)
            elif key == "message":
                cleaned[key] = _clean_pasted_text(value, multiline=True)
            else:
                cleaned[key] = value
        return cleaned

    @model_validator(mode="after")
    def _reject_control_chars(self) -> OperatorApplicationCreateRequest:
        """制御文字を 422 で拒否する（security review 2026-09-27 H-1）。

        NUL（U+0000）は PostgreSQL の text 列に保存できず commit が失敗して 500 になる。
        （NUL は全リクエスト共通の app.api.request_char_guard が先に落とす。ここは残りの
        制御文字も含めた欄単位の検証。）
        無認証で確実に 500 を起こせると、5xx の急増検知（app.core.alert_middleware）が
        運営アラート（Brevo 経由のメールを含む）を繰り返し送り、メール送信枠を枯らせる。
        あわせて改行によるログ行の偽装と、双方向制御文字による管理画面の表示偽装も防ぐ。
        1行の入力欄は改行も拒否し、複数行の「ご質問・備考」（message）だけ改行を許す
        （お問い合わせ /contact と同じ判定）。
        """
        for field_name, label in _OPERATOR_APPLICATION_SINGLE_LINE_FIELDS:
            value = getattr(self, field_name)
            if value is not None:
                _reject_control_chars(value, field_label=label)
        if self.message is not None:
            _reject_non_newline_control_chars(self.message, field_label="ご質問・備考")
        return self


class OperatorApplicationCreateResponse(BaseModel):
    application_id: uuid.UUID
    status: str


class BankAccountMaskedOut(BaseModel):
    """admin一覧・詳細用。口座番号は下4桁マスクのみ含める。"""

    bank_name: str
    branch_name: str
    # L1対応: 申込時の入力（BankAccountIn.account_type）と同じ Literal にし、
    # web の型（TS Literal）と契約を一致させる（QA r4-review L1）。
    account_type: Literal["ordinary", "checking"]
    account_number_masked: str
    account_holder: str


class OperatorApplicationOut(BaseModel):
    """admin一覧・詳細用。口座情報は下4桁マスクのみ含める。"""

    id: uuid.UUID
    status: str
    company_name: str
    representative_name: str
    registered_address: str
    contact_name: str
    contact_email: str
    contact_phone: str
    license_number: str
    business_type: str | None
    service_area: str | None
    categories: str | None
    message: str | None
    invoice_number: str | None
    bank_account: BankAccountMaskedOut | None
    agreed_terms_version: str | None
    agreed_at: UtcDatetime | None
    reviewed_by: uuid.UUID | None
    reviewed_at: UtcDatetime | None
    reject_reason: str | None
    operator_id: uuid.UUID | None
    created_at: UtcDatetime


class OperatorApplicationListResponse(BaseModel):
    """M4対応: GET /admin/operator-applications の一覧応答（items + total）。

    admin_list_cases/admin_list_transactions/admin_list_users と同型の契約にし、
    web 側のページング・件数表示を一覧APIごとに作り分けずに済むようにする。
    """

    items: list[OperatorApplicationOut]
    total: int


class OperatorApplicationBankAccountRevealOut(BaseModel):
    """admin向け: 口座情報の全桁復号結果。アクセスは呼び出し元でログに記録すること。"""

    bank_name: str
    branch_name: str
    account_type: Literal["ordinary", "checking"]
    account_number: str
    account_holder: str


class OperatorApplicationRejectRequest(BaseModel):
    reject_reason: str = Field(min_length=1, max_length=500)


class OperatorApplicationApproveResponse(BaseModel):
    application: OperatorApplicationOut
    invite_code: str


# ──────────────────────────── チャット ────────────────────────────


class MessageCreateRequest(BaseModel):
    body: str = Field(min_length=1, max_length=2000)

    @field_validator("body")
    @classmethod
    def _validate_display_text(cls, v: str) -> str:
        """相手に表示されるチャット本文。制御文字・双方向制御文字を拒否する（黙って除去しない）。"""
        return reject_disallowed_display_chars(v, field_label="メッセージ")


class MessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    sender_type: str
    body: str
    kind: str
    meta: dict | None
    created_at: UtcDatetime
    mine: bool = False


# ──────────────────────────── 日程調整 ────────────────────────────

# transactions.visit_time_slot 列が String(32) のため、確定できる文字列の上限は32文字。
# 従来は候補提示（slots）を64文字・確定（visit_time_slot）を32文字と別上限にしており、
# 33〜64文字の候補は業者が提示できても、依頼者が確定しようとすると
# ScheduleConfirmRequest.visit_time_slot の上限（32字）を超えて422になる
# 不整合があった（DB自体に書き込みが届くわけではなく、この Pydantic 側の
# max_length で弾かれる）。候補提示の上限もこの値に揃える
# （2026-09-25 セキュリティレビュー Low 対応）。
VISIT_TIME_SLOT_MAX_LENGTH = 32

# 日程調整ページ（/schedule）から確定できる固定5択。
# 単一の出所は services/visit_schedule.py の FIXED_VISIT_TIME_SLOTS で、
# web/src/lib/visit-slots.ts の VISIT_TIME_SLOTS の value と1文字違わず一致させること
# （tests/test_schedule_input_validation.py が web 側の定義を読んで照合する）。
# ここがずれると、日程調整ページ（固定5択）からの確定が confirm_schedule で 422 になる。
SCHEDULE_FIXED_TIME_SLOTS: frozenset[str] = frozenset(FIXED_VISIT_TIME_SLOTS)

#: 拒否する Unicode 双方向クラス（日程検証レビュー SEC-L2）。R（右から左に書く文字。
#: ヘブライ文字等）/ AL（アラビア文字）/ AN（アラビア・インド数字）。
#: Cf の双方向制御文字（U+202E RLO 等）を拒否しても、これらの文字自体が持つ
#: 双方向性だけで見た目の桁順を変えられる。例えば「1」と「2月3日」の間に
#: U+05F3（ヘブライ文字の区切り記号。双方向クラス R）を挟んだ「1{U+05F3}2月3日」は、
#: 論理順（実際に格納・照合される文字順）では「1」→U+05F3→「2月3日」だが、
#: 双方向レンダリング規則により画面上は桁が入れ替わって見えることがある。
#: _slot_month_days は論理順の文字列に対して正規表現で「2月3日」を拾うため、
#: 業者・依頼者の画面に見えている見た目の日付と、実際に照合・確定される日付が
#: ずれかねない。確定時間帯（ScheduleProposeRequest は構造化済みのため対象外。
#: ScheduleConfirmRequest.visit_time_slot）にのみ適用し、右から左の文字を書く
#: 正当な用途がありうる note・お問い合わせ本文等の自由記述欄には適用しない。
_REJECTED_BIDI_CLASSES = {"R", "AL", "AN"}


def _reject_rtl_chars(value: str, *, field_label: str) -> str:
    """双方向クラスが右から左（_REJECTED_BIDI_CLASSES = R/AL/AN）の文字を拒否する。

    日程検証レビュー SEC-L2（2026-09-26）対応。詳細は
    ``_REJECTED_BIDI_CLASSES`` のコメント参照。
    """
    for ch in value:
        if unicodedata.bidirectional(ch) in _REJECTED_BIDI_CLASSES:
            raise ValueError(
                f"{field_label}に右から左に書く文字（アラビア文字・ヘブライ文字等）は使えません。"
            )
    return value


class ScheduleCandidateIn(BaseModel):
    """業者が提示する候補1件（日程構造化 DESIGN §13.1・§13.3）。

    表示（「2026年10月1日（木）9:00〜12:00」）はサーバーだけが作るため、ここでは
    日付と開始・終了の時刻だけを受け取る。start/end はキーを省略できない（時間指定なしは
    両方 null を明示する）。日付の範囲・当日の終わった枠・重複は日本時間の「今」で判定する
    必要があるため propose_schedule で検査する（画面に出せる文字列の detail で返すため）。
    """

    # 余分なキー（旧画面の label 等）を黙って捨てず 422 にする（security review L-3 と同じ理由）。
    model_config = ConfigDict(extra="forbid")

    date: date
    start: str | None
    end: str | None

    @field_validator("date", mode="before")
    @classmethod
    def _validate_date(cls, v: object) -> date:
        """"YYYY-MM-DD" の文字列に限る（数値の UNIX 時刻や日時の文字列を日付として通さない）。"""
        return parse_iso_date(v)

    @model_validator(mode="after")
    def _validate_time_window(self) -> ScheduleCandidateIn:
        """時刻の規則（両方 null か、6:00〜22:00・30分刻み・1時間以上）を満たすこと。"""
        validate_time_window(self.start, self.end)
        return self


class ScheduleProposeRequest(BaseModel):
    """候補日の提示（日程構造化 DESIGN §13.3）。最上位の未知のキーは無視する（既定の extra）。

    candidates が無い・null（開いたままの旧タブが送る {"slots": [...]}）は None になり、
    propose_schedule が認可・状態の判定の後で 422 schedule_client_outdated を返す
    （Pydantic の配列形式の 422 は旧画面で汎用文言になり、再読み込みを案内できないため）。
    """

    candidates: (
        Annotated[
            list[ScheduleCandidateIn],
            Field(min_length=1, max_length=MAX_SCHEDULE_CANDIDATES),
        ]
        | None
    ) = None


class ScheduleAcceptRequest(BaseModel):
    """業者の提示から候補を選んで確定する（日程構造化 DESIGN §2.2・§13.3）。"""

    model_config = ConfigDict(extra="forbid")

    # StrictInt: true や "1"・1.0 を添字として通さない。
    candidate_index: StrictInt = Field(ge=0, le=MAX_SCHEDULE_CANDIDATES - 1)


class ScheduleConfirmRequest(BaseModel):
    """日程調整ページ（/schedule）からの確定（日程構造化 DESIGN §13.3）。

    visit_date の範囲・visit_time_slot の固定5種・当日の終わった枠・運営による代理の
    ひとことは confirm_schedule で判定する（日本時間の「今日」で判定し、画面に出せる
    文字列または dict の detail で返すため。以前ここにあった date.today() の検査は
    サーバーの時計の暦（UTC）で判定しており、日本の 0:00〜9:00 に1日ずれていた）。
    """

    visit_date: date
    visit_time_slot: str = Field(min_length=1, max_length=VISIT_TIME_SLOT_MAX_LENGTH)
    note: str | None = Field(default=None, max_length=500)

    @field_validator("note")
    @classmethod
    def _validate_note(cls, v: str | None) -> str | None:
        """/schedule の textarea 由来のため改行だけを許し、ほかの制御文字を拒否する
        （双方向制御文字等で業者のチャット上の見た目を偽装させない）。"""
        if v is None:
            return v
        return _reject_non_newline_control_chars(v, field_label="業者へのひとこと")

    @field_validator("visit_time_slot")
    @classmethod
    def _validate_visit_time_slot(cls, v: str) -> str:
        """双方向制御文字・右から左に書く文字等で任意の見た目を業者画面に作らせない。

        2026-09-25 セキュリティレビュー（Low）対応。時間帯は1行表示のため
        改行も拒否する（_reject_non_newline_control_chars と異なり
        allow_newline=False のまま呼ぶ）。右から左の文字（R/AL/AN）も
        見た目の桁順を変えうるため拒否する（日程検証レビュー SEC-L2、詳細は
        _REJECTED_BIDI_CLASSES 参照）。
        """
        v = _reject_control_chars(v, field_label="訪問時間帯")
        return _reject_rtl_chars(v, field_label="訪問時間帯")


# ──────────────────────────── 業者プロフィール ────────────────────────────


class OperatorProfileOut(BaseModel):
    """自社プロフィール取得（審査確定項目 + 編集可能項目の統合）。"""

    operator_id: uuid.UUID
    company_name: str
    license_number: str | None
    verified_at: UtcDatetime | None
    vendor_status: str
    areas: list[str] = []
    categories: list[str] = []
    strong_categories: list[str] = []
    staff_count: int | None = None
    business_hours: str | None = None
    intro_message: str | None = None
    # is_public / show_stats / show_reviews は撤去（口コミ・評価は常時公開。DB列は残置）。
    show_message: bool = True
    accept_unsellable: bool = False
    review_count: int = 0
    # 評価の内訳（よかった／伸びしろ）。常に review_count = good_count + improve_count。
    good_count: int = 0
    improve_count: int = 0
    # 許可証画像のアップロード有無・時刻（BLOB本体は含めない）。
    license_image_uploaded_at: UtcDatetime | None = None


#: OperatorProfileUpdateRequest の表示用自由記述欄 → 項目名（field_validator 側で
#: info.field_name から引く。クラス内に "_" 付きで定義すると Pydantic の private
#: attribute 扱いになり model に混入してしまうため、モジュールレベルに置く）。
_OPERATOR_PROFILE_TEXT_FIELD_LABELS: dict[str, str] = {
    "intro_message": "業者からのメッセージ",
    "business_hours": "対応時間",
}


class OperatorProfileUpdateRequest(BaseModel):
    """編集可能項目のみ受け付ける。審査確定項目（会社名・許可番号等）は含めない。"""

    areas: list[str] = Field(default_factory=list, max_length=50)
    categories: list[str] = Field(default_factory=list, max_length=50)
    strong_categories: list[str] = Field(default_factory=list, max_length=50)
    staff_count: int | None = Field(default=None, ge=0, le=100_000)
    business_hours: str | None = Field(default=None, max_length=255)
    intro_message: str | None = Field(default=None, max_length=500)
    show_message: bool = True
    accept_unsellable: bool = False

    @field_validator("areas", "categories", "strong_categories")
    @classmethod
    def _validate_list_items(cls, v: list[str]) -> list[str]:
        """公開一覧に無認証で載る項目のため、要素ごとに長さと連絡先/URL 混入を検査する
        （security review M-3 対応。intro_message と同じガード）。"""
        cleaned: list[str] = []
        for item in v:
            text = normalize_and_strip_control_chars(item)
            if not text:
                continue
            if len(text) > 32:
                raise ValueError("エリア・カテゴリは1件あたり32文字以内で指定してください。")
            if contains_contact_info(text):
                raise ValueError("エリア・カテゴリに電話番号・メールアドレス・URLは記載できません。")
            cleaned.append(text)
        return cleaned

    @field_validator(*_OPERATOR_PROFILE_TEXT_FIELD_LABELS)
    @classmethod
    def _validate_display_text(cls, v: str | None, info: ValidationInfo) -> str | None:
        """依頼者に表示される自己紹介文・対応時間。制御文字・双方向制御文字を拒否する。"""
        label = _OPERATOR_PROFILE_TEXT_FIELD_LABELS[info.field_name]
        return reject_disallowed_display_chars(v, field_label=label)


class OperatorPublicProfileOut(BaseModel):
    """公開プロフィール（/vendors/{operator_id}）。評価・口コミは常時公開。"""

    operator_id: uuid.UUID
    company_name: str
    verified_at: UtcDatetime | None
    # 運営承認済み（vendor_status == "active"）。公開画面の「古物商許可済」バッジはこれを根拠にする
    # （verified_at は古い手動承認フィールドで、過去の招待コード即 active 登録の業者には付いていないため）。
    is_approved: bool = False
    areas: list[str] = []
    categories: list[str] = []
    strong_categories: list[str] = []
    staff_count: int | None = None
    business_hours: str | None = None
    intro_message: str | None = None
    accept_unsellable: bool = False
    review_count: int = 0
    good_count: int = 0
    improve_count: int = 0
    reviews: list[PublicReviewOut] = []


class OperatorPublicListItemOut(BaseModel):
    """業者一覧（GET /vendors）の1行。承認済み・停止中でない業者のみ。"""

    operator_id: uuid.UUID
    company_name: str
    is_approved: bool = True
    areas: list[str] = []
    strong_categories: list[str] = []
    accept_unsellable: bool = False
    review_count: int = 0
    good_count: int = 0
    improve_count: int = 0
    latest_review_comment: str | None = None


# ──────────────────────────── お問い合わせ ────────────────────────────

# web/src/app/contact/page.tsx の <select name="category"> の value 属性と1対1で
# 一致させる（security review M-1対応。以前は任意文字列を許容しており、通知メール
# Subject への CR/LF・Unicode双方向制御文字（U+202E 等）混入を防げなかった）。
ContactCategory = Literal[
    "service", "pricing", "area", "privacy", "trouble", "partner", "press", "other"
]


#: 制御文字として拒否する Unicode カテゴリ（security review N-9対応）。
#: Cc（C0/C1制御文字）/Cf（書式文字。双方向制御 U+202A-202E・U+2066-2069、
#: ゼロ幅文字 U+200B 等を含む）/Co（私用領域）/Cs（サロゲート）に限定する。
#: Cn（未割り当て）はここから除外する: 実行環境の Python（unicodedata）が
#: 束ねる Unicode バージョンより新しく割り当てられた文字（絵文字の新規追加等）は
#: 手元では Cn と判定されてしまい、危険性が無いのに正当な入力を拒否してしまう
#: （偽陽性）ため。危険性があるのは「割り当てられていないから」ではなく
#: 「制御・書式・私用・サロゲートとして解釈されるから」であり、Cn自体は
#: レンダリング上ただの不可視/未対応文字（豆腐表示）に留まり、CR/LF injection・
#: 双方向制御によるなりすまし表示・ゼロ幅による不可視文字混入のような
#: 実害を持たない。
_REJECTED_CONTROL_CATEGORIES = {"Cc", "Cf", "Co", "Cs"}

#: 改行を許可しないフィールドで追加拒否する Unicode カテゴリ（日程検証レビュー SEC-L3）。
#: Zl（U+2028 LINE SEPARATOR）/ Zp（U+2029 PARAGRAPH SEPARATOR）はどちらも
#: レンダリング上「改行」と同じ行送り効果を持つ書式文字でない空白文字だが、
#: Unicode カテゴリは Cc/Cf のどちらでもないため _REJECTED_CONTROL_CATEGORIES
#: だけでは拾えていなかった。改行そのもの（"\n"）を許可するフィールド
#: （note・お問い合わせ本文等）ではこれらの要否は本対応の対象外のため、
#: allow_newline=False の場合にのみ追加で拒否する。
_REJECTED_LINE_BREAK_CATEGORIES = {"Zl", "Zp"}


def _reject_control_chars(
    value: str, *, field_label: str, allow_newline: bool = False
) -> str:
    """制御文字・Unicode双方向制御文字・ゼロ幅文字を拒否する（改行の可否は呼び出し元が選ぶ）。

    security review M-1対応の判定基準（_REJECTED_CONTROL_CATEGORIES）を、改行を
    許可しないフィールド（日程調整の候補日・訪問時間帯等。2026-09-25 セキュリティ
    レビュー Low 対応）にも共有するための共通実装。``_reject_non_newline_control_chars``
    （複数行の問い合わせ本文向け）は本関数の薄いラッパーとして維持する。
    改行を許可しない場合（allow_newline=False）は、Unicode の行区切り・段落区切り
    （_REJECTED_LINE_BREAK_CATEGORIES = Zl/Zp。U+2028・U+2029）も同じ文言で
    拒否する（日程検証レビュー SEC-L3: 改行を許さない項目のはずが、これらの
    文字で見た目上の改行を作れてしまっていた）。
    """
    for ch in value:
        if allow_newline and ch == "\n":
            continue
        category = unicodedata.category(ch)
        if category in _REJECTED_CONTROL_CATEGORIES:
            raise ValueError(f"{field_label}に制御文字を含めることはできません。")
        if not allow_newline and category in _REJECTED_LINE_BREAK_CATEGORIES:
            raise ValueError(f"{field_label}に制御文字を含めることはできません。")
    return value


def _reject_non_newline_control_chars(value: str, *, field_label: str) -> str:
    """改行（``\\n``）以外の制御文字・Unicode双方向制御文字・ゼロ幅文字を拒否する。

    security review M-1対応。Unicode カテゴリ Cc/Cf/Co/Cs
    （_REJECTED_CONTROL_CATEGORIES）は C0/C1制御文字・書式文字
    （U+202A-202E の LRE/RLE/PDF/LRO/RLO、U+2066-2069 の LRI/RLI/FSI/PDI
    双方向制御・U+200B等のゼロ幅文字を含む）を捕捉する（``app.services.text_sanitize``
    と同じ判定基準だが、あちらは無害化のため改行ごと除去する仕様のため、
    複数行の問い合わせ本文（``message``）向けに改行のみ許可する別実装として持つ）。
    N-9対応: Cn（未割り当て）は誤検知源のため対象外にする（詳細は
    ``_REJECTED_CONTROL_CATEGORIES`` のコメント参照）。
    """
    return _reject_control_chars(value, field_label=field_label, allow_newline=True)


class ContactCreateRequest(BaseModel):
    """/contact フォームからの送信内容（認証不要）。"""

    name: str = Field(min_length=1, max_length=100)
    email: EmailStr
    category: ContactCategory
    message: str = Field(min_length=1, max_length=4000)

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        return _reject_non_newline_control_chars(value, field_label="お名前")

    @field_validator("message")
    @classmethod
    def _validate_message(cls, value: str) -> str:
        return _reject_non_newline_control_chars(value, field_label="お問い合わせ内容")


class ContactCreateResponse(BaseModel):
    ok: bool = True


class AdminContactListItem(BaseModel):
    """GET /admin/contacts の1件（r10 O-M6）。

    問い合わせ本文は運営が読むためのものであり、admin 認証済みの応答にのみ含める
    （PII を含みうるためログには一切書かない。admin.py の監査ログ方針を踏襲）。
    """

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    email: str
    category: str
    message: str
    created_at: UtcDatetime
    handled_at: UtcDatetime | None
    handled_by_admin_id: uuid.UUID | None


class AdminContactListResponse(BaseModel):
    items: list[AdminContactListItem]
    total: int


class AdminContactHandleResponse(BaseModel):
    """PATCH /admin/contacts/{id}/handle の応答（対応済みの確定時刻のみ返す）。"""

    id: uuid.UUID
    handled_at: UtcDatetime


class AdminReviewListItem(BaseModel):
    """GET /admin/reviews の1件（運営の口コミ管理・2026-09-25）。

    本文は全文（公開画面の抜粋ではなく運営の判断材料）。依頼者のメール等の個人情報は含めない。
    ``hidden_by_admin_id`` は「今削除（非表示）にしている運営」だけ（元に戻すと NULL。履歴は操作ログ）。
    hidden_reason・hidden_by_admin_id は admin 認証済みのこの応答にだけ載せ、ReviewOut・
    PublicReviewOut（当事者・公開向け）には出さない（運営個人を当事者に開示しない）。
    業者は Bid・Operator の外部結合で引くため、業者が退会（匿名化）しても行は出る
    （operator_id・company_name は型の上では NULL 可）。
    """

    id: uuid.UUID
    transaction_id: uuid.UUID
    reviewer_type: str  # 'user'（依頼者→業者）| 'operator'（業者→依頼者）
    verdict: ReviewVerdict
    comment: str | None
    created_at: UtcDatetime
    hidden_at: UtcDatetime | None
    hidden_reason: str | None
    hidden_by_admin_id: uuid.UUID | None
    operator_id: uuid.UUID | None
    company_name: str | None


class AdminReviewListCounts(BaseModel):
    """GET /admin/reviews の ``counts``（絞込に関わらない全件の内訳。OperatorListCounts と同じ契約）。"""

    all: int
    visible: int
    hidden: int


class AdminReviewListResponse(BaseModel):
    """GET /admin/reviews の一覧応答（items + 絞込後の total + 全件内訳の counts）。"""

    items: list[AdminReviewListItem]
    total: int
    counts: AdminReviewListCounts


# 前方参照の解決
CaseMaskedOut.model_rebuild()
TransactionDetailOut.model_rebuild()


class AdminActivityItem(BaseModel):
    """GET /admin/activity の1件（運営が行った操作の履歴・pdca admin H-5）。

    個人情報は載せない（運営のメールはマスク・対象は種別と ID・理由などの自由記述は含めない）。
    """

    at: UtcDatetime
    action: str
    action_label: str
    admin_id: uuid.UUID | None = None
    admin_email_masked: str | None = None
    target_type: str
    target_id: uuid.UUID | None = None


class AdminActivityResponse(BaseModel):
    """``next_before`` を次回の ``before`` に渡すと続きを取れる（無ければ末尾）。"""

    items: list[AdminActivityItem]
    next_before: UtcDatetime | None = None

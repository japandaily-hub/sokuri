"""アプリケーション設定の集約（pydantic-settings、ハンドオフ §5 の config.py 規約）。

注: ハンドオフ §5 は config.py が既存実装済みとしている。既存コードが提供され次第、
本モジュールと統合すること（現時点では既存コードはワークスペース未配置）。
"""

from __future__ import annotations

import logging
from functools import lru_cache

from pydantic import Field, SecretStr, ValidationInfo, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)


class Settings(BaseSettings):
    """環境変数 / .env から読み込むアプリ全体設定。"""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        populate_by_name=True,
    )

    # PostgreSQL 接続 URL（asyncpg ドライバ）
    database_url: str = "postgresql+asyncpg://assetwise:assetwise@localhost:5432/assetwise"
    # Google AI Studio API キー（Gemini Vision 用）
    google_api_key: str = ""
    # Gemini Vision 解析に使うモデルID。以前は vision.py にハードコードしていたが、
    # Google側のモデル廃止（例: gemini-2.5-flash が"new usersに提供終了"となり
    # 案件作成のAI解析が本番で全件フォールバックに落ちていた実障害）が定期的に
    # 起こるため、コード変更・再デプロイ無しで環境変数のみで切り替えられるように
    # 設定化する。既定値は2026-09-01時点でGoogle自身が移行先として案内し、かつ
    # 実APIコールで動作確認済みの安定版（gemini-3.6-flash）。
    gemini_model: str = "gemini-3.6-flash"
    # プロセス全体で共有する Gemini 呼び出しの同時実行数上限（環境変数
    # GEMINI_MAX_CONCURRENT_CALLS）。既存の asyncio.Semaphore(3)（summary.py の
    # _MAX_CONCURRENT_ITEM_ANALYSIS）は1リクエスト内のローカル変数に過ぎず、
    # 複数ユーザーが同時アクセスした場合の「プロセス全体での」Gemini同時呼び出し
    # 数には上限が無い（無料枠のレート制限に一気に到達しうる）。本設定は
    # vision.py 側のモジュールレベル Semaphore の生成元として使用し、
    # analyze.py 経由・summary.py 経由の両方の呼び出しを同一の上限で束ねる。
    # Render Free（単一 uvicorn ワーカー）を前提に、体感速度と輻輳回避の
    # バランスから既定値 4 とする。
    gemini_max_concurrent_calls: int = 4
    # Gemini 呼び出しが 429（レート制限）/5xx（サーバ側一時障害）を返した場合の
    # リトライ回数上限（環境変数 GEMINI_MAX_RETRIES）。400 系の恒久的クライアント
    # エラー（不正な画像形式等）はリトライしても回復しないため対象外（vision.py
    # 側で code により振り分ける）。既定値 2 は「合計最大3回試行（初回+2回）」で
    # 一時的な輻輳を吸収しつつ、ユーザー待機時間が際限なく伸びないバランス。
    gemini_max_retries: int = 2
    # SQLAlchemy のクエリエコー
    sql_echo: bool = False
    # ── DB コネクションプール（db/session.py）────────────────────────
    # SQLAlchemy 既定（pool_size=5 / max_overflow=10 / pool_timeout=30）の max_overflow は
    # Render 無料 PostgreSQL の接続上限（同時接続が少ない）に対して過大なため、明示値に
    # 固定する（r6 ADD-1）。案件作成の AI 解析は BackgroundTasks 化（cases.py）済みで、
    # かつ r7 H-1 で Gemini 呼び出し中は接続を1本も借りない3段構成にしたため、1 本の
    # コネクションを長時間占有する経路は無い（この前提は
    # tests/test_case_ai_background.py::test_no_db_session_is_open_during_ai_analysis
    # が担保する）。
    # pool_timeout は 30 秒（SQLAlchemy 既定）へ戻した（r7 H-1）: 10 秒では瞬間的な
    # バーストで待てば取れたはずの接続まで 500 に倒れ、失敗が早くなるだけで可用性は
    # 上がらなかった。長時間占有の根本原因を取り除いたため待ちに戻す。
    db_pool_size: int = 5
    db_max_overflow: int = 5
    db_pool_timeout: int = 30

    # ── カタヅケ: 認証 / ストレージ / メール ──────────────────────────
    # JWT 署名鍵（本番では必ず環境変数 JWT_SECRET で上書きする）
    jwt_secret: str = "dev-secret-change-me"
    # JWT 有効期限（分）。デフォルト 7 日。
    jwt_expire_minutes: int = 60 * 24 * 7
    # 管理者ロールで登録される email（カンマ区切り）。signup 時に role='admin' を付与。
    admin_emails_raw: str = Field(default="", alias="ADMIN_EMAILS")
    # 写真ファイルの保存ディレクトリ（Render Free はエフェメラル。βでは許容）。
    # R2 が有効なら未使用（R2未設定時のフォールバック保存先。ここに落ちている
    # ＝写真が消える状態。/health の storage が "local" ならこのモード）。
    storage_dir: str = "./uploads_storage"
    # ── 案件写真ストレージ（Cloudflare R2 移行） ──────────────────────
    # "auto": r2_configured なら r2、そうでなければ local に自動フォールバック。
    # "local"/"r2": 明示指定（r2 を指定して未設定だと起動後の呼び出し時に失敗する）。
    storage_backend: str = Field(default="auto", alias="STORAGE_BACKEND")
    # R2 からの同時 GET 数上限（プロセス全体で共有するセマフォの初期値）。
    storage_max_concurrent_reads: int = Field(default=8, alias="STORAGE_MAX_CONCURRENT_READS")
    # Cloudflare R2 認証情報。すべて未設定なら resolved_storage_backend は
    # "auto" 時に自動的に "local" へフォールバックする（r2_configured 参照）。
    r2_account_id: str = Field(default="", alias="R2_ACCOUNT_ID")
    r2_access_key_id: str = Field(default="", alias="R2_ACCESS_KEY_ID")
    r2_secret_access_key: SecretStr = Field(default=SecretStr(""), alias="R2_SECRET_ACCESS_KEY")
    r2_bucket: str = Field(default="", alias="R2_BUCKET")
    # 省略時は account_id から組み立てる（https://{account_id}.r2.cloudflarestorage.com）。
    r2_endpoint_url: str = Field(default="", alias="R2_ENDPOINT_URL")
    r2_key_prefix: str = Field(default="case-photos/", alias="R2_KEY_PREFIX")
    r2_connect_timeout_seconds: int = Field(default=3, alias="R2_CONNECT_TIMEOUT_SECONDS")
    r2_read_timeout_seconds: int = Field(default=10, alias="R2_READ_TIMEOUT_SECONDS")
    r2_max_attempts: int = Field(default=3, alias="R2_MAX_ATTEMPTS")
    # Brevo（メール通知）。未設定時は送信をスキップする。
    brevo_api_key: str = ""
    mail_from: str = "noreply@katadzuke.jp"
    mail_from_name: str = "カタヅケ"
    # フロントエンドの基点 URL（メール内リンク用）
    frontend_base_url: str = "http://localhost:3000"
    # 機微データ（振込先口座情報等）の対称鍵暗号化キー（Fernet, urlsafe base64 32byte）。
    # 未設定時は app.core.crypto の呼び出し時にエラーで落ちる（鍵欠如を握りつぶさない）。
    app_encryption_key: str = ""
    # LINE Messaging API のチャネルアクセストークン（Push通知送信用）。未設定時は送信をスキップする。
    line_channel_access_token: str = ""

    # ── 運営向けアラート（services/alerts.py）。顧客向け通知とは宛先・アカウントを分離する ──
    # 送信先メール（カンマ区切り・運営の監視用メールボックス）。未設定ならメール送信しない。
    alert_emails_raw: str = Field(default="", alias="ALERT_EMAILS")
    # 差出人（未設定なら mail_from を流用。差出人名は常に「カタヅケ監視」）
    alert_mail_from: str = ""
    # 運営向け LINE 公式アカウント（顧客向けとは別チャネル）のトークンと、通知先の LINE ユーザーID（カンマ区切り）
    alert_line_channel_access_token: str = ""
    alert_line_user_ids_raw: str = Field(default="", alias="ALERT_LINE_USER_IDS")
    # Slack / Discord の Incoming Webhook URL（任意）
    alert_webhook_url: str = ""
    # 同一 key のアラート再送抑制（秒）
    alert_cooldown_seconds: int = 600
    # 5xx バースト検知: 直近 window 秒間に threshold 件以上でアラート
    alert_5xx_threshold: int = 5
    alert_5xx_window_seconds: int = 300
    # ── リマインド定期処理（services/reminders.py・main.py の lifespan ループ）──
    # 訪問日超過 / 入札ゼロ放置の通知を1時間毎に流す背景ループの ON/OFF（REMINDERS_ENABLED）。
    # 既定 true。障害時に「通知だけ止める」手段を残すためのキルスイッチで、false でも
    # POST /admin/jobs/reminders による手動実行は可能なままにしてある。
    reminders_enabled: bool = True
    # 背景ループの実行間隔（秒・REMINDER_INTERVAL_SECONDS）。既定 3600（1時間）。
    # リマインドの粒度は「日」単位のため、間隔を短くしても送信量は増えない
    # （送信済みマーカー overdue_reminded_at / no_bid_reminded_at で冪等）。
    reminder_interval_seconds: int = 3600
    # LINE Login チャネル ID（フロントの LINE_CLIENT_ID と同一値）。
    # /auth/line/exchange でアクセストークンの発行元チャネルを検証（audience 検証）するために使用する。
    # 未設定時は LINE ログイン機能自体を未構成とみなし 503 を返す（セキュリティ上、検証をスキップしない）。
    line_client_id: str = ""
    # 診断情報の閲覧トークン（X-Diag-Token ヘッダ推奨・?token= も可）。対象は
    # /readyz のマイグレーション失敗ログ末尾と /api/v1/_diag/client-ip。
    # 未設定なら誰にも見せない（_diag は 404、/readyz は例外の型などの要約だけを返す）。
    diag_token: str = ""
    # 運営ジョブ（/admin/jobs/*）を GitHub Actions 等の機械実行から叩くための共有トークン
    # （ヘッダ ``X-Ops-Token``）。未設定時はヘッダ経路が無効で、従来どおり管理者 JWT のみ。
    # 対象は冪等な定期処理だけで、一覧閲覧や個別操作の管理 API には適用しない（自動運用・r13）。
    ops_job_token: str = ""
    # メール到達確認などで運営自身が公開フォームへ送る「プローブ」の差出人メール。
    # /admin/jobs/contacts/handle-probes がこのアドレスからの未対応問い合わせを
    # 機械的に対応済みへ倒す。未設定なら何もしない（誤って実顧客を対応済みにしない）。
    ops_probe_contact_email: str = ""
    # CORS で許可するオリジン（カンマ区切り）。未設定時は frontend_base_url とローカル開発用ポートを許可する。
    allowed_origins_raw: str = Field(default="", alias="ALLOWED_ORIGINS")
    # 実行環境（"development" | "production"）。本番起動時の fail-open ガードに使用する。
    app_env: str = Field(default="development", alias="APP_ENV")
    # Render Blueprint がデプロイ時に自動注入するコミットSHA（フル40桁）。
    # /health の commit フィールド（先頭7桁に短縮）に使用し、「デプロイした」を
    # GUIクリックでなくレスポンスの値そのもので機械的に検証できるようにする。
    # ローカル開発等、Render 環境変数が存在しない場合は None。
    render_git_commit: str | None = None

    # ── 認証系レート制限（総当たり・列挙対策） ────────────────────────
    # 緊急無効化スイッチ。障害時（IP解決ミス等）は "false" にして再起動のみで
    # ロールバック相当の復旧ができるようにする（本番既定は True＝セキュア・バイ・デフォルト）。
    rate_limit_enabled: bool = True
    # X-Forwarded-For の右から何番目を信頼するか。0 は「XFFを信頼せず
    # request.client.host を使う」を意味する。過大にすると偽装可能、過小にすると
    # 全ユーザーが同一IP扱いになり全断する。本番デプロイ後、および CDN 構成が
    # 変わるたびに /api/v1/_diag/client-ip（resolved_ip / cf_connecting_ip /
    # resolved_ip_scan・scan_reason・scan_matches_hops）で実測し直すこと。
    # **段数非依存の右端スキャン方式（app.core.client_ip.
    # scan_client_ip_for_diagnostics）を解決方式の代替として採用することは
    # 検討・撤回済み**（Cloudflare Workers 等、CF公開レンジ内から任意に
    # fetch できる egress を攻撃者が無料で入手できるため、CFレンジ内＝信頼
    # できるという前提が成立しない。security review Critical 指摘）。
    # 用途は診断表示とドリフト検知（RateLimitGuard が毎リクエスト自動比較し
    # 不一致ならWARNING）のみに限定し、レート制限の判定には一切使わない。
    trusted_proxy_hops: int = 1
    # web サーバー（Vercel）が中継する利用者IPを署名付きで受け取るための
    # 共有鍵（カンマ区切り・先頭が新しい鍵）。対象は login / line_exchange の
    # 2 scope 限定（app.api.rate_limit_deps._RELAY_ELIGIBLE_SCOPES）。web が
    # Vercel の実クライアントIP（x-real-ip 相当）を HMAC 署名して中継する
    # 経路の検証に使う。hops 方式（trusted_proxy_hops）が引き続き正本であり、
    # この鍵は当該2 scope のみの上書き手段に過ぎない。各鍵は32文字以上の
    # 印字可能ASCII文字列で空白を含まないこと。不正な鍵は起動時のバリデーション
    # ではなく実行時に自動的に除外され ERROR ログが出るのみで、起動は止めない
    # （validator はここには足さない。検証とログ出力は app.core.client_ip_relay
    # に一本化する）。生成: python -c "import secrets; print(secrets.token_urlsafe(48))"
    # 詳細: app/core/client_ip_relay.py
    client_ip_relay_secrets: SecretStr = Field(
        default=SecretStr(""), alias="CLIENT_IP_RELAY_SECRETS"
    )
    # login（user/operator 共通）アカウント軸・IP軸の上限と共通窓。
    # ※ #1〜#4 は列挙防止のため応答文言・窓長を必ず同一にする。片方だけ変更しないこと。
    rl_login_account_max: int = 5
    rl_login_ip_max: int = 20
    rl_login_window_sec: int = 900
    # パスワード変更 / 退会（軸はユーザーID）の上限と窓。
    rl_sensitive_account_max: int = 5
    rl_sensitive_window_sec: int = 900
    # signup（user/operator 共通、IP軸・全リクエストカウント）の上限と窓。
    rl_signup_ip_max: int = 10
    rl_signup_window_sec: int = 3600
    # LINEログイン統合（IP軸・全リクエストカウント）の上限と窓。
    rl_line_ip_max: int = 20
    rl_line_window_sec: int = 900
    # 案件作成（IP軸・アカウント軸とも全リクエストカウント）の上限と窓。
    # AI解析(Gemini呼び出し)を伴うため、認証済みアカウントでも高頻度作成で
    # コストが積み上がる（security review 指摘対応: コストDoS）。
    rl_case_create_ip_max: int = 10
    rl_case_create_account_max: int = 10
    rl_case_create_window_sec: int = 3600
    # 無認証の公開参照（GET /vendors, GET /vendors/{id}）。IP軸・全リクエストカウント。
    rl_public_read_ip_max: int = 120
    rl_public_read_window_sec: int = 60
    # チャットメッセージ送信（POST /transactions/{id}/messages）。認証済みの当事者
    # のみが呼べるためアカウント軸のみ（IP軸は持たない）。取引をまたいだ全リクエスト
    # 合計でカウントする（2026-09-26 日程API入力検証のセキュリティレビュー L-4）。
    rl_message_send_account_max: int = 30
    rl_message_send_window_sec: int = 60
    # 日程候補提示（POST /transactions/{id}/schedule/propose）。同じくアカウント軸
    # のみ・全取引合計でカウントする。
    rl_schedule_propose_account_max: int = 10
    rl_schedule_propose_window_sec: int = 600
    # InMemoryRateLimitStore のキー数ハードキャップ（メモリ枯渇防止）。
    # 10000 → 100000 に引き上げ（security review Medium-1）。1バケット数十
    # バイト規模のため 100000 件でも数MBで収まり、ハードキャップ到達自体を
    # 実質的に稀な経路にする。
    rl_max_keys: int = 100000

    @field_validator("trusted_proxy_hops", mode="after")
    @classmethod
    def _validate_trusted_proxy_hops(cls, v: int) -> int:
        """0〜8 の範囲を強制する（security review M-5 対応）。

        0 は「XFFを信頼しない（request.client.host を使う）」の意味として許容する。

        上限の目的は「桁を間違えた設定値（例: 100）を起動時に弾く」ことに限る。
        当初は「要素数不足時に parts[0]（＝攻撃者が完全に制御できる左端）へ
        フォールバックする」経路を塞ぐために上限3としていたが、そのフォールバック
        自体を廃止し ``None`` 返却→ガード側400（フェイルクローズ）に変更したため、
        過大な設定は「静かなバイパス」ではなく「即座に可視な400」として現れる。
        したがって上限は運用の余裕を優先して緩めてよい。

        **本番の実測値は 3**（2026-07-18、/api/v1/_diag/client-ip で確認）:
        client → Cloudflare → Render内部 の3段構成。上限を実測値ぴったりの3に
        しておくと、CDN構成が1段増えただけでインシデント中にコード変更が必要に
        なるため、余裕を持たせている。値そのものは必ず実測して決めること
        （過大にすると偽装可能、過小にすると全ユーザーが同一IP扱いになる）。
        """
        if not (0 <= v <= 8):
            raise ValueError(
                "TRUSTED_PROXY_HOPS は 0〜8 の整数である必要があります"
                "（0=XFFを信頼しない）。"
            )
        return v

    @field_validator(
        "rl_login_account_max",
        "rl_login_ip_max",
        "rl_sensitive_account_max",
        "rl_signup_ip_max",
        "rl_line_ip_max",
        "rl_case_create_ip_max",
        "rl_case_create_account_max",
        "rl_public_read_ip_max",
        "rl_message_send_account_max",
        "rl_schedule_propose_account_max",
        mode="after",
    )
    @classmethod
    def _validate_rl_max_positive(cls, v: int, info: ValidationInfo) -> int:
        """各 *_MAX は1以上を強制する（0 だと即座に全リクエストが429になる）。"""
        if v < 1:
            raise ValueError(f"{info.field_name} は1以上の整数である必要があります。")
        return v

    @field_validator(
        "rl_login_window_sec",
        "rl_sensitive_window_sec",
        "rl_signup_window_sec",
        "rl_line_window_sec",
        "rl_case_create_window_sec",
        "rl_public_read_window_sec",
        "rl_message_send_window_sec",
        "rl_schedule_propose_window_sec",
        mode="after",
    )
    @classmethod
    def _validate_rl_window_positive(cls, v: int, info: ValidationInfo) -> int:
        """各 *_WINDOW_SEC は1以上を強制する（0だと固定ウィンドウが常時ゼロ幅になる）。"""
        if v < 1:
            raise ValueError(f"{info.field_name} は1以上の整数（秒）である必要があります。")
        return v

    @field_validator("rl_max_keys", mode="after")
    @classmethod
    def _validate_rl_max_keys(cls, v: int) -> int:
        """RL_MAX_KEYS は100以上を強制する（security review F-2）。

        0（や極端に小さい値）を設定すると、``InMemoryRateLimitStore`` の
        ハードキャップ退避がほぼ毎 hit で発火し、ほぼ全キーが退避対象になって
        レート制限が事実上無効化されてしまう。
        """
        if v < 100:
            raise ValueError("RL_MAX_KEYS は100以上の整数である必要があります。")
        return v

    @field_validator("db_pool_size", "db_max_overflow", "db_pool_timeout", mode="after")
    @classmethod
    def _validate_db_pool(cls, v: int, info: ValidationInfo) -> int:
        """プール設定は 1 以上（max_overflow のみ 0 以上）を強制する。

        0 や負値を設定すると起動はできてしまい、DB を使う全 API がプール待ち
        （または即時 TimeoutError）で静かに死ぬため、起動時に弾く。
        """
        floor = 0 if info.field_name == "db_max_overflow" else 1
        if v < floor:
            raise ValueError(f"{info.field_name} は{floor}以上の整数である必要があります。")
        return v

    @field_validator("reminder_interval_seconds", mode="after")
    @classmethod
    def _clamp_reminder_interval_seconds(cls, v: int) -> int:
        """REMINDER_INTERVAL_SECONDS は最低 60 秒へ切り上げる（r12-review M-6）。

        0 や負値を設定すると ``asyncio.sleep`` が即座に返り、背景ループが
        DB とイベントループを占有し続ける（通知自体は送信済みマーカーで冪等なため
        通知量は増えないが、毎周 2 本のクエリを無制限に撃ち続ける）。
        起動を失敗させないのは、通知の掘り起こしという補助機能の設定ミスで
        API 全体を落とさないため（誤設定は下限にクリップして警告に留める）。
        """
        if v < 60:
            logger.warning(
                "REMINDER_INTERVAL_SECONDS=%s は小さすぎるため 60 秒に切り上げます。", v
            )
            return 60
        return v

    @field_validator("gemini_max_concurrent_calls", mode="after")
    @classmethod
    def _validate_gemini_max_concurrent_calls(cls, v: int) -> int:
        """GEMINI_MAX_CONCURRENT_CALLS は1〜32を強制する（security review Medium-2）。

        0 を設定すると ``asyncio.Semaphore(0)`` となり全 permit が即座に枯渇し、
        AI解析（/analyze・/cases の両経路）が無言で機能停止（全リクエストが
        Semaphore待ちのままタイムアウト）してしまう。上限32は Render Free の
        単一プロセス構成でGemini無料枠のレート制限を明らかに超える値を
        誤って設定するミスを起動時に弾くための安全弁。
        """
        if not (1 <= v <= 32):
            raise ValueError(
                "GEMINI_MAX_CONCURRENT_CALLS は1〜32の整数である必要があります。"
            )
        return v

    @field_validator("gemini_max_retries", mode="after")
    @classmethod
    def _validate_gemini_max_retries(cls, v: int) -> int:
        """GEMINI_MAX_RETRIES は0〜5を強制する（security review Medium-2）。

        0 は「リトライしない（即座にエラーを伝播する）」として許容する。
        上限を設けないと、極端に大きい値を設定した場合に指数バックオフの
        試行回数が際限なく増え、1リクエストのユーザー待機時間が非現実的に
        伸びてしまう（バックオフ秒数自体も vision.py 側で別途クリップする）。
        """
        if not (0 <= v <= 5):
            raise ValueError("GEMINI_MAX_RETRIES は0〜5の整数である必要があります。")
        return v

    @field_validator("storage_backend", mode="after")
    @classmethod
    def _validate_storage_backend(cls, v: str) -> str:
        """STORAGE_BACKEND は auto/local/r2 のいずれかを強制する。

        誤字（"r2 " や "s3" 等）を起動時に弾かないと、意図せずローカル
        フォールバックへ静かに倒れ続け、R2移行が全く効いていないことに
        気付けないため（resolved_storage_backend の設計判断と対）。
        """
        if v not in {"auto", "local", "r2"}:
            raise ValueError("STORAGE_BACKEND は auto/local/r2 のいずれかである必要があります。")
        return v

    @field_validator("storage_max_concurrent_reads", mode="after")
    @classmethod
    def _validate_storage_max_concurrent_reads(cls, v: int) -> int:
        """STORAGE_MAX_CONCURRENT_READS は1〜64を強制する。

        0 だと asyncio.Semaphore(0) で全ての写真配信が永久に待ち続ける
        （GEMINI_MAX_CONCURRENT_CALLS と同じ安全弁パターン）。
        """
        if not (1 <= v <= 64):
            raise ValueError("STORAGE_MAX_CONCURRENT_READS は1〜64の整数である必要があります。")
        return v

    @field_validator(
        "r2_connect_timeout_seconds",
        "r2_read_timeout_seconds",
        "r2_max_attempts",
        mode="after",
    )
    @classmethod
    def _validate_r2_positive(cls, v: int, info: ValidationInfo) -> int:
        """R2 のタイムアウト・リトライ回数は1以上を強制する。"""
        if v < 1:
            raise ValueError(f"{info.field_name} は1以上の整数である必要があります。")
        return v

    @field_validator("r2_key_prefix", mode="after")
    @classmethod
    def _normalize_r2_key_prefix(cls, v: str) -> str:
        """R2_KEY_PREFIX を正規化する。

        - 先頭 "/" は除去する（S3互換APIのキーに絶対パス的な先頭スラッシュの
          意味は無く、混乱を招くため）。
        - ".." を含む値はパストラバーサル的な誤設定として拒否する。
        - 非空なら末尾に "/" を必ず付与する（storage_key との連結時の区切りを
          設定ミスに依存させない）。
        """
        prefix = v.lstrip("/")
        if ".." in prefix:
            raise ValueError('R2_KEY_PREFIX に ".." を含めることはできません。')
        if prefix and not prefix.endswith("/"):
            prefix += "/"
        return prefix

    @field_validator("r2_endpoint_url", mode="after")
    @classmethod
    def _normalize_r2_endpoint_url(cls, v: str, info: ValidationInfo) -> str:
        """R2_ENDPOINT_URL 未設定時は R2_ACCOUNT_ID から組み立てる。

        非空で明示指定された場合は "https://" 始まりを強制する（平文 http://
        は認証情報を含むリクエストが盗聴可能な経路を許容してしまうため）。
        """
        if not v:
            account_id = info.data.get("r2_account_id", "")
            if account_id:
                return f"https://{account_id}.r2.cloudflarestorage.com"
            return v
        if not v.startswith("https://"):
            raise ValueError("R2_ENDPOINT_URL は https:// で始まる必要があります。")
        return v

    @property
    def r2_configured(self) -> bool:
        """R2 を実際に使える最低限の認証情報が揃っているか。"""
        return bool(
            self.r2_access_key_id
            and self.r2_secret_access_key.get_secret_value()
            and self.r2_bucket
            and (self.r2_account_id or self.r2_endpoint_url)
        )

    @property
    def resolved_storage_backend(self) -> str:
        """実際に使用するバックエンド名（"local" | "r2"）。

        STORAGE_BACKEND=auto（既定）かつ R2 認証情報が未設定なら、必ず
        "local" にフォールバックする（R2 認証情報を一切持たない状態でも
        既存のローカルディスク保存が1バイトも変わらず動き続けることを
        保証するための唯一の分岐点）。
        """
        if self.storage_backend == "local":
            return "local"
        if self.storage_backend == "r2":
            return "r2"
        return "r2" if self.r2_configured else "local"

    @property
    def alert_emails(self) -> list[str]:
        """ALERT_EMAILS をカンマ区切りで正規化して返す。"""
        return [e.strip() for e in self.alert_emails_raw.split(",") if e.strip()]

    @property
    def alert_line_user_ids(self) -> list[str]:
        """ALERT_LINE_USER_IDS をカンマ区切りで正規化して返す。"""
        return [u.strip() for u in self.alert_line_user_ids_raw.split(",") if u.strip()]

    @property
    def admin_emails(self) -> list[str]:
        """ADMIN_EMAILS をカンマ区切りで正規化して返す（小文字化）。"""
        return [e.strip().lower() for e in self.admin_emails_raw.split(",") if e.strip()]

    @property
    def _default_allowed_origins(self) -> list[str]:
        """ALLOWED_ORIGINS 未設定時のフォールバック。

        production では frontend_base_url のみを返す（localhost を本番の
        暗黙許可オリジンに含めると、開発者のローカル環境から本番 API への
        意図しないクロスオリジンアクセスを許してしまうため）。
        development / それ以外ではローカル開発用ポートも併せて返す。
        """
        if self.app_env == "production":
            return [self.frontend_base_url]
        return [self.frontend_base_url, "http://localhost:3000", "http://localhost:3100"]

    @staticmethod
    def _is_dangerous_origin_token(token: str) -> bool:
        """fail-open を招く危険なオリジントークンかどうかを判定する。

        - ``"*"`` を含むトークン（厳密一致の ``"*"`` に加え、``https://*.evil.com``
          のようなワイルドカードサブドメイン混入も含む）。
        - 小文字化して ``"null"`` と一致するトークン（sandboxed iframe 等が
          送信する ``Origin: null`` を許可すると任意サイトからの偽装を許すため）。
        """
        stripped = token.strip()
        return "*" in stripped or stripped.lower() == "null"

    @property
    def allowed_origins(self) -> list[str]:
        """ALLOWED_ORIGINS をカンマ区切りで正規化して返す。

        - 各値は前後空白 trim ＋ 末尾スラッシュ除去（``rstrip("/")``）。
          末尾スラッシュ付き設定は CORS 判定が一致せず全滅する事故があるため予防する。
        - ``"*"`` を含むトークン、および ``"null"``（大小無視）は
          fail-open を招くため常に除外する。除外した結果 origins が空に
          なった場合はフォールバックへ倒す。
        - 未設定時（空文字）は ``_default_allowed_origins`` を返す。
        """
        if self.allowed_origins_raw.strip():
            origins = [
                o.strip().rstrip("/")
                for o in self.allowed_origins_raw.split(",")
                if o.strip() and not self._is_dangerous_origin_token(o)
            ]
            if not origins:
                origins = self._default_allowed_origins
        else:
            origins = self._default_allowed_origins
        seen: set[str] = set()
        deduped: list[str] = []
        for origin in origins:
            if origin not in seen:
                seen.add(origin)
                deduped.append(origin)
        return deduped

    @field_validator("database_url", mode="after")
    @classmethod
    def _normalize_postgres_url(cls, v: str) -> str:
        """マネージド PaaS（Render / Heroku 等）は ``DATABASE_URL`` を
        ``postgres://`` または ``postgresql://`` 形式（ドライバ指定なし）で
        払い出す。SQLAlchemy 非同期エンジン (``create_async_engine``) は
        ``postgresql+asyncpg://`` プレフィックスが必須のため、ここで自動補正する。

        変換規則:
            ``postgres://...``        → ``postgresql+asyncpg://...``
            ``postgresql://...``       → ``postgresql+asyncpg://...``  (ドライバ未指定時のみ)
            ``postgresql+asyncpg://`` → そのまま（既に正しい）
        """
        if v.startswith("postgres://"):
            return "postgresql+asyncpg://" + v[len("postgres://") :]
        if v.startswith("postgresql://") and "+" not in v.split("://", 1)[0]:
            return "postgresql+asyncpg://" + v[len("postgresql://") :]
        return v


@lru_cache
def get_settings() -> Settings:
    """設定オブジェクトのシングルトンを返す（プロセス内で 1 度だけ構築）。"""
    return Settings()

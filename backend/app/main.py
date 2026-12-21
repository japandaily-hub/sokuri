"""FastAPI アプリケーションエントリーポイント（ハンドオフ §5 規約継承）。

lifespan で DB 接続プールを初期化・クリーンアップし、
Phase 4 から起動時チャネルシードを実行する（冪等）。
エンドポイント実装は :mod:`app.api.v1.router` に委譲する。
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import re
from contextlib import asynccontextmanager
from typing import AsyncGenerator

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text

from app.core.alert_middleware import ServerErrorAlertMiddleware
from app.core.app_logging import configure_app_logging_from_env, install_log_redaction
from app.core.error_summary import describe_exception
from app.api.v1.router import api_router
from app.config import Settings, get_settings
from app.core.client_ip import (
    get_xff_raw,
    resolve_client_ip,
    scan_client_ip_for_diagnostics_with_reason,
)
from app.core.client_ip_relay import inspect_relay_secrets
from app.api.v1.endpoints.cases import sweep_stale_pending_ai
from app.db.session import engine, get_background_session_factory
from app.services import alerts, operator_application_mail_limits, storage
from app.services.reminders import run_reminders
from app.services.seed import seed_channels_and_rules

logger = logging.getLogger(__name__)

# 本番起動ガードで拒否する既知の弱い JWT_SECRET（デフォルト値・ドキュメント例示値）。
# これらのまま本番運用されると署名検証が事実上無効化される（fail-open）ため起動を止める。
_WEAK_JWT_SECRETS = {"dev-secret-change-me", "change-me-to-random-64-hex"}

#: 直近に WARNING を出した ``degraded_config`` の内容（r7 M-3）。``/readyz`` は外形監視が
#: 定期ポーリングする無認証エンドポイントのため、毎回 WARNING を出すとログ保持期間
#: （Render 無料枠は7日）を未設定1件で埋め尽くし、障害時の追跡を妨げる。起動後の初回と
#: 内容が変化した時だけ記録する。``None`` は「まだ一度も記録していない」を表す。
_logged_degraded_config: list[str] | None = None

#: ``degraded_config``（/readyz の Warning 対象）から除外する ``_config_readiness`` のキー（r10 fix）。
#: 運営向けアラートは LINE / メール / Webhook の代替経路を持ち、Webhook を使わない運用でも
#: 障害通知そのものは成立するため、``alerts_webhook`` 未設定を「劣化」とは扱わない
#: （``config`` の bool 表示自体は維持し、運用判断の材料としては残す）。
#: ``client_ip_relay``（署名付き中継IPの鍵）も同様の理由で除外する: 未設定は
#: 「中継を使わず従来どおり hops のみで数える」通常運用そのものであり、劣化ではない。
_DEGRADED_CONFIG_EXEMPT_KEYS: frozenset[str] = frozenset({"alerts_webhook", "client_ip_relay"})


async def _run_seed() -> None:
    """バックグラウンドでチャネルシードを実行する。失敗してもサーバーは継続する。"""
    try:
        logger.info("seed: チャネルシードを開始")
        async with get_background_session_factory()() as session:
            await seed_channels_and_rules(session)
        logger.info("seed: チャネルシード完了")
    except Exception as exc:
        # DB 例外の文言は DETAIL（キーの値・行全体）を含むため型・SQLSTATE・制約名だけにする。
        logger.error(
            "seed: チャネルシード失敗（サービスは継続） - %s", describe_exception(exc), exc_info=True
        )


#: 起動時の復元を待つ上限（秒）。DB が応答しなくても起動を止めない。
_MAIL_LIMIT_RESTORE_TIMEOUT_SECONDS = 10


async def _restore_operator_application_mail_limits() -> None:
    """業者事前申込のメール送信上限を申込の記録から復元する。失敗してもサーバーは継続する。

    失敗時は空の状態（再起動で枠が戻る）で動く。
    """
    try:
        async with asyncio.timeout(_MAIL_LIMIT_RESTORE_TIMEOUT_SECONDS):
            async with get_background_session_factory()() as session:
                count = await operator_application_mail_limits.restore_from_db(session)
        logger.info("operator_application_mail_limits: 直近の申込 %d 件から上限の状態を復元", count)
    except Exception as exc:
        logger.warning(
            "operator_application_mail_limits: 上限の状態を復元できませんでした"
            "（空の状態で継続） - %s",
            describe_exception(exc),
            exc_info=True,
        )


async def _run_stale_pending_ai_sweep() -> None:
    """起動時に1回だけ、pending 放置の案件を failed へ回収する（r6-review H2 (b)）。

    Starlette の BackgroundTasks はプロセス内タスクで永続キューではないため、
    案件作成直後の再デプロイ・OOM・SIGTERM で AI 解析タスクが失われると ai_status は
    pending のまま恒久的に残り得る（GET 側の遅延回収は該当案件へアクセスがあるまで
    発火しない）。失敗してもサーバーは継続する（seed と同方針）。

    セッションは ``get_background_session_factory()`` 経由で毎回解決する（r7 M-6）:
    import 時に ``AsyncSessionLocal`` を束縛すると、テストの
    ``monkeypatch.setattr("app.db.session.AsyncSessionLocal", ...)`` が効かず、
    lifespan を有効にしたテストが本物の DATABASE_URL へ接続しに行ってしまう。
    """
    try:
        logger.info("cases: 起動時 pending スイープを開始")
        async with get_background_session_factory()() as session:
            count = await sweep_stale_pending_ai(session)
        logger.info("cases: 起動時 pending スイープ完了 - count=%s", count)
    except Exception as exc:
        logger.error(
            "cases: 起動時 pending スイープ失敗（サービスは継続） - %s",
            describe_exception(exc),
            exc_info=True,
        )


async def _run_reminder_loop(settings: Settings) -> None:
    """リマインド定期処理（r12 決定3）を ``REMINDER_INTERVAL_SECONDS`` 毎に回す。

    設計上の判断:
    - **起動直後に1回走らせてから待つ**。Render 無料枠はアイドルでスピンダウンし、
      次のリクエストで起動し直されるため「起動→スリープ→(スピンダウン)」の順だと
      ループが1周も完了しないまま落ち続けうる。処理は送信済みマーカーで冪等なので、
      再デプロイの度に走っても通知は重複しない。
    - **毎周ごとに新しいセッションを開いて即閉じる**（``get_background_session_factory``）。
      リクエストスコープのセッションを跨いで持たない・1時間の待機中に DB 接続を
      借りたままにしない、という cases.py の AI 解析と同じ規約（r7 H-1）。
    - **例外は握って運営アラート（warning）に落とす**。通知の掘り起こしが失敗しても
      本体の API を巻き込まない。``CancelledError``（シャットダウン）だけは再送出する。
    """
    while True:
        try:
            # 再起動前の不達アラートの復旧を1周目から判定できるよう、復元を待つ（例外は出ない）。
            await alerts.restore_state()
            async with get_background_session_factory()() as session:
                result = await run_reminders(session)
            logger.info(
                "reminders: 定期実行完了 - overdue=%s no_bid=%s bids_pending=%s "
                "undelivered=%s unreachable=%s",
                result["overdue"],
                result["no_bid"],
                result["bids_pending"],
                result["undelivered"],
                result["unreachable"],
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 -- 定期ループを1回の失敗で終わらせない
            # ログ・アラートとも DB 例外は型・SQLSTATE・制約名だけ（describe_exception）。
            logger.error(
                "reminders: 定期実行に失敗（次周期で再試行） - %s", describe_exception(exc), exc_info=True
            )
            alerts.fire_and_forget(
                alerts.send_alert(
                    "リマインド定期処理が失敗しました",
                    "訪問日超過・入札ゼロ放置・入札未決定のリマインドが途中で止まりました。"
                    "未処理の分は次の周期で自動的に処理します（送信済みの印が付いた分は再送されず、"
                    f"届いていない件数は別のアラートで知らせます）。直近のエラー: {describe_exception(exc)}",
                    severity="warning",
                    key="reminders_loop_failed",
                )
            )
        await asyncio.sleep(settings.reminder_interval_seconds)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    """起動時: DB エンジンを app.state に格納し、シードをバックグラウンドで起動。
    終了時: プールをクローズ。

    seed はバックグラウンドタスクで実行するため、DB 未起動などでシードに失敗しても
    サーバー自体は起動する（ヘルスチェックが通る）。
    """
    app.state.db_engine = engine
    # 運営アラートの発報状態を DB に保存し、再起動前の分を裏で復元する（起動は待たせない）。
    alerts.enable_persistence()

    # 起動時バックグラウンドタスクの強参照を保持する（r6-verify-fix N1）:
    # asyncio のイベントループは Task を弱参照でしか持たないため、戻り値を
    # 握らないまま実行すると途中で GC され黙って消えうる（CPython の既知の
    # 落とし穴。app/services/alerts.py の _inflight_tasks と同じ対策を、
    # lifespan のフレームが app 終了まで生存し続けることを利用してローカル
    # 変数側で行う）。完了時は done コールバックで集合から取り除く。
    _startup_tasks: set[asyncio.Task] = set()

    # リクエストを受け付ける前に終える（復元前の申込で上限をすり抜けないように）。
    await _restore_operator_application_mail_limits()

    # Phase 4: バックグラウンドでチャネル・ルールを投入（冪等）
    seed_task = asyncio.create_task(_run_seed())
    _startup_tasks.add(seed_task)
    seed_task.add_done_callback(_startup_tasks.discard)
    # r6-review H2 (b): pending 放置の案件を起動のたびに一括回収する。
    sweep_task = asyncio.create_task(_run_stale_pending_ai_sweep())
    _startup_tasks.add(sweep_task)
    sweep_task.add_done_callback(_startup_tasks.discard)

    # r12 決定3: リマインドの定期ループ。REMINDERS_ENABLED=false で完全に止められる
    # （キルスイッチ。停止中も POST /admin/jobs/reminders の手動実行は生きている）。
    settings = get_settings()
    reminder_task: asyncio.Task | None = None
    if settings.reminders_enabled:
        reminder_task = asyncio.create_task(_run_reminder_loop(settings))
        _startup_tasks.add(reminder_task)
        reminder_task.add_done_callback(_startup_tasks.discard)
    else:
        logger.info("reminders: REMINDERS_ENABLED=false のため定期ループを起動しません。")

    yield

    # 常駐ループは明示的に停止する（cancel しないとシャットダウンが
    # sleep の残り時間ぶん待たされる／未完了タスク警告が出る）。
    if reminder_task is not None:
        reminder_task.cancel()
        try:
            await reminder_task
        except asyncio.CancelledError:
            pass

    await alerts.flush_persistence()
    await engine.dispose()


#: 長さ超過を日本語の文字列 detail で返す対象欄（エンドポイントのパス × 欄名 → 画面上の呼び名）。
#: 同じ欄名でも画面ごとに呼び名と上限が違う（QA L-2: 以前は ``message`` 欄すべてを
#: 「入札メッセージ」と呼び、お問い合わせ（4,000字）や事前申込の備考にも出ていた）。
#: パスは ``/api/v1`` を除いた部分で fullmatch する。上限値は常に ``ctx.max_length``
#: （スキーマ定義が単一の出所）から取るので、ここには呼び名だけを持つ。
_TOO_LONG_FIELD_LABELS_BY_PATH: tuple[tuple[re.Pattern[str], str, str], ...] = (
    # 入札（POST /cases/{id}/bids）・自分の入札の更新（PATCH /cases/{id}/bids/me 等）。
    (re.compile(r"/cases/[^/]+/bids(?:/[^/]+)?"), "message", "入札メッセージ"),
    # 業者の事前申込（web /business の「ご質問・備考」欄）。
    (re.compile(r"/operator-applications"), "message", "ご質問・備考"),
    # お問い合わせ（web /contact の「お問い合わせ内容」欄・4,000字）。
    (re.compile(r"/contact"), "message", "お問い合わせ内容"),
    (re.compile(r"/transactions/[^/]+/messages"), "body", "メッセージ"),
    (re.compile(r"/(?:cases|transactions)/[^/]+/cancel"), "reason", "キャンセルの理由"),
    (re.compile(r"/transactions/[^/]+/reduction"), "reason", "減額の理由"),
)
#: パスに対応が無いときの呼び名。``message`` は画面ごとに意味が違うため既定を持たない
#: （該当しなければ従来の配列形式の detail で返す）。
_TOO_LONG_FIELD_DEFAULT_LABELS = {
    "body": "メッセージ",
    "reason": "理由",
}
_API_PREFIX = "/api/v1"


def _too_long_field_label(path: str, field: object) -> str | None:
    """パスと欄名から画面上の呼び名を返す（対応が無ければ None）。"""
    if not isinstance(field, str):
        return None
    relative = path[len(_API_PREFIX):] if path.startswith(_API_PREFIX) else path
    relative = relative.rstrip("/") or "/"
    for pattern, field_name, label in _TOO_LONG_FIELD_LABELS_BY_PATH:
        if field_name == field and pattern.fullmatch(relative):
            return label
    return _TOO_LONG_FIELD_DEFAULT_LABELS.get(field)


def _too_long_message(error: dict, path: str = "") -> str | None:
    """Pydantic の ``string_too_long`` エラーを日本語の1文にする（対象外の欄・種別は None）。

    上限値は ``ctx.max_length``（スキーマ定義が単一の出所）。送信値そのものは載せない。
    呼び名は ``path``（リクエストのパス）と欄名で決める（_TOO_LONG_FIELD_LABELS_BY_PATH）。
    """
    if error.get("type") != "string_too_long":
        return None
    loc = error.get("loc") or ()
    label = _too_long_field_label(path, loc[-1]) if loc else None
    max_length = (error.get("ctx") or {}).get("max_length")
    if label is None or not isinstance(max_length, int):
        return None
    return f"{label}は{max_length:,}文字以内で入力してください。"


def _config_readiness(settings: Settings) -> dict[str, bool]:
    """本番必須設定が「使える状態か」を bool だけで返す（/readyz 用・r6 H-4）。

    値そのもの（キー・URL）は絶対に返さない。判定は「設定されているか」に加えて、
    形式不正で実行時に必ず失敗するもの（Fernet 鍵）は False にする:

    - ``encryption_key``: APP_ENCRYPTION_KEY。未設定/形式不正だと業者の事前申込
      （口座暗号化）が 500 で全滅するが、起動も /health も緑のままだった。
    - ``brevo``: BREVO_API_KEY。未設定だと全メール通知が無言でスキップされる。
    - ``line_push``: LINE_CHANNEL_ACCESS_TOKEN。未設定だと LINE 連携済みユーザーへの
      Push が全てスキップされ、メールへフォールバックする。
    - ``gemini``: GOOGLE_API_KEY。未設定だと案件の AI 解析が常にフォールバック文に落ちる。
    - ``admin_emails``: ADMIN_EMAILS。未設定だと新規登録で admin が付与されない。
    - ``frontend_base_url``: 本番で localhost のままだと通知メール内リンクが全て壊れる。
    - ``alerts_line`` / ``alerts_webhook``: 運営向けアラート（services/alerts.py）の
      LINE / Webhook 経路。未設定だと障害通知が**メール1本のみ**に縮退し、
      Brevo が落ちた瞬間にアラート基盤ごと沈黙する（r10 O-H3）。メール側は
      既存の ``brevo`` が同一キーを見ているため、ここでは残る2経路を可視化する。
      ``_send_line`` はトークンと宛先の**両方**が揃って初めて送信するため、
      片方だけの設定は False（＝使えない）と判定する。
    - ``storage_r2``: ``resolved_storage_backend`` が ``"r2"`` の場合にのみ意味を持つ。
      R2 を使わない構成（ローカルディスク運用）では常に True（劣化ではない）とし、
      R2 を使う構成で認証情報が不完全（``r2_configured`` が False）な場合のみ False
      にする（security review 指摘対応）。
    - ``client_ip_relay``: CLIENT_IP_RELAY_SECRETS。web サーバーが署名付きで
      中継する利用者IPを login/line_exchange の2 scope 限定で採用する機能
      （app.core.client_ip_relay）の鍵が1本以上有効かどうか。未設定は
      「中継を使わず従来どおり hops のみで数える」通常運用のため、
      ``_DEGRADED_CONFIG_EXEMPT_KEYS`` に含め degraded 扱いにしない。
    - ``client_ip_relay_secrets_valid``: CLIENT_IP_RELAY_SECRETS に設定された
      候補のうち、除外された（無効と判定された）ものが1本も無いか
      （security review L-4）。**``client_ip_relay`` とは意味が異なる**:
      ``client_ip_relay`` は「有効な鍵が1本以上あるか」（無くても劣化では
      ない）を見るのに対し、これは「設定した値そのものに不正なものが
      混じっていないか」（未設定＝候補ゼロなら不正の余地が無いため True）を
      見る。**このキーは ``_DEGRADED_CONFIG_EXEMPT_KEYS`` に含めない**:
      有効な鍵が1本でもあれば機能自体は継続するが、不正な鍵が混じっている
      ＝コピペミスやテスト用の値を誤って貼った等の設定ミスの可能性が高く、
      気付けないまま放置されるべきではないため（degraded_config に出す）。
    """
    try:
        from cryptography.fernet import Fernet

        encryption_ok = bool(settings.app_encryption_key)
        if encryption_ok:
            Fernet(settings.app_encryption_key.encode("utf-8"))
    except Exception:  # noqa: BLE001 -- 形式不正も「使えない」に集約する
        encryption_ok = False

    frontend_ok = bool(settings.frontend_base_url) and not (
        settings.app_env == "production" and "localhost" in settings.frontend_base_url
    )
    relay_inspection = inspect_relay_secrets(settings.client_ip_relay_secrets.get_secret_value())
    return {
        "encryption_key": encryption_ok,
        "brevo": bool(settings.brevo_api_key),
        "line_push": bool(settings.line_channel_access_token),
        "gemini": bool(settings.google_api_key),
        "admin_emails": bool(settings.admin_emails),
        "frontend_base_url": frontend_ok,
        "alerts_line": bool(
            settings.alert_line_channel_access_token and settings.alert_line_user_ids
        ),
        "alerts_webhook": bool(settings.alert_webhook_url),
        "storage_r2": settings.resolved_storage_backend != "r2" or settings.r2_configured,
        "client_ip_relay": bool(relay_inspection.keys),
        "client_ip_relay_secrets_valid": relay_inspection.rejected_count == 0,
    }


def create_app(settings: Settings | None = None) -> FastAPI:
    """FastAPI アプリケーションを構築する。

    ``settings`` を明示的に注入できる（未指定時は ``get_settings()`` の
    シングルトンを使用）。これによりテストから起動ガードや CORS 設定を
    実プロセスの環境変数に依存せず直接検証できる。
    """
    settings = settings or get_settings()

    if settings.app_env == "production":
        if settings.jwt_secret in _WEAK_JWT_SECRETS or len(settings.jwt_secret) < 32:
            logger.critical(
                "起動中断: 本番環境（APP_ENV=production）で JWT_SECRET が"
                "既知の弱い値、または32文字未満のまま起動しようとしました。"
            )
            raise RuntimeError(
                "本番環境（APP_ENV=production）で JWT_SECRET が未設定（デフォルト値/例示値）"
                "または短すぎる（32文字未満）まま起動しようとしました。"
                "Render の環境変数で十分な長さのランダムな JWT_SECRET を設定してください。"
            )
        if "@localhost" in settings.database_url or "@127.0.0.1" in settings.database_url:
            # 起動は継続する（全断より degraded + 可観測性を優先）が、原因をログで即特定
            # できるようにする。DATABASE_URL 未注入時は config.py のデフォルト
            # (localhost) にフォールバックするため、本番でこれが出たら env 注入漏れ確定。
            logger.critical(
                "本番環境（APP_ENV=production）で DATABASE_URL が localhost を指しています。"
                "Render の fromDatabase 注入が効いていない（DB 削除・リンク切れ・env 未設定）"
                "可能性が高く、DB 依存 API は全て失敗します。/readyz で到達性を確認してください。"
            )
        origin_tokens = [t.strip() for t in settings.allowed_origins_raw.split(",")]
        if any("*" in t for t in origin_tokens):
            logger.critical(
                "起動中断: 本番環境（APP_ENV=production）で ALLOWED_ORIGINS に"
                "\"*\"（全オリジン許可、またはワイルドカードサブドメイン）が"
                "含まれたまま起動しようとしました。"
            )
            raise RuntimeError(
                "本番環境（APP_ENV=production）で ALLOWED_ORIGINS に \"*\" を含むトークン"
                "（例: \"https://*.evil.com\"）が含まれています。"
                "許可するオリジンを明示的にカンマ区切りで指定してください。"
            )
        if settings.resolved_storage_backend == "local":
            # 起動は止めない（degraded + 可観測性優先。他の本番ガードと同方針）が、
            # 「デプロイの度に写真が消える」という重大な運用事故の原因をログで
            # 即座に特定できるようにする（R2 未設定 or STORAGE_BACKEND=local 明示）。
            logger.critical(
                "本番環境（APP_ENV=production）でストレージバックエンドが local です。"
                "Render のエフェメラルディスクに保存されるため、デプロイの度に"
                "案件写真が消えます。R2 認証情報（R2_ACCOUNT_ID 等）を設定してください。"
            )
    elif settings.jwt_secret in _WEAK_JWT_SECRETS or len(settings.jwt_secret) < 32:
        logger.warning(
            "JWT_SECRET が弱い値（デフォルト値/例示値、または32文字未満）です。"
            "開発環境のため起動は継続しますが、本番相当の検証時は必ず強い鍵を設定してください。"
        )

    logger.info(
        "[startup] storage backend=%s bucket=%s prefix=%s",
        storage.backend_name(),
        settings.r2_bucket or "-",
        settings.r2_key_prefix,
    )

    app = FastAPI(
        title="カタヅケ API",
        description=(
            "全カテゴリ横断リユース・アグリゲーター — 写真から売却チャネルを AI で自動推奨する。\n"
        ),
        version="0.1.0",
        lifespan=lifespan,
    )

    # 未処理例外・5xx バーストを運営へ通知する（services/alerts.py。未設定時はログのみ）
    app.add_middleware(ServerErrorAlertMiddleware)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.allowed_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(RequestValidationError)
    async def _validation_error_handler(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        """422 応答から送信値の反射を除去する（security review 2026-09-18 Medium）。

        FastAPI 既定の RequestValidationError ハンドラは ``exc.errors()`` を
        そのまま ``{"detail": [...]}`` として返す。各エラー要素の ``input``
        キーには送信された生の値がそのまま入るため、例えば
        ``POST /api/v1/auth/signup`` に短いパスワードを送ると、平文パスワード
        がこの 422 レスポンス本文にそのまま反射される（ログ・プロキシ・
        ブラウザ拡張等での漏洩経路になり得る）。``loc`` / ``msg`` / ``type``
        のみを返し、``input`` / ``ctx`` / ``url`` は落とす。

        web 側（web/src/lib/katadzuke-api.ts の throwHttpError）は
        ``detail`` が文字列、または ``{code, message}`` を持つオブジェクトで
        ある場合しか参照しておらず、配列要素の個々のキー構成までは見ていない
        ため、この形状変更に互換性への影響は無い。
        """
        raw_errors = exc.errors()
        # 長すぎる自由記述（チャット・入札メッセージ・理由）は、画面がそのまま表示できる
        # 日本語の文字列 detail で返す（pdca vendor V-05。配列形式の detail は画面で
        # 「送信に失敗しました」という汎用文言になり、何を直すべきか分からなかった）。
        too_long_messages = [_too_long_message(err, request.url.path) for err in raw_errors]
        if raw_errors and all(message is not None for message in too_long_messages):
            return JSONResponse(
                status_code=422, content={"detail": " ".join(dict.fromkeys(too_long_messages))}  # type: ignore[arg-type]
            )
        sanitized_errors = [
            {"type": err.get("type"), "loc": err.get("loc"), "msg": err.get("msg")}
            for err in raw_errors
        ]
        return JSONResponse(status_code=422, content={"detail": sanitized_errors})

    app.include_router(api_router, prefix="/api/v1")

    # HEAD も受ける: UptimeRobot 等の外形監視は HEAD で叩くことがあり、GET 専用だと 405 で「Down」誤判定になる
    # （INC-2026-09-08-2 追記・2026-09-08 実測）。Starlette は GET ルートに HEAD を自動付与しないため明示する。
    @app.api_route("/health", methods=["GET", "HEAD"], tags=["System"], summary="ヘルスチェック")
    async def health() -> dict[str, str | None]:
        """liveness プローブ。稼働中ビルドのコミットSHA短縮形（先頭7桁）を併せて返す。

        RENDER_GIT_COMMIT（Render Blueprint がデプロイ時に自動注入）が未設定の
        環境（ローカル開発等）では commit は None。「デプロイした」をGUIではなく
        レスポンス値そのもので機械的に検証できるようにするための識別子。

        ``storage`` は現在有効な写真ストレージバックエンド名（"local" | "r2"）。
        "local" が本番で出続けている場合は R2 未設定＝デプロイの度に写真が
        消える状態を意味する（秘密値は含めない）。
        """
        commit = settings.render_git_commit[:7] if settings.render_git_commit else None
        return {"status": "ok", "commit": commit, "storage": storage.backend_name()}

    @app.api_route("/readyz", methods=["GET", "HEAD"], tags=["System"], summary="レディネスチェック（DB到達性+スキーマ状態込み）")
    async def readyz(token: str | None = None) -> JSONResponse:
        """liveness(/health) と分離した readiness プローブ。

        DB へ実際に ``SELECT 1`` を投げて到達性を検証する（5 秒上限）。
        さらに alembic_version の現在リビジョンと主要テーブルの有無を返し、
        「接続はできるがマイグレーション未完了（空/部分スキーマ）」を
        外形監視だけで特定できるようにする（Render のログを見られない
        環境からの診断用。2026-07 全断障害で接続OK・スキーマ不在の切り分けに
        /readyz が無力だった反省から拡張）。
        """
        try:
            async with asyncio.timeout(5):
                async with engine.connect() as conn:
                    await conn.execute(text("SELECT 1"))
        except Exception as exc:  # noqa: BLE001 -- 到達性判定のため例外種別は問わない
            logger.error("readyz: DB 到達性チェック失敗 - %s", exc)
            return JSONResponse(
                {"status": "degraded", "db": "unreachable"}, status_code=503
            )

        # スキーマ状態（診断情報）。取得失敗は unknown として本体判定を阻害しない。
        alembic_rev: str | None = None
        tables: dict[str, bool] = {}
        try:
            async with asyncio.timeout(5):
                async with engine.connect() as conn:

                    def _inspect(sync_conn) -> tuple[str | None, dict[str, bool]]:  # noqa: ANN001
                        from sqlalchemy import inspect as sa_inspect

                        insp = sa_inspect(sync_conn)
                        present = {
                            name: insp.has_table(name)
                            for name in (
                                "users",
                                "operators",
                                "cases",
                                "transactions",
                                # 0008〜0009 の生成物。バージョン停滞時に「どこまで
                                # 物理的に作られているか」を外形から判別するため追加。
                                "operator_applications",
                                "messages",
                                "operator_profiles",
                            )
                        }
                        rev = None
                        if insp.has_table("alembic_version"):
                            rev = sync_conn.execute(
                                text("SELECT version_num FROM alembic_version")
                            ).scalar()
                        return rev, present

                    alembic_rev, tables = await conn.run_sync(_inspect)
        except Exception as exc:  # noqa: BLE001 -- 診断情報の欠落は readiness を壊さない
            logger.error("readyz: スキーマ状態の取得失敗 - %s", exc)

        # 期待ヘッドは alembic のスクリプトディレクトリから実行時に解決する
        # （ハードコードだと新規マイグレーション追加時に必ず腐る）。読めない環境
        # （テスト・ローカル等）では None → テーブル有無ベースの判定へフォールバック。
        head_rev: str | None = None
        try:
            from alembic.config import Config as _AlembicConfig
            from alembic.script import ScriptDirectory as _ScriptDirectory

            head_rev = _ScriptDirectory.from_config(
                _AlembicConfig("alembic.ini")
            ).get_current_head()
        except Exception:  # noqa: BLE001 -- 診断補助のため失敗は無視
            head_rev = None

        if head_rev is not None:
            schema_ok = alembic_rev == head_rev
        else:
            schema_ok = bool(tables) and all(tables.values())

        # 本番必須設定の充足状況（r6 H-4）。**値は一切返さず bool のみ**返す
        # （このpayloadは無認証で読めるため。DIAG_TOKEN のゲートは診断ログにしか
        # 掛かっていない）。未設定があっても status は ready のまま維持する:
        # 起動中断や 503 にすると「業者申込だけ 500」が「API 全断」へ悪化するため、
        # ここでの目的はあくまで外形監視からの可視化に限定する。
        config_flags = _config_readiness(settings)
        # r10 fix: alerts_webhook は LINE/メールという代替経路が既にあるため、
        # 未設定であっても運用上の劣化ではない（3経路すべて必須ではない）。
        # config には bool を出し続けるが、degraded_config（Warning 対象）からは除外する。
        degraded_config = sorted(
            k for k, ok in config_flags.items() if not ok and k not in _DEGRADED_CONFIG_EXEMPT_KEYS
        )
        # ログは起動後の初回と「内容が変化した時」だけ（r7 M-3）。payload は毎回返す。
        global _logged_degraded_config
        if degraded_config != _logged_degraded_config:
            _logged_degraded_config = degraded_config
            if degraded_config:
                logger.warning(
                    "readyz: 未設定の必須構成があります（起動は継続） - %s",
                    ",".join(degraded_config),
                )
            else:
                logger.info("readyz: 必須構成の未設定は解消しました。")

        payload: dict[str, object] = {
            "status": "ready" if schema_ok else "degraded",
            "db": "ok",
            "schema": {
                "alembic_version": alembic_rev,
                "expected_head": head_rev,
                "tables": tables,
            },
            "config": config_flags,
            "degraded_config": degraded_config,
        }

        # スキーマ未達時のみ、start.sh が保存した直近の alembic 出力末尾を添付する
        # （Render ログを読めない環境からの根本原因特定用）。接続文字列はリダクト。
        # DIAG_TOKEN 設定時は ?token= の一致が必須（定数時間比較）。未設定時は
        # β運用としてスキーマ未達の間のみ公開（インシデント時に認証系が死んで
        # いても診断できることを優先する設計判断）。
        # NOTE(security review M-2): hmac.compare_digest は非 ASCII/型不一致の
        # str 同士を渡すと TypeError を送出しうる（?token=あ 等で 500 化し、かつ
        # 「404（不一致）/500（非ASCII）/200（未設定）」の応答差が DIAG_TOKEN の
        # 設定有無を外部に漏らすオラクルになる）。bytes 同士に揃えることで
        # 型・長さによらず安全に比較する（モジュールレベルの ``hmac`` を使用。
        # security review F-3: ファイル内でローカル import と混在させない）。
        diag_allowed = not settings.diag_token or hmac.compare_digest(
            (token or "").encode("utf-8"), settings.diag_token.encode("utf-8")
        )
        if not schema_ok and diag_allowed:
            try:
                import re
                from pathlib import Path

                log_path = Path("/tmp/alembic-last.log")
                if log_path.exists():
                    tail_lines = log_path.read_text(errors="replace").splitlines()[-30:]
                    redacted = [
                        re.sub(r"postgres(?:ql)?(?:\+\w+)?://\S+", "[REDACTED_URL]", ln)
                        for ln in tail_lines
                    ]
                    payload["migration_log_tail"] = redacted
            except Exception:  # noqa: BLE001 -- 診断補助のため失敗は無視
                pass

        return JSONResponse(payload, status_code=200 if schema_ok else 503)

    @app.get(
        "/api/v1/_diag/client-ip",
        tags=["System"],
        summary="クライアントIP解決の外形診断（TRUSTED_PROXY_HOPS実測用）",
    )
    async def diag_client_ip(request: Request, token: str | None = None) -> JSONResponse:
        """認証系レート制限の IP 軸が正しく機能するために必須の外形診断。

        本番で ``TRUSTED_PROXY_HOPS`` の正しさを実測するためのエンドポイント
        （認証系レート制限 設計書 §2）。返すのは**呼び出し元自身の接続情報のみ**
        で、他人の情報・秘密値は一切含めない。

        **フィールド単位のゲート（security review M-1 対応）**: このエンドポイント
        自体は常に到達可能にする（TRUSTED_PROXY_HOPS の実測に必要なため、
        404 で完全に閉じない）。ただし返すフィールドは認可状態で変える:
          - **常に返す**（無認証でも可）: ``xff_raw`` / ``xff_count`` /
            ``resolved_ip`` / ``cf_connecting_ip`` / ``resolved_ip_scan`` /
            ``scan_reason`` / ``scan_matches_hops``。いずれも「呼び出し元
            自身の接続情報」（または、それから導出される呼び出し元自身のIP
            の解決結果）の範囲に収まるため、無認証で返してよい（既存方針を
            踏襲）。``resolved_ip_scan`` / ``scan_reason`` は
            ``scan_client_ip_for_diagnostics``（**診断・ドリフト検知専用。
            レート制限の判定には一切使わない**。app.core.client_ip モジュール
            冒頭の「設計判断の履歴」参照）の結果であり、``scan_reason`` は
            ``ClientIpResolution.reason``
            （"ok"/"no_xff"/"empty_xff"/"invalid"/"all_trusted"）そのもの。
          - **``DIAG_TOKEN`` が設定されていて ``?token=`` が一致した場合のみ
            追加で返す**: ``peer``（内部プロキシ IP＝内部トポロジ）・
            ``trusted_hops``（サーバ設定値）。``DIAG_TOKEN`` 未設定（＝本番の
            現状のβ運用状態）では、この2項目は誰にも返さない（＝サーバ設定値
            と内部トポロジを無認証で誰でも取得できてしまう問題への対処）。

        トークン比較は ``hmac.compare_digest`` に bytes を渡す（security review
        M-2 対応。str 同士だと非 ASCII トークンで TypeError→500 になり、
        「404/500/200」の応答差が DIAG_TOKEN の設定有無を漏らすオラクルに
        なってしまうため）。
        """
        diag_authorized = bool(settings.diag_token) and hmac.compare_digest(
            (token or "").encode("utf-8"), settings.diag_token.encode("utf-8")
        )

        # resolve_client_ip / RateLimitGuard と必ず同じ経路（get_xff_raw）で
        # ヘッダを取得する。個別に request.headers.get() を呼ぶと、重複XFF
        # ヘッダの扱いが乖離し診断結果が実際の判定と食い違う（security review
        # High-2）。
        xff_raw = get_xff_raw(request)
        xff_count = len([p for p in xff_raw.split(",") if p.strip()]) if xff_raw else 0
        resolved_ip = resolve_client_ip(request, settings.trusted_proxy_hops)
        # 診断・CDN構成ドリフト検知専用の右端スキャン（レート制限の判定には
        # 一切使わない。security review Critical により判定経路から排除
        # 済み）。RateLimitGuard の _check_scan_drift と同じ関数を使うことで、
        # 診断表示と実際のドリフト検知ロジックの乖離を防ぐ。
        scan_resolution = scan_client_ip_for_diagnostics_with_reason(request)
        resolved_ip_scan = scan_resolution.ip

        payload: dict[str, object] = {
            "xff_raw": xff_raw,
            "xff_count": xff_count,
            "resolved_ip": resolved_ip,
            # CF が自ら「観測したクライアントIP」として付与するヘッダ。
            # 解決ロジックの入力としては使わない（scan_client_ip_for_diagnostics
            # の docstring を参照。CF ゾーンが自ゾーンでないため信頼できない）
            # が、実測時の突き合わせ用の参考値として返す。
            "cf_connecting_ip": request.headers.get("CF-Connecting-IP"),
            "resolved_ip_scan": resolved_ip_scan,
            # "ok"/"no_xff"/"empty_xff"/"invalid"/"all_trusted"。診断専用
            # （app.core.client_ip.ClientIpResolution の docstring 参照）。
            "scan_reason": scan_resolution.reason,
            "scan_matches_hops": resolved_ip == resolved_ip_scan,
        }
        if diag_authorized:
            payload["peer"] = request.client.host if request.client else None
            payload["trusted_hops"] = settings.trusted_proxy_hops

        return JSONResponse(payload)

    return app


# uvicorn のログ（アクセスログ・未処理例外のトレースバック）の写真の鍵・クエリの値・メール等を伏せる。
# 漏えいを防ぐ対策なので、ログの出し方の設定（APP_LOG_LEVEL）に依らず常に付ける（app/core/app_logging.py）。
install_log_redaction()
# 本番（start.sh が APP_LOG_LEVEL を渡す）でだけ app.* のログを stderr（Render のログ）へ出す。
# create_app() が出す起動時のログ（[startup]・本番ガード）も残るよう、アプリの生成より前に行う。
configure_app_logging_from_env()
app = create_app()

/**
 * バックエンド API の接続先解決（auth.ts / lib/line-link.ts が共有する単一の正本）。
 *
 * 以前はこの3ファイルがそれぞれ「未設定なら本番 API にフォールバックする」処理を重複して持っていた。
 * そのため `web/.env.local` の無い worktree で next dev と E2E を回すと、NextAuth の authorize()
 * （サーバー側）がテスト口座のログインや誤パスワードの連続投入を本番 API へ送り、本番のログイン
 * 試行の回数制限に開発者の IP が数えられるおそれがあった（2026-09-25 のセキュリティレビューで判明）。
 *
 * 未設定時は本番ビルドを含むどの環境でも本番 API へ接続せず、{@link BackendApiBaseNotConfiguredError}
 * を投げる（katadzuke-api.ts の `apiBase()` と同じ方針）。本番ビルドの未設定は `next build` の開始時に
 * web/next.config.ts が {@link assertBuildTimeBackendApiBase} で検出してビルドを失敗させる。Next は
 * `NEXT_PUBLIC_*` をビルド時にブラウザ・サーバー両方のバンドルへ値として埋め込むため、検査を通った
 * ビルドでは実行時に NEXT_PUBLIC_API_URL が未設定になることはない（Vercel はビルドが失敗した
 * デプロイに本番ドメインを割り当てないので、その間は直前のデプロイが配信を続ける）。
 *
 * 開発時（NODE_ENV が "production" 以外。next dev・node --test 等）は、設定された接続先のホストが
 * ループバック（{@link LOOPBACK_HOSTNAMES}）以外なら {@link RemoteBackendApiBaseInDevError} を投げる。
 * シェルや OS のユーザー環境変数、web/.env.local 等に残った API_URL / NEXT_PUBLIC_API_URL で
 * next dev が遠隔（本番を含む）を向く事故を防ぐため。検査は2か所で行う。
 * - next dev の起動時: web/next.config.ts が {@link assertDevServerBackendApiBases} で両方の変数を見て、
 *   外れていれば起動させない（ブラウザ側の katadzuke-api.ts が使う NEXT_PUBLIC_API_URL もここで止まる）。
 * - 呼び出し時: {@link resolveBackendApiBase} が実際に使う 1 件を見る（起動後に .env 系を書き換えた場合も止まる）。
 * 意図して遠隔（ステージング等）へ向けるときだけ {@link ALLOW_REMOTE_API_IN_DEV_ENV}=1（完全一致）で外せる。
 * ループバックの定義は E2E の接続先検査（web/e2e/helpers/local-target.ts）と共有する。
 *
 * 2026-09-27 まで本番ビルドだけは本番 API の URL（直書き）へフォールバックしていた。直書きの理由は
 * 「Vercel の環境変数を Sensitive にすると NEXT_PUBLIC_* がクライアントバンドルに埋め込まれない」
 * （2b1f223・2026-05-26）だったが、同日に次の3点で誤りと確かめて撤去した。
 * - Vercel 公式の変更履歴（2024-02-01）: "sensitive values can only be decrypted during builds"
 *   https://vercel.com/changelog/sensitive-environment-variables-are-now-available
 * - Sensitive の公式ドキュメントに埋め込みの制限は無い（制限は「作成後は読めない」と
 *   「Production・Preview のみ」）。https://vercel.com/docs/environment-variables/sensitive-environment-variables
 * - 実測: Vercel の NEXT_PUBLIC_API_URL は type=sensitive で、本番の公開 JS では直書きを持たない
 *   katadzuke-api.ts の `apiBase()` にその値が埋め込まれていた。
 * 直書きの URL は、移行で旧サービスを消した後に第三者が同じ名前を取れば、設定の欠落と重なったときに
 * ログインのパスワード等がそこへ送られうるため置かない。
 *
 * `process.env.API_URL` / `process.env.NEXT_PUBLIC_API_URL` / `process.env.NODE_ENV` /
 * `process.env.KATAZUKE_ALLOW_REMOTE_API_IN_DEV` は必ずこのリテラルの形で参照すること。Next はこの形の
 * 参照だけをビルド時に値へ置き換える（NEXT_PUBLIC_* と NODE_ENV）ため、分割代入
 * （`const { API_URL } = process.env`）や動的キー（`process.env[key]`）にすると、ブラウザ側に
 * バンドルされたコードでは常に未設定になる。
 *
 * このモジュールは Node の型除去（type stripping）で `backend-api-base.test.mts` と
 * web/e2e/helpers/local-target.ts から、また web/next.config.ts から直接 import されるため、enum・
 * namespace・コンストラクタ引数プロパティ（型除去の対象外の構文）は使わず、import も持たない（依存ゼロ）。
 */

/** 開発時に遠隔（ループバック以外）の接続先を許す環境変数名。値が "1" と完全一致のときだけ許す。 */
export const ALLOW_REMOTE_API_IN_DEV_ENV = "KATAZUKE_ALLOW_REMOTE_API_IN_DEV";

/**
 * ループバックとみなすホスト名（WHATWG URL の hostname 表記。IPv6 のループバックは角括弧付きの "[::1]"）。
 * 開発時の接続先の検査と、E2E の接続先の検査（web/e2e/helpers/local-target.ts）が共有する唯一の定義。
 * 拒否リストでなく許可リストにしているのは、本番・プレビュー等のホスト名は将来増えうるため。
 */
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** {@link resolveBackendApiBase} に渡す候補 1 件（環境変数名と値の組）。 */
export interface BackendApiBaseCandidate {
  readonly envVarName: string;
  readonly value: string | undefined;
}

/** {@link resolveBackendApiBase} に渡す実行環境（環境変数を直接読まないため、呼び出し側が渡す）。 */
export interface BackendApiBaseEnvironment {
  /** `process.env.NODE_ENV` の値。"production"（完全一致）以外は開発時として扱う。 */
  readonly nodeEnv: string | undefined;
  /** 開発時に遠隔の接続先を許すか（{@link isRemoteApiAllowedInDev} の結果を渡す）。 */
  readonly allowRemoteInDev: boolean;
}

/** バックエンド API の接続先が未設定のまま解決しようとしたときに投げる（本番ビルドを含む全環境）。 */
export class BackendApiBaseNotConfiguredError extends Error {
  constructor(envVarNames: readonly string[]) {
    super(
      `バックエンド API の接続先（${envVarNames.join(" / ")}）が未設定です。本番 API へ自動では接続しません。` +
        "ローカルでは web/.env.local に NEXT_PUBLIC_API_URL=http://localhost:8000/api/v1 を、" +
        "Vercel では Environment Variables に NEXT_PUBLIC_API_URL を設定してください" +
        "（web/.env.example・docs/ops/e2e.md）。",
    );
    this.name = "BackendApiBaseNotConfiguredError";
  }
}

/**
 * 開発時に、接続先がループバックの http(s) URL でないときに投げる。
 * 文言には環境変数名と origin だけを出し、値そのもの（パス・クエリ・認証情報）は出さない。
 */
export class RemoteBackendApiBaseInDevError extends Error {
  /**
   * @param envVarName 検査した環境変数名
   * @param reason 「{envVarName}」に続く理由（値を含めない。origin は可）
   */
  constructor(envVarName: string, reason: string) {
    super(
      `開発時の API 接続先 ${envVarName} ${reason}。開発時（next dev 等）は localhost / 127.0.0.1 / [::1] の ` +
        `API にだけ接続します。シェル・OS のユーザー環境変数・web/.env.local 等に残った ${envVarName} を` +
        `確かめてください（docs/ops/e2e.md）。意図して遠隔へ向けるときだけ ${ALLOW_REMOTE_API_IN_DEV_ENV}=1 を` +
        "付けてください。",
    );
    this.name = "RemoteBackendApiBaseInDevError";
  }
}

/** `next build` の開始時の検査（{@link assertBuildTimeBackendApiBase}）で NEXT_PUBLIC_API_URL が使えないときに投げる。 */
export class InvalidBuildTimeBackendApiBaseError extends Error {
  constructor(reason: string) {
    super(
      `next build を中止しました: ${reason}。詳しくは web/src/lib/backend-api-base.ts と web/.env.example を参照してください。`,
    );
    this.name = "InvalidBuildTimeBackendApiBaseError";
  }
}

/**
 * {@link ALLOW_REMOTE_API_IN_DEV_ENV} の値が "1" と完全一致のときだけ true を返す。
 * "true"・" 1"（前後空白）・"0"・"" は false 扱い（表記ゆれで誤って緩めないための厳密比較）。
 */
export function isRemoteApiAllowedInDev(flagValue: string | undefined): boolean {
  return flagValue === "1";
}

/**
 * 接続先（前後の空白を除いた値）がループバックの http(s) URL でなければ、その理由を返す（問題なければ null）。
 * 理由には値を含めない（ループバック以外のときだけ origin を含める）。スキームを省いた
 * "localhost:8000/…" は "localhost:" スキームの URL と解釈され origin が "null" になって分かりにくいので、
 * ホスト名より先にスキームを見る（E2E の local-target.ts と同じ順序）。
 */
function nonLoopbackReason(trimmedValue: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(trimmedValue);
  } catch {
    return "を URL として解釈できません（値は表示しません）";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "は http:// か https:// で始まる URL にしてください（値は表示しません）";
  }
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    return `がローカルではありません（${parsed.origin}）`;
  }
  return null;
}

/**
 * 呼び出し側が握りつぶす例外を、ログに残してから投げる。呼び出し側（auth.ts の backendLogin は
 * ServerUnavailableError に、LINE 交換は { ok: false } に置き換える）で原因が消えるため、ここで
 * 残さないと気付けない（本番では Vercel の関数ログに出る）。
 */
function logAndThrow(error: Error): never {
  console.error(`[backend-api-base] ${error.message}`);
  throw error;
}

/**
 * バックエンド API の接続先を解決する純関数（環境変数を直接読まない。テストから呼びやすくするため）。
 *
 * 開発時（`environment.nodeEnv` が "production" 以外）は、実際に使う候補（最初の空でない 1 件）が
 * ループバックの http(s) URL かを検査する（`environment.allowRemoteInDev` が true なら検査しない）。
 * 後ろの候補は使わないので見ない（next dev の起動時の検査が全候補を見る）。本番は next build の開始時に
 * 検査済みのため、ここでは見ない。
 *
 * @param candidates 優先順位順の候補列（先頭が最優先）
 * @param environment 実行環境（NODE_ENV と、開発時に遠隔を許すか）
 * @returns 解決できた接続先（末尾スラッシュなし）
 * @throws {RemoteBackendApiBaseInDevError} 開発時に、使う候補がループバックの http(s) URL でない場合
 * @throws {BackendApiBaseNotConfiguredError} 候補が全て未設定（undefined・空文字・空白のみ）の場合
 */
export function resolveBackendApiBase(
  candidates: readonly BackendApiBaseCandidate[],
  environment: BackendApiBaseEnvironment,
): string {
  for (const candidate of candidates) {
    const trimmed = candidate.value?.trim();
    if (!trimmed) continue;
    // 本番の判定は完全一致（Next は next build・next start で常に小文字の "production" を設定する。
    // 表記ゆれを本番扱いにすると開発時に遠隔を許してしまうので緩めない）。
    if (environment.nodeEnv !== "production" && !environment.allowRemoteInDev) {
      const reason = nonLoopbackReason(trimmed);
      if (reason !== null) logAndThrow(new RemoteBackendApiBaseInDevError(candidate.envVarName, reason));
    }
    // 末尾スラッシュ（1個・複数どちらも）を正規化する。動いている設定の結果は変わらず、
    // 壊れた設定（末尾スラッシュ付きの入力等）だけが直る。
    return trimmed.replace(/\/+$/, "");
  }
  return logAndThrow(new BackendApiBaseNotConfiguredError(candidates.map((c) => c.envVarName)));
}

/**
 * `next dev` の起動時に、設定されている接続先を全て検査する（web/next.config.ts が
 * `PHASE_DEVELOPMENT_SERVER` のときだけ呼ぶ）。{@link resolveBackendApiBase} は実際に使う 1 件しか
 * 見ないため、ブラウザ側（katadzuke-api.ts）が使う NEXT_PUBLIC_API_URL まで起動前に止めるにはここで
 * 全候補を見る必要がある。空の候補は飛ばす（未設定は従来どおり呼び出し時の例外）。
 * 遠隔を許しているとき（allowRemoteInDev）は止めず、ループバック以外の候補を origin だけ警告に出す。
 *
 * @param candidates 検査する候補（API_URL・NEXT_PUBLIC_API_URL）
 * @param allowRemoteInDev {@link isRemoteApiAllowedInDev} の結果
 * @throws {RemoteBackendApiBaseInDevError} 候補のいずれかがループバックの http(s) URL でない場合
 */
export function assertDevServerBackendApiBases(
  candidates: readonly BackendApiBaseCandidate[],
  allowRemoteInDev: boolean,
): void {
  for (const candidate of candidates) {
    const trimmed = candidate.value?.trim();
    if (!trimmed) continue;
    const reason = nonLoopbackReason(trimmed);
    if (reason === null) continue;
    if (!allowRemoteInDev) throw new RemoteBackendApiBaseInDevError(candidate.envVarName, reason);
    console.warn(
      `[backend-api-base] ${ALLOW_REMOTE_API_IN_DEV_ENV}=1 のため、開発時の API 接続先 ${candidate.envVarName} ` +
        `${reason}が、そのまま使います。`,
    );
  }
}

/**
 * `next build`（本番ビルド）の開始時に NEXT_PUBLIC_API_URL を検査する（web/next.config.ts が
 * `PHASE_PRODUCTION_BUILD` のときだけ呼ぶ）。次の場合にビルドを失敗させる。
 * - 未設定（undefined・空文字・空白のみ）。{@link resolveBackendApiBase} と同じ基準。
 * - http:// か https:// の URL として解釈できない（スキームを省いた "localhost:8000/…" を含む）。
 * - 認証情報（user:password@）を含む。NEXT_PUBLIC_* は公開される JS に埋め込まれるため。
 * 例外の文言には環境変数名だけを出し、値は出さない（ビルドログは Vercel・CI に残るため）。
 *
 * @param value `process.env.NEXT_PUBLIC_API_URL` の値
 * @throws {InvalidBuildTimeBackendApiBaseError} 上記のいずれかに当たる場合
 */
export function assertBuildTimeBackendApiBase(value: string | undefined): void {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new InvalidBuildTimeBackendApiBaseError(
      "NEXT_PUBLIC_API_URL が未設定です。NEXT_PUBLIC_* はビルド時に JS へ埋め込まれるため、ビルドの前に" +
        "設定が必要です（Vercel は Project Settings の Environment Variables、ローカルは web/.env.local）。" +
        "本番 API へ自動では接続しません",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidBuildTimeBackendApiBaseError(
      "NEXT_PUBLIC_API_URL を URL として解釈できません（値は表示しません）。http:// か https:// で始まる URL にしてください",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidBuildTimeBackendApiBaseError(
      "NEXT_PUBLIC_API_URL は http:// か https:// で始まる URL にしてください（値は表示しません）",
    );
  }
  if (parsed.username || parsed.password) {
    throw new InvalidBuildTimeBackendApiBaseError(
      "NEXT_PUBLIC_API_URL に認証情報（user:password@）が含まれています。NEXT_PUBLIC_* は公開される JS に" +
        "埋め込まれるため、含めないでください（値は表示しません）",
    );
  }
}

/**
 * サーバー側が見る接続先の候補（優先順: API_URL → NEXT_PUBLIC_API_URL）。{@link serverBackendApiBase} と
 * next dev の起動時の検査（web/next.config.ts）が同じ並びを使うための正本。
 */
export function serverBackendApiBaseCandidates(): readonly BackendApiBaseCandidate[] {
  return [
    { envVarName: "API_URL", value: process.env.API_URL },
    { envVarName: "NEXT_PUBLIC_API_URL", value: process.env.NEXT_PUBLIC_API_URL },
  ];
}

/** 呼び出し時点の実行環境（{@link resolveBackendApiBase} に渡す）。 */
function currentEnvironment(): BackendApiBaseEnvironment {
  return {
    nodeEnv: process.env.NODE_ENV,
    allowRemoteInDev: isRemoteApiAllowedInDev(process.env.KATAZUKE_ALLOW_REMOTE_API_IN_DEV),
  };
}

/**
 * バックエンド API の接続先（サーバー専用: NextAuth の authorize() や Route Handler から使う）。
 * API_URL を NEXT_PUBLIC_API_URL より優先する。
 */
export function serverBackendApiBase(): string {
  return resolveBackendApiBase(serverBackendApiBaseCandidates(), currentEnvironment());
}

/**
 * バックエンド API の接続先（ブラウザでも動くモジュール向け）。
 * ブラウザに届くのはビルド時に埋め込まれる `NEXT_PUBLIC_*` だけなので、サーバー専用の `API_URL` は見ない。
 * 同じ理由で {@link ALLOW_REMOTE_API_IN_DEV_ENV} もブラウザでは読めず、開発時のブラウザでは遠隔を
 * 常に拒否する（安全側。サーバー側・next dev の起動時の検査はフラグを読める）。
 *
 * 2026-09-27 に lib/api.ts を撤去したため、現在の呼び出し元はテストだけ。
 */
export function publicBackendApiBase(): string {
  return resolveBackendApiBase(
    [{ envVarName: "NEXT_PUBLIC_API_URL", value: process.env.NEXT_PUBLIC_API_URL }],
    currentEnvironment(),
  );
}

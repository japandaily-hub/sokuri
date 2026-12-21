/**
 * Content-Security-Policy-Report-Only の値を組み立てる（web/next.config.ts の headers() が使う）。
 *
 * いまは Report-Only（違反を報告するだけで何も止めない）。nonce は使わない。nonce はリクエストごとに
 * 変わるため、root layout で headers() を読む必要があり、静的に配信している大半のページが毎回の
 * サーバー描画に変わって CDN に載らなくなるため。そのため script-src は Next が出力する inline script
 * （RSC のペイロード。ページごとに内容が変わりハッシュで固定できない）向けに 'unsafe-inline' を許す。
 * enforce（Content-Security-Policy）へ移す前に、この点をどうするかを改めて決めること。
 *
 * ブラウザが直接通信する外部ホストを足すときは {@link BROWSER_CONNECT_ORIGINS} にも足す
 * （csp.test.mts が lib/ の接続先と突き合わせる）。
 *
 * next.config.ts と node --test から直接 import されるため、このモジュールは import を持たない。
 */

export const CSP_HEADER_NAME = "Content-Security-Policy-Report-Only";

export const CSP_REPORT_PATH = "/api/csp-report";

/** ブラウザから直接呼ぶ外部サービス（lib/postal-lookup.ts・lib/bank-lookup.ts）。 */
const BROWSER_CONNECT_ORIGINS = ["https://zipcloud.ibsnet.co.jp", "https://bank.teraren.com"];

export interface CspOptions {
  /** `NEXT_PUBLIC_API_URL`。API の通信と写真の配信（/api/v1/files/…）の許可に origin だけを使う。 */
  readonly apiUrl: string | undefined;
  /** next dev では、React の開発用コードが eval を使う。 */
  readonly isDev: boolean;
}

/** URL の origin。未設定・解釈できない値は null（直書きの接続先で補わない）。 */
function originOf(url: string | undefined): string | null {
  try {
    const { protocol, origin } = new URL(url?.trim() ?? "");
    return protocol === "http:" || protocol === "https:" ? origin : null;
  } catch {
    return null;
  }
}

export function buildCspHeaderValue({ apiUrl, isDev }: CspOptions): string {
  const apiOrigin = originOf(apiUrl);
  const api = apiOrigin ? [apiOrigin] : [];
  const directives: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["default-src", ["'self'"]],
    ["script-src", ["'self'", "'unsafe-inline'", ...(isDev ? ["'unsafe-eval'"] : [])]],
    // JSX の style={{…}} を多用しているため 'unsafe-inline' を許す
    ["style-src", ["'self'", "'unsafe-inline'"]],
    // blob: は写真・許可証画像のプレビュー（createObjectURL）、data: は CSS 内の SVG
    ["img-src", ["'self'", "data:", "blob:", ...api]],
    // 書体は next/font が自己ホストする
    ["font-src", ["'self'"]],
    ["connect-src", ["'self'", ...api, ...BROWSER_CONNECT_ORIGINS]],
    ["frame-src", ["'none'"]],
    ["frame-ancestors", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["object-src", ["'none'"]],
    ["report-uri", [CSP_REPORT_PATH]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

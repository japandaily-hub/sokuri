/**
 * CSP 違反レポートの受信（src/app/api/csp-report/route.ts の本体）。
 *
 * 認証の無い公開 POST なので、次を守る。
 * - 受けるのは `application/csp-report`（report-uri が送る形式）だけ。
 * - 本文は {@link MAX_BODY_BYTES} まで。超えた時点で読むのをやめる。
 * - ログは {@link LOG_WINDOW_MS} ごとに {@link MAX_LOGS_PER_WINDOW} 行まで。同じ内容は 1 回だけ。
 *   上限はサーバーのインスタンスごと（インスタンス間では共有しない）。
 * - ログに出すのは、違反した項目名・止められる先の origin・ページのパスだけ。クエリ（トークン等）、
 *   ID らしいパスの部分、script のサンプル、参照元、IP、UA は出さない。
 *
 * node --test から直接 import されるため、このモジュールは import を持たない。
 */

export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_LOGS_PER_WINDOW = 20;
export const LOG_WINDOW_MS = 60_000;

const DIRECTIVES: ReadonlySet<string> = new Set([
  "default-src", "script-src", "script-src-elem", "script-src-attr", "style-src", "style-src-elem",
  "style-src-attr", "img-src", "font-src", "connect-src", "frame-src", "frame-ancestors", "child-src",
  "worker-src", "manifest-src", "media-src", "object-src", "base-uri", "form-action",
]);

const BLOCKED_KEYWORDS: ReadonlySet<string> = new Set(["inline", "eval", "wasm-eval", "data", "blob"]);

export interface CspViolation {
  readonly directive: string;
  readonly blocked: string;
  readonly page: string;
}

/** パスのうち、英小文字とハイフンだけの部分は残し、それ以外（ID・トークン等）は ":x" に置き換える。 */
function redactPath(documentUri: unknown): string {
  if (typeof documentUri !== "string") return "?";
  try {
    const segments = new URL(documentUri).pathname.split("/").filter(Boolean).slice(0, 6);
    return "/" + segments.map((s) => (/^[a-z][a-z-]{0,29}$/.test(s) ? s : ":x")).join("/");
  } catch {
    return "?";
  }
}

/** 止められる先。URL は origin だけ、それ以外は決まった語かスキーム名だけにする。 */
function summarizeBlocked(blockedUri: unknown): string {
  if (typeof blockedUri !== "string" || blockedUri === "") return "?";
  if (BLOCKED_KEYWORDS.has(blockedUri)) return blockedUri;
  try {
    const { protocol, origin } = new URL(blockedUri);
    const isNetwork = ["http:", "https:", "ws:", "wss:"].includes(protocol);
    return (isNetwork ? origin : protocol).slice(0, 100);
  } catch {
    return "?";
  }
}

/** レポート本文を、ログに出してよい項目だけに絞る。出さないものは null。 */
export function summarizeCspReport(text: string): CspViolation | null {
  let report: unknown;
  try {
    report = (JSON.parse(text) as { "csp-report"?: unknown } | null)?.["csp-report"];
  } catch {
    return null;
  }
  if (typeof report !== "object" || report === null) return null;
  const fields = report as Record<string, unknown>;

  const rawDirective = fields["effective-directive"] ?? fields["violated-directive"];
  const directive = typeof rawDirective === "string" ? rawDirective.split(" ")[0] : "";
  if (!DIRECTIVES.has(directive)) return null;

  const blocked = summarizeBlocked(fields["blocked-uri"]);
  // ブラウザの拡張機能が起こす違反はサイト側で直せないので捨てる
  if (blocked.includes("extension")) return null;

  return { directive, blocked, page: redactPath(fields["document-uri"]) };
}

/** 本文を上限まで読む。超えたら null。 */
async function readLimited(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * レポート受信の処理を作る（ログの上限の状態を持つ。テストは時刻と出力先を差し替える）。
 * 応答に本文は返さない。
 */
export function createCspReportHandler(
  log: (line: string) => void = (line) => console.warn(line),
  now: () => number = () => Date.now(),
): (request: Request) => Promise<Response> {
  let windowStart = Number.NEGATIVE_INFINITY;
  const logged = new Set<string>();
  const reply = (status: number) => new Response(null, { status });

  return async (request) => {
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/csp-report") return reply(415);

    if (now() - windowStart >= LOG_WINDOW_MS) {
      windowStart = now();
      logged.clear();
    }
    // 上限に達した後は本文も読まない
    if (logged.size >= MAX_LOGS_PER_WINDOW) return reply(204);

    let text: string | null;
    try {
      text = await readLimited(request);
    } catch {
      return reply(204); // 送信の中断。レポートの収集はベストエフォート
    }
    if (text === null) return reply(413);

    const violation = summarizeCspReport(text);
    if (violation) {
      const line = JSON.stringify(violation);
      if (!logged.has(line) && logged.size < MAX_LOGS_PER_WINDOW) {
        logged.add(line);
        log(`[csp-report] ${line}`);
      }
    }
    return reply(204);
  };
}

import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import {
  assertBuildTimeBackendApiBase,
  assertDevServerBackendApiBases,
  isRemoteApiAllowedInDev,
  serverBackendApiBaseCandidates,
} from "./src/lib/backend-api-base";
import { buildCspHeaderValue, CSP_HEADER_NAME } from "./src/lib/csp";

/**
 * Next.js 設定。
 * セキュリティヘッダ・フィンガープリント抑制・将来の画像最適化基盤。
 * next build・next dev の開始時の API 接続先の検査は末尾の {@link nextConfigForPhase} を参照。
 */
const nextConfig: NextConfig = {
  reactStrictMode: true,

  // `X-Powered-By: Next.js` を抑制（フィンガープリント対策）
  poweredByHeader: false,

  // 静的画像最適化対象の許可ドメイン（外部画像追加時に拡張）
  images: {
    formats: ["image/avif", "image/webp"],
  },

  /**
   * 旧「アルバム一括査定」導線（/album, /album/submitted）の恒久リダイレクト。
   * 現行プロダクトは「カタヅケ（部屋ごと撮影 → /create）」へ移行済みで、
   * album フローは廃止。直URL・ブックマーク・検索/キャッシュ流入での迷い込みを塞ぐ。
   * - `permanent: true`（308）: 検索エンジンへ旧URL消滅を通知し評価を `/` へ集約する
   * - `/album/:path*`: submitted 等の配下も含めて一括で `/` へ寄せる
   * 注意: バックエンド（/api/v1/albums・albums テーブル）は本番適用済みのため不変更。
   */
  async redirects() {
    return [
      { source: "/album", destination: "/", permanent: true },
      { source: "/album/:path*", destination: "/", permanent: true },
    ];
  },

  /**
   * 全レスポンスへ付与するセキュリティヘッダ。
   * - HSTS: HTTPS 強制（subdomain 含む、preload 候補）
   * - nosniff: MIME スニッフィング抑止
   * - Referrer-Policy: クロスサイトリーク低減
   * - Permissions-Policy: camera は同一オリジンに限定（capture="environment" 使用のため）
   * - X-Frame-Options: clickjacking 対策（DENY）
   * - Content-Security-Policy-Report-Only: 違反の報告だけで何も止めない（src/lib/csp.ts）
   */
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(), geolocation=()",
          },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: CSP_HEADER_NAME,
            value: buildCspHeaderValue({
              apiUrl: process.env.NEXT_PUBLIC_API_URL,
              isDev: process.env.NODE_ENV !== "production",
            }),
          },
        ],
      },
    ];
  },
};

/**
 * phase ごとの設定を返す（Next は default export が関数なら phase を渡して呼ぶ）。
 * 検査の理由は web/src/lib/backend-api-base.ts の冒頭コメントを参照。
 *
 * - `next build`（PHASE_PRODUCTION_BUILD）: NEXT_PUBLIC_API_URL が未設定・不正なら throw して、
 *   ビルドを開始前に失敗させる。
 * - `next dev`（PHASE_DEVELOPMENT_SERVER）: API_URL・NEXT_PUBLIC_API_URL のうち設定されているものが
 *   ループバック（localhost / 127.0.0.1 / [::1]）以外なら throw して、起動させない
 *   （KATAZUKE_ALLOW_REMOTE_API_IN_DEV=1 のときは警告だけ）。
 * - `next start`（PHASE_PRODUCTION_SERVER）等: 検査しない（next start はビルド時に埋め込まれた値を使う）。
 *
 * Next は .env 系ファイル（web/.env.local 等）を読み込んでから設定ファイルを評価するので、それらの値も
 * ここで見える。
 */
export default function nextConfigForPhase(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD) {
    assertBuildTimeBackendApiBase(process.env.NEXT_PUBLIC_API_URL);
  } else if (phase === PHASE_DEVELOPMENT_SERVER) {
    assertDevServerBackendApiBases(
      serverBackendApiBaseCandidates(),
      isRemoteApiAllowedInDev(process.env.KATAZUKE_ALLOW_REMOTE_API_IN_DEV),
    );
  }
  return nextConfig;
}

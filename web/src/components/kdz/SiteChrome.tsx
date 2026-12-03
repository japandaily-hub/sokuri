"use client";

import { usePathname } from "next/navigation";
import { SiteHeader } from "./SiteHeader";
import { SiteFooter, Dock } from "./chrome";

/**
 * ルートに応じて共通ヘッダー/フッターを出し分ける。
 * 認証・フロー系（独自の最小ヘッダーを持つ画面）では共通クロムを抑止し、
 * 各ページが自前のヘッダーを描く。コンテンツ系は自動で共通クロムを得る。
 */
const BARE_PREFIXES = [
  "/login",
  "/signup",
  "/operator",
  "/create",
  "/password-reset",
  "/verify-email",
  // ログイン後のアプリ画面（独自のアプリヘッダー=ロゴ+通知ベル等をページ側で描く）
  "/mypage",
  "/applications",
  "/notifications",
  "/business",
  "/vendors",
  "/chat",
  "/schedule",
  "/review",
  "/result",
  // デザインレビュー H-1 対応: /cases も他のログイン後アプリ画面と同様に
  // 独自 AppHeader を描くため、マーケ用 SiteHeader/Dock/フッターを抑止する。
  "/cases",
  // デザインレビュー C-1 対応: /admin も内部ツール画面としてマーケ用
  // SiteHeader/Dock/フッター（LINEではじめる CTA）を抑止する。
  "/admin",
  // ペルソナ監査 L-1: /forbidden はログイン済みの利用者が権限不足で飛ばされる画面。共通ヘッダーの
  // 「ログイン／LINEではじめる」（未ログイン表示）を出さないため、ヘッダーは ForbiddenContent が自前で描く。
  "/forbidden",
];

/**
 * 法務文書ページ。ヘッダー（CTA を含む）とフッターは共通のまま描くが、
 * 追従する営業 CTA（Dock）は描かない。規約・ポリシーを確認しに来た読者に
 * マーケティング CTA が追従するのは印象が悪く、本文も 74px せり上がるため
 * （R4 ラウンド4 指摘 10）。下余白は katazuke.css の body:not(:has(.dock)) が外す。
 */
// ペルソナ第7周: /contact・/faq・/company も追加。問い合わせを書いている・質問を読んでいる・運営者を
// 確かめている最中に営業 CTA が追従すると「しつこい」と受け取られた（依頼者2人・AD が同じ指摘）。
// これらのページは本文末に自前の CTA を持つ。
const DOCKLESS_PREFIXES = ["/terms", "/privacy", "/legal", "/contact", "/faq", "/company"];

export { BARE_PREFIXES, DOCKLESS_PREFIXES };

export function SiteChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/";
  const bare = BARE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  const dockless = DOCKLESS_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  if (bare) return <>{children}</>;

  // 額装フレーム（.site-frame）はヘッダーの外側に描く。トップ（"/"）も共通クロムで描く（見本 v12）。
  return (
    <>
      <SiteHeader />
      <div className="site-frame">{children}</div>
      <SiteFooter />
      {/* key でルート毎に再マウントし、.hero-cta 監視の表示状態を必ずリセットする */}
      {dockless ? null : <Dock key={pathname} />}
    </>
  );
}

"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Ic } from "./Icons";
import { KdzLogo } from "./Logo";

/** 共通フッター（デザイン .footer / 4カラム）。リンクは本番ルートへ接続。 */
export function SiteFooter() {
  return (
    <footer className="footer">
      <div className="container">
        <div className="footer-grid">
          <div>
            {/* フッターは生成りの地のため反転しない（ワードマークは墨のまま） */}
            <Link href="/" className="logo footer-logo" aria-label="カタヅケ">
              <KdzLogo size={22} />
            </Link>
            <p className="about">
              {/* 8周目: 「マッチング」「競い合う」が高齢のペルソナに通じなかった。トップの見出しと同じ言い方にした */}
              家じゅうの不用品を写真でまとめて出品し、買い取る業者を金額を見て選べるサービスです。選ぶまで、業者から連絡は来ません。
              {/* ペルソナ第10周: スマホで「東京・／千葉」と地名の途中で折れていた。地名のまとまりを折り返し禁止にする */}
              <span className="nw">東京・千葉・埼玉・神奈川</span>に対応しています。
            </p>
          </div>
          <div>
            <h5>サービス</h5>
            <ul>
              {/* トップの区画 id は daily（使い方）/trust/fee/founder。ここを変えるときは app/page.tsx も見る */}
              <li><Link href="/#daily">使い方</Link></li>
              <li><Link href="/create">出品する</Link></li>
              <li><Link href="/photo-guide">撮影ガイド</Link></li>
              <li><Link href="/examples">利用イメージ</Link></li>
            </ul>
          </div>
          <div>
            <h5>安心・サポート</h5>
            <ul>
              <li><Link href="/#trust">安心の取り組み</Link></li>
              <li><Link href="/#fee">料金</Link></li>
              <li><Link href="/faq">よくある質問</Link></li>
            </ul>
          </div>
          <div>
            <h5>カタヅケについて</h5>
            <ul>
              <li><Link href="/#founder">運営者</Link></li>
              <li><Link href="/company">運営者情報</Link></li>
              {/* ペルソナ第13周: 12字を1行に保つ（.footer .nw = nowrap。列幅は katazuke.css の .footer-grid で確保） */}
              <li><Link href="/legal" className="nw">特定商取引法に基づく表記</Link></li>
              <li><Link href="/privacy">プライバシーポリシー</Link></li>
              <li><Link href="/terms">利用規約</Link></li>
              <li><Link href="/contact">お問い合わせ</Link></li>
            </ul>
          </div>
          {/* ラウンド5 指摘（1/2/3・3視点が同一指摘）: 業者向けの入口が「カタヅケについて」に
              紛れ、業者利用規約（/terms#biz）への導線がサイト内のどのページにも無かった
              （/terms 本文の相互リンクだけが唯一の入口）。業者の列として独立させる。 */}
          <div>
            <h5>業者の方へ</h5>
            <ul>
              <li><Link href="/business">業者登録</Link></li>
              <li><Link href="/operator/login">業者ログイン</Link></li>
              <li><Link href="/terms#biz">業者利用規約</Link></li>
            </ul>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© 2026 カタヅケ</span>
          {/* ペルソナ第10周: 「（順」の「順」に橙色の縦線が出て文字化けに見えた。CSS・疑似要素・区切り線には橙の指定が無く、
              細い字画に出る ClearType のサブピクセル・フリンジ（katazuke.css .footer の R4 ラウンド4 の記録と同じ現象）。
              全角の（）の隣で字画が画素の境目に乗るため目立つ。カッコをやめ「順次拡大予定」（/faq と同じ言い方）と文を分けて
              字の位置を変え、下の CSS で文字を 16px・500 にして細い字画を太らせ、グレースケール描画の層に載せる。 */}
          <span className="nw">東京都・千葉県・埼玉県・神奈川県に対応</span>
          <span className="nw">順次拡大予定</span>
        </div>
      </div>
    </footer>
  );
}

/** Dock を出し始める縦スクロール量（px）。1画面目の下端を覆わないための余裕（ペルソナ第12周） */
const DOCK_SHOW_AFTER_PX = 120;

/**
 * モバイル追従CTA（デザイン .dock）。860px 以下で表示。
 * ヒーロー CTA（.hero-cta）とページ内の LINE ボタン（.btn-line）のいずれかが画面内にある間は
 * 同じ CTA が上下に二枚並ぶため .dock--hidden で隠す（BRIEF §1.8／/contact で二重表示を実測）。
 * 対象が無いページでは常時表示。表示/非表示のみなので reduced-motion でも動作させる。
 * ルート遷移でリセットするため SiteChrome 側は key={pathname} で再マウントする（effect 内 setState を避ける）。
 * ペルソナ第12周: 縦に 120px 以上スクロールするまでは出さない（1画面目の下端の本文を覆わない）。
 */
export function Dock({
  // 2026-09-15 ユーザー指示: LINEログイン後の着地先を /create から /mypage へ変更
  // （page.tsx のヒーロー/中段/下部CTAと同じ理由）。
  href = "/login?callbackUrl=%2Fmypage",
  // ペルソナ第7周: ヒーローの「LINEではじめる（無料）」と文言をそろえる（AD「主ボタンの文言がページごとに違う」）
  label = "LINEではじめる（無料）",
  sub = "規約に同意のうえ登録・ログイン",
}: { href?: string; label?: string; sub?: string }) {
  const [ctaInView, setCtaInView] = useState(false);
  // ペルソナ第12周: 1画面目では Dock を出さない。固定の LINE バーが1画面目の下端で本文（写真・最後の行）を覆っていた。
  // 縦に DOCK_SHOW_AFTER_PX 以上スクロールしてから出す。既存の「CTA が画面内の間は隠す」と両立（どちらかが真なら隠す）。
  // スクロール監視は passive ＋ requestAnimationFrame で1フレームに1回だけ。しきい値をまたいだときだけ state が変わる。
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      setScrolled(window.scrollY >= DOCK_SHOW_AFTER_PX);
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(update);
    };
    update(); // 再読込でスクロール位置が復元されている場合に備え、初回に1度判定する
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, []);
  useEffect(() => {
    if (!("IntersectionObserver" in window)) return;
    // .dock 自身の中の .btn-line は対象外（自分を見て自分を隠す無限往復を避ける）
    const targets = Array.from(
      document.querySelectorAll<HTMLElement>(".hero-cta, .btn-line")
    ).filter((el) => !el.closest(".dock"));
    if (targets.length === 0) return;
    const inView = new Set<Element>();
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) inView.add(e.target);
          else inView.delete(e.target);
        });
        setCtaInView(inView.size > 0);
      },
      { threshold: 0 }
    );
    targets.forEach((t) => io.observe(t));
    return () => io.disconnect();
  }, []);
  return (
    <div className={`dock${ctaInView || !scrolled ? " dock--hidden" : ""}`}>
      <Link href={href} className="btn btn-line">
        {/* 緑タイルは意味を持たない装飾（アクセシブル名はラベル＋補足のテキストが担う） */}
        <span className="btn-line__tile" aria-hidden="true" />
        <span className="btn-line__body">
          <span className="btn-line__label">{label}</span>
          <span className="btn-line__sub">{sub}</span>
        </span>
        <Ic name="arrow" className="btn-line__arr" />
      </Link>
    </div>
  );
}

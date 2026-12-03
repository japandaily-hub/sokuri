import Link from "next/link";

/** LINE ログイン後の着地先は /mypage（chrome.tsx の Dock・SiteHeader と同じ）。 */
export const LISTING_LINE_HREF = "/login?callbackUrl=%2Fmypage";
export const LISTING_EMAIL_SIGNUP_HREF = "/signup";

/**
 * 売りたい方の入口（LINE 緑ボタン → 補足1行 → 枠線のメール登録）。
 * トップ・モデルケース・会社概要・業者一覧で同じ組を出すため1か所にまとめた（ペルソナ第3周の統合）。
 * アイコンは置かない（緑地＋白吹き出しは LINE アプリの模倣になるため。katazuke.css の方針）。
 * @param className 外枠のクラス（ページごとの余白・配置。トップは Dock 監視用の .hero-cta を含める）
 * @param noteClassName 補足1行のクラス
 * @param lead 外枠の先頭に置く1行（業者一覧の取り下げ案内など）
 */
export function ListingCta({
  className,
  noteClassName,
  lead,
}: {
  className: string;
  noteClassName: string;
  lead?: React.ReactNode;
}) {
  return (
    <div className={className}>
      {lead}
      <Link href={LISTING_LINE_HREF} className="btn btn-line">
        <span className="btn-line__body">
          <span className="btn-line__label">LINEではじめる（無料）</span>
          <span className="btn-line__sub">規約に同意のうえ登録・ログイン</span>
        </span>
      </Link>
      <p className={noteClassName}>
        {/* ペルソナ第11周(5): vendors だけ補足が1行に詰まっていた。2文はそれぞれ block にして、どのページでも2行に固定する */}
        <span className="nw" style={{ display: "block" }}>LINEの名前は業者に伝わりません。</span>
        <span className="nw" style={{ display: "block" }}>登録しただけでは業者に何も届きません。</span>
      </p>
      <Link href={LISTING_EMAIL_SIGNUP_HREF} className="btn btn-ghost">
        メールアドレスで登録する
      </Link>
    </div>
  );
}

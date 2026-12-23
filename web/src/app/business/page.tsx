"use client";

/**
 * 業者向けLP（/business）。
 * デザイン正典: docs/design_handoff_katazuke/業者向け.html を Next.js 化。
 * - 独自ヘッダー（業者ナビ + #register CTA + モバイルメニュー）。共通 SiteChrome は付かない（BARE_PREFIXES 対象）。
 * - ページ内アンカー（#merit/#flow/#requirements/#faq/#register）はグローバル scroll-behavior:smooth で滑らかにスクロール。
 * - 登録フォームは "use client" + useState で送信検証 → POST /operator-applications → 完了表示。
 * client component のため export const metadata は置かない（SEOはレイアウト側で担保）。
 */

import "./business.css";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Ic } from "@/components/kdz/Icons";
import { KdzLogo } from "@/components/kdz/Logo";
import { Notice } from "@/components/kdz/Notice";
import { Reveal, RevealLines } from "@/components/kdz/interactions";
import { submitOperatorApplication, toDisplayMessage } from "@/lib/katadzuke-api";
import { VENDOR_CASES, VENDOR_CASE_NOTE } from "@/lib/model-cases";
import { VENDOR_CATEGORY_NAMES } from "@/lib/categories";
import { useBankSuggestions, useBranchSuggestions } from "@/lib/bank-lookup";
import { firstErrorKey, formErrorSummary } from "@/lib/form-errors";

/**
 * 銀行名・支店名のオートコンプリート入力欄（bank.teraren.com 公開APIの候補を表示）。
 * postal-lookup と同じ「入力の補助」の思想: 候補が取得できない・0件でも、
 * 通常の <input> と同じように自由入力を続けられる（何も表示しないだけ）。
 */
function BankAutocompleteInput({
  id,
  value,
  onChange,
  onSelect,
  suggestions,
  loading,
  placeholder,
  hasError,
  errorId,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  onSelect: (suggestion: { code: string; name: string }) => void;
  suggestions: { code: string; name: string }[];
  loading: boolean;
  placeholder?: string;
  hasError?: boolean;
  /** 誤りがあるときの、エラー文の id。 */
  errorId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const listboxId = `${id}-listbox`;

  useEffect(() => {
    setHighlight(-1);
  }, [suggestions]);

  useEffect(() => {
    if (!open) return;
    const onDocPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocPointerDown);
    return () => document.removeEventListener("mousedown", onDocPointerDown);
  }, [open]);

  const commit = (s: { code: string; name: string }) => {
    onSelect(s);
    setOpen(false);
  };

  return (
    <div className="bank-autocomplete" ref={wrapRef}>
      <input
        type="text"
        id={id}
        name={id}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={open && suggestions.length > 0}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-invalid={hasError || undefined}
        aria-describedby={errorId}
        aria-activedescendant={highlight >= 0 ? `${id}-option-${highlight}` : undefined}
        className={hasError ? "has-error" : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          if (suggestions.length > 0) setOpen(true);
        }}
        onBlur={(e) => {
          // Tab等でフォーカスが自コンポーネント外へ移った場合は候補を閉じる。候補クリックは
          // onMouseDown(preventDefault)で先に確定させているため、ここでの close と競合しない。
          if (wrapRef.current && wrapRef.current.contains(e.relatedTarget as Node)) return;
          setOpen(false);
        }}
        onKeyDown={(e) => {
          if (!open || suggestions.length === 0) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setHighlight((h) => (h + 1) % suggestions.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setHighlight((h) => (h <= 0 ? suggestions.length - 1 : h - 1));
          } else if (e.key === "Enter") {
            if (highlight >= 0) {
              e.preventDefault();
              commit(suggestions[highlight]);
            }
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      />
      {open && suggestions.length > 0 ? (
        <ul className="bank-autocomplete-list" role="listbox" id={listboxId}>
          {suggestions.map((s, i) => (
            <li
              key={s.code}
              id={`${id}-option-${i}`}
              role="option"
              aria-selected={i === highlight}
              className={`bank-autocomplete-option${i === highlight ? " is-active" : ""}`}
              onMouseDown={(e) => {
                // クリックより先に input の blur が発火し候補が消えてしまうため mousedown で確定する。
                e.preventDefault();
                commit(s);
              }}
              onMouseEnter={() => setHighlight(i)}
            >
              {s.name}
            </li>
          ))}
        </ul>
      ) : null}
      {loading ? <div className="field-hint">候補を検索しています…</div> : null}
    </div>
  );
}

/** 共通スプライトに send が無いため inline 用の紙飛行機アイコン。 */
function SendIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={18}
      height={18}
      className={`biz-send-ic${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    >
      <path d="M22 2L11 13" />
      <path d="M22 2L15 22l-4-9-9-4 20-7z" />
    </svg>
  );
}

/** ヘッダー/モバイル共通ナビ（ページ内アンカー） */
const NAV: { href: string; label: string }[] = [
  { href: "#merit", label: "参加メリット" },
  /* ペルソナ第7周: 登録の流れ（申込→入札開始）を案件の流れの手前に置いたため、ナビにも足す */
  { href: "#signup-flow", label: "登録の流れ" },
  { href: "#flow", label: "入札の流れ" },
  { href: "#requirements", label: "登録要件" },
  { href: "#faq", label: "よくある質問" },
  /* ペルソナ第11周: 個人事業の運営者を確かめたい業者のため、運営者情報（/company）へのリンクをナビに足す */
  { href: "/company", label: "運営者情報" },
];

/** 数値帯（事実ベースのサービス条件のみ。計測実績風の数値は景表法（優良誤認）回避のため
 *  実データ集計が配線されるまで掲載しない） */
const STATS: { num: string; unit: string; label: ReactNode }[] = [
  /* R4 E.2-2: 業者が最初に見る数字を「下見0回」にする（下見の空振りが最大の痛点のため）。
     2026-09-18: 業者向け料金は公開ページに載せない方針のため「初期費用・月額費用 0円」「手数料 8%」の 2 項目を外した。 */
  /* 第3周 PDCA（美咲 #3）: 「0回」が実績ゼロの告白に読まれた。仕様を肯定形で「不要」と書く。 */
  { num: "不要", unit: "", label: "下見・現地調査" },
  /* 第3周 PDCA: スマホの2列で「神奈／川」と語中で割れたため、都県名ごとに折り返し禁止にして「・」の後ろでだけ折る。 */
  {
    num: "4",
    unit: "都県",
    label: (
      <>
        <span className="nw">東京</span>・<span className="nw">千葉</span>・<span className="nw">埼玉</span>・
        <span className="nw">神奈川</span>
      </>
    ),
  },
  /* ペルソナ第3周: 「12カテゴリ」は中身が無く、数の根拠もコードに無かった。業者プロフィールで選べる取扱カテゴリ
     （lib/categories.ts VENDOR_CATEGORY_NAMES、「その他」を含む）の数に直し、品目名は帯の下に並べる（BIZ_CATEGORY_NAMES）。 */
  { num: String(Object.keys(VENDOR_CATEGORY_NAMES).length), unit: "カテゴリ", label: "取扱カテゴリ（プロフィールで選択）" },
];

/** 取扱カテゴリの品目名（lib/categories.ts の表示名。「その他」は末尾）。 */
const BIZ_CATEGORY_NAMES = Object.values(VENDOR_CATEGORY_NAMES);

/** 仕入れる3つの理由（画像付き3カラム）。効果の断定は避け、条件と手順で説明する。 */
const REASONS: { n: string; h: ReactNode; p: string }[] = [
  {
    n: "01",
    h: "まとめ買取で、1回の訪問にまとまる",
    p: "ユーザーは一軒分の不用品を、部屋ごとに撮ってまとめて出品します。1回の訪問でまとまった点数を見られるため、1点ずつ集める買取に比べて移動・交渉のコストを削減しやすくなります。",
  },
  {
    n: "02",
    /* r2 L6 是正: 3カラム幅で「写真と品目から、下／見なしで…」と語中改行されるため、
       「下見なし」だけを折り返し禁止にして読点で割れるようにする（text-wrap:balance と併用）。 */
    h: (
      <>
        写真と品目から、<span className="nw">下見なし</span>で入札できる
      </>
    ),
    p: "出品情報は写真・品目・地域（都道府県・市区町村）・住居情報などで構成。現物確認の前に買取総額の入札ができるため、下見の移動コストがかかりません。入札はすべてユーザーに一覧で提示されます。",
  },
  {
    n: "03",
    h: "入札制で、自社の基準に合う案件だけ選べる",
    p: "複数業者が買取総額で競う入札制。過度な価格競争ではなく、出品された品物全体の価値に対して金額を提示できます。自社の買取基準や対応エリアに合った案件だけに入札可能です。",
  },
];

/** 安心して参加できる理由（01〜03・ヘアラインリスト）。
 *  第3周 PDCA: 「3つの理由」の 01〜03 の下で 04〜06 と続き数が合わなかったため、別見出しの側は 01 から振り直す。 */
const ASSURANCES: { n: string; h: string; p: string }[] = [
  {
    n: "01",
    h: "一斉の営業電話なし",
    p: "ユーザーへ連絡できるのは、選ばれた業者のみ。無駄な営業電話をかける必要がなく、成約に進んだユーザーとだけ丁寧にやりとりできます。信頼関係を築きやすい環境です。",
  },
  {
    // 第5周 PDCA: 「料金は個別にご案内」が安心の理由に並ぶと、料金が出ていないこと自体が理由に読めた
    // （依頼者ペルソナ）。料金の案内は登録要件・申込フォームの注記に残し、ここは依頼者・業者の双方に効く
    // 減額のルールに差し替える。根拠: web/src/app/terms/TermsTabs.tsx:287（業者利用規約 第5条）。
    n: "02",
    h: "提示額を下げるときは、ユーザーの了解が必要",
    p: "提示した買取金額を下回る変更は、訪問時に品物を確認し、理由を明示したうえでユーザーの了解を得た場合にのみ可能です。一方的な減額はできないため、ユーザーも安心して業者を選べます。",
  },
  {
    /* ペルソナ第7周: 旧03「三者に喜びと安心を（三方よしだから長く安定する）」は根拠の書けない理念文だったため、
       規約に書かれた事実（選ばれなかった入札の扱い）に差し替えた。
       根拠: web/src/app/terms/TermsTabs.tsx:281（業者利用規約 第4条「選択されなかった入札には自動でお断り通知が送られ、ユーザーの連絡先は開示されません」）。 */
    n: "03",
    h: "選ばれなかった入札は、自動でお断りになる",
    p: "選ばれなかった入札には、自動でお断りの通知が送られます。ユーザーの連絡先は開示されないため、お断りになった案件でユーザーへ連絡することはできません。",
  },
];

/** 業者視点のフロー（4ステップ）。
 *  r5 #2/#15/#21/#34: 旧 3D アイコン（how-camera・how-trend・how-crown・how-truck）を外した。
 *  理由は3つ: ①素材集の借り物に見え、他ページのフォトリアル生活空間シリーズから浮いていた
 *  ②「選ばれる＝王冠」は「ユーザーが1社を選択」と結び付かない広告表現 ③右肩上がりの棒グラフを
 *  買取総額の近傍に置くと、集計統計を出さない方針の隣で成果の上昇を示唆する（有利誤認の入口）。
 *  差し替え素材（入札票が並ぶ机上・1枚だけ選ばれた札）は今回の画像セットに無いため、
 *  #15 の代替どおり番号＋見出し＋本文のヘアラインリストにして情報量は落とさない。 */
/* ペルソナ第4周: 登録の流れ（REG_FLOW 1〜5）に続く通し番号 6〜9（2枚に分かれて見えたため1本にした）。 */
const FLOW: { n: string; h: string; p: string }[] = [
  { n: "6", h: "案件を確認", p: "出品された案件の写真・品目リストを確認し、入札する案件を選びます。" },
  { n: "7", h: "買取総額で入札", p: "出品された品物すべてに対して、買取総額を提示します。" },
  { n: "8", h: "ユーザーが1社を選択", p: "すべての入札がユーザーに提示され、ユーザーが見比べて1社を選びます。選ばれると連絡先が開示されます。" },
  { n: "9", h: "訪問・引き取り", p: "成約後に訪問日時を決定。まとめて引き取りを行います。" },
];

/** 登録要件
 *  ペルソナ第7周: 盾・人・タグの汎用アイコン枠は意味を足さない飾りだったため撤去し、見出しと本文と罫線だけで組む。 */
const REQUIREMENTS: { h: string; p: string }[] = [
  { h: "古物商許可証", p: "古物営業法に基づく古物商許可を取得していること。登録の審査で、ご提出いただく許可証の画像と許可番号を確認します。" },
  { h: "法人または個人事業主", p: "事業として買取・リユースを営んでいること。個人での副業・転売目的の登録はお断りしています。" },
  { h: "対応エリア内での訪問買取", p: "東京都・千葉県・埼玉県・神奈川県のいずれかで訪問買取ができること。" },
  /* N-6（2周目監査・中）: 「特定商取引法の遵守…審査時に確認」は削除した。運営の審査画面・API に特商法・法定書面を
     確認する項目は無く、審査で見ているのは許可証の画像と許可番号だけ（H-5 と同じ型の過大記載になる）。
     確認するなら審査のチェック項目を実装してから書くこと。 */
];

/** 登録の流れ（申込から入札開始まで）。ペルソナ第7周: 登録後に何をするかが送信後の完了画面にしか無かったため、
 *  案件の流れ（FLOW）の手前に、実装どおりの順で置く。
 *  根拠: ①申込の送信＝submitOperatorApplication（lib/katadzuke-api.ts）・必須14項目は下の REQUIRED_KEYS
 *  ②承認で招待コードが新規発行され承認メールが送られる＝lib/katadzuke-api.ts:1481（adminApproveOperatorApplication）
 *  ③招待コードは任意・入力すると申込と対応づけられる＝operator/signup/page.tsx:165-185、backend app/api/v1/endpoints/auth.py:444-500
 *  ④許可証の画像提出＝operator/profile/page.tsx:44・576-578（JPG/PNG/WEBP・10MBまで）
 *  ⑤提出と運営の承認後に active になり閲覧・入札可（それまでは 403 approval_required）＝auth.py:455-461、lib/katadzuke-api.ts:1626-1629。
 *  「3営業日以内」は従来から本ページにある記載（FAQ・フォーム冒頭）と同じ。 */
const REG_FLOW: { n: string; h: string; p: string }[] = [
  { n: "1", h: "申込フォームを送信", p: "会社情報・古物商許可番号・口座情報（申込内容の確認用）などを入力して送信します（必須14項目）。" },
  { n: "2", h: "運営が確認し、承認メールが届く", p: "内容を確認のうえ、3営業日以内にメールでご連絡します。承認されると、承認メールで招待コードが届きます。" },
  { n: "3", h: "アカウントを作成", p: "業者アカウントを作成します。招待コードは任意で、入力するとお申し込みと対応づけられます。" },
  { n: "4", h: "古物商許可証の画像を提出", p: "アカウント作成後、プロフィール画面から許可証の画像をアップロードします（JPG・PNG・WEBP、10MBまで）。" },
  { n: "5", h: "運営の承認後、閲覧・入札", p: "運営が許可証を確認して承認すると、案件の閲覧と入札ができるようになります。" },
];

/** 業者向けFAQ（このページ内の BizFaq で描画。ペルソナ第11周: 共通 FaqAccordion は同時に1問しか開けないため） */
const FAQ_ITEMS = [
  /* ペルソナ第7周: 「個別にご案内」が hero・FAQ・口座ブロックで繰り返され、隠しているように読めたため、
     料金の説明はここ1か所に集約した。書くのは規約にある事実だけ。
     根拠: web/src/app/terms/TermsTabs.tsx:270-273（業者利用規約 第3条「料金・契約条件は、運営者が別途定め、登録のお申し込み後に登録業者へ個別に通知する」
     「料金が発生する場合、運営者はその条件を事前に登録業者へ通知し、登録業者が確認できる状態にしたうえで適用します」）。
     「お申し込みの時点で請求が発生することはありません」は、料金の通知が申込後であること（同条）から導かれる従来の記載を移したもの。
     オープニングキャンペーン中は無料（2026-12-23 運営決定。安定後に業者から利用料を徴収する）。率・終了日は未定のため書かない。問い合わせ先は /contact?category=partner（種別「業者登録・提携について」を
     選んだ状態で開く。許可リストは contact/page.tsx の PRESETTABLE_CATEGORIES）。 */
  {
    q: "料金はいくらですか？",
    a: (
      <>
        オープニングキャンペーン中は、カタヅケの利用料は無料です。キャンペーンの終了後は、業者の方からプラットフォーム利用料をいただく予定です。料金が発生する場合は、適用する前にその条件を通知し、確認できる状態にします（
        <Link href="/terms#tb-3">業者利用規約 第3条</Link>
        ）。終了の時期と金額は、まだ決まっていません。
        <br />
        <Link href="/contact?category=partner" className="biz-ask-link">料金・契約条件を先に問い合わせる</Link>
      </>
    ),
  },
  { q: "古物商許可がなくても登録できますか？", a: "いいえ。カタヅケへの業者登録には、有効な古物商許可証が必要です。許可取得後に改めてお申し込みください。" },
  { q: "入札した案件は、すべてユーザーと連絡を取れますか？", a: "ユーザーが届いた入札を見比べて1社を選びます。選ばれた場合のみ連絡先が開示され、取引に進めます。選ばれなかった入札は自動でお断りとなり、ユーザーへの連絡はできません。" },
  { q: "入札した金額はあとから変更できますか？", a: "ユーザーが業者を選ぶまでの間、案件詳細から入札額を引き上げられます。引き上げは現在の自社の入札額より1,000円以上高い金額で、1つの入札につき20回までです（引き下げはできません）。他社の入札額は匿名で表示されます（社名・コメントは非開示）。" },
  { q: "他社の入札額は見えますか？", a: "案件詳細で「現在の最高額」と、匿名化された他社の入札額（社名・コメントは非開示）を確認できます。自社の入札が最高額でない場合は、最高額との差額も表示されます。" },
  { q: "エリア外の案件に入札できますか？", a: "現在は東京都・千葉県・埼玉県・神奈川県が対応エリアです。エリア外への訪問買取は受け付けていません。" },
  { q: "最終的な買取額は入札額と異なってもいいですか？", a: "提示した買取金額を下回る変更は、訪問時に品物を確認し、理由を明示したうえでユーザーの了解を得た場合にのみ可能です。ユーザーの同意なく一方的に減額することはできません。" },
  { q: "審査にはどのくらい時間がかかりますか？", a: "お申し込みから通常3営業日以内に審査結果をご連絡します。古物商許可証の確認が必要なため、書類に不備がある場合は時間がかかることがあります。" },
  // r10 H2 是正: 業者向けの支払いの説明がどこにも無かった。
  // ペルソナ第3周: 「成約後にご案内します」だけでは誰が誰に払うか分からなかったため、規約・表記にある事実だけを足し、
  // 未決定の部分は未決定と書く。根拠: terms/TermsTabs.tsx:168（運営者は買取取引の当事者にならない）、legal/page.tsx:66,183,228-236
  // （買取を行うのは登録業者・支払い方法と時期は成約後にチャットで確認）、privacy/page.tsx:178-184（運営が代金を受け取る・送金するとは書かない／
  // 業者の振込先口座は申込内容の確認にのみ使う）。決済方針は法務確認後の確定まで断定しない。
  {
    q: "買取代金は、誰がどのように支払いますか？",
    a: (
      <>
        買取を行うのは登録業者で、運営者（カタヅケ運営事務局）は買取取引の当事者ではありません（
        <Link href="/terms#tu-2">利用規約 第2条</Link>
        ）。代金の支払い方法と時期は、成約後に取引画面のチャットでユーザーとご確認ください。ご不明な点は運営へお問い合わせください。申込時にお預かりする口座情報は、現時点では代金の受け取りには使いません。
      </>
    ),
  },
  // r5 #30: 評価・口コミは成約したユーザーの投稿をそのまま掲載する方針のため、掲載される側から
  // 「事実と異なる投稿の扱い」が読めなかった（店の看板を預ける判断ができない）。
  // 削除の断定は運用として確認できていないので、受付窓口があることだけを書く。
  { q: "事実と異なる口コミが投稿された場合は？", a: "評価・口コミは、成約したユーザーの投稿をそのまま掲載する方針です。そのうえで、事実と異なる内容が含まれるとお考えの場合は、お問い合わせから内容をお知らせください。運営が個別に確認します。" },
];

/** ペルソナ第11周: 最初から開いておく質問（料金・買取代金の支払い者）。業者が最初に知りたい2点のため。 */
const FAQ_DEFAULT_OPEN_QS = ["料金はいくらですか？", "買取代金は、誰がどのように支払いますか？"];
const FAQ_DEFAULT_OPEN: number[] = FAQ_ITEMS.map((it, i) => (FAQ_DEFAULT_OPEN_QS.includes(it.q) ? i : -1)).filter((i) => i >= 0);
const PAYMENT_FAQ_INDEX = FAQ_ITEMS.findIndex((it) => it.q === "買取代金は、誰がどのように支払いますか？");

/** 共通 FaqAccordion と同じ見た目（.faq-list / .faq-item / .faq-q / .faq-a）で、複数の質問を同時に開ける版。
 *  状態は親（BusinessPage）が持つ。口座ブロックからの「買取代金」へのリンクが、開閉を切り替えずに開くだけにするため。 */
function BizFaq({ open, onToggle }: { open: number[]; onToggle: (i: number) => void }) {
  return (
    <div className="faq-list">
      {FAQ_ITEMS.map((it, i) => {
        const isOpen = open.includes(i);
        return (
          <div key={i} className={`faq-item${isOpen ? " open" : ""}`}>
            <button type="button" className="faq-q" aria-expanded={isOpen} onClick={() => onToggle(i)}>
              <span className="qmark">Q</span>
              <span style={{ flex: 1 }}>{it.q}</span>
              <Ic name="chev" className="chev" />
            </button>
            <div className="faq-a" style={{ maxHeight: isOpen ? 900 : 0 }}>
              <div className="faq-a-inner">{it.a}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

type FormState = {
  company: string;
  rep: string;
  repName: string;
  registeredAddress: string;
  email: string;
  phone: string;
  bizType: string;
  area: string;
  cats: string;
  message: string;
  licenseNumber: string;
  invoiceNumber: string;
  bankName: string;
  branchName: string;
  accountType: string;
  accountNumber: string;
  accountHolder: string;
  agree: boolean;
};

const EMPTY_FORM: FormState = {
  company: "",
  rep: "",
  repName: "",
  registeredAddress: "",
  email: "",
  phone: "",
  bizType: "",
  area: "",
  cats: "",
  message: "",
  licenseNumber: "",
  invoiceNumber: "",
  bankName: "",
  branchName: "",
  accountType: "",
  accountNumber: "",
  accountHolder: "",
  agree: false,
};

/** 案件エリアの select value → バックエンド service_area 文字列（人が読める表記） */
const AREA_LABEL: Record<string, string> = {
  tokyo: "東京都",
  chiba: "千葉県",
  saitama: "埼玉県",
  kanagawa: "神奈川県",
  multi: "複数都県",
};

/** 必須項目（空ならエラー表示） */
const REQUIRED_KEYS: (keyof FormState)[] = [
  "company",
  "rep",
  "repName",
  "registeredAddress",
  "email",
  "phone",
  "bizType",
  "area",
  "licenseNumber",
  "bankName",
  "branchName",
  "accountType",
  "accountNumber",
  "accountHolder",
];

/** 必須項目が未入力のときのインラインエラー文言。select 系は「選択」、それ以外は「入力」で言い切る。 */
const REQUIRED_MESSAGE: Partial<Record<keyof FormState, string>> = {
  company: "必須項目です",
  rep: "必須項目です",
  repName: "必須項目です",
  registeredAddress: "必須項目です",
  email: "必須項目です",
  phone: "必須項目です",
  bizType: "選択してください",
  area: "選択してください",
  licenseNumber: "必須項目です",
  bankName: "必須項目です",
  branchName: "必須項目です",
  accountType: "選択してください",
  accountNumber: "必須項目です",
  accountHolder: "必須項目です",
};

/** 入力欄の id（画面の並び順）。送信時に誤りがある最初の欄へ移動するのに使う。 */
const FIELD_IDS = {
  company: "company",
  rep: "rep",
  repName: "rep-name",
  registeredAddress: "registered-address",
  email: "email",
  phone: "phone",
  bizType: "biz-type",
  licenseNumber: "license-number",
  area: "area",
  bankName: "bank-name",
  branchName: "branch-name",
  accountType: "account-type",
  accountNumber: "account-number",
  accountHolder: "account-holder",
  agree: "agree",
} as const satisfies Partial<Record<keyof FormState, string>>;
const FIELD_ORDER = Object.keys(FIELD_IDS) as (keyof typeof FIELD_IDS)[];

/** 古物商許可番号は必須チェックとは別に、文字数の下限を持つ（形式チェック）。 */
const LICENSE_NUMBER_MIN_LENGTH = 5;
const LICENSE_NUMBER_TOO_SHORT_MESSAGE = `古物商許可番号は${LICENSE_NUMBER_MIN_LENGTH}文字以上で入力してください`;
const AGREE_REQUIRED_MESSAGE = "内容をご確認のうえ、チェックを入れてください";

export default function BusinessPage() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [faqOpen, setFaqOpen] = useState<number[]>(FAQ_DEFAULT_OPEN);
  const toggleFaq = (i: number) => setFaqOpen((o) => (o.includes(i) ? o.filter((x) => x !== i) : [...o, i]));
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  /* キー→エラー文言。値が無ければエラー無し（フィールド直下にそのまま表示できるよう
     真偽値の Set ではなく文言そのものを保持する）。 */
  const [invalid, setInvalid] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // 銀行名の候補から選択した場合にだけ入る全銀コード（支店検索の絞り込みに使う）。
  // 手入力・未選択の間は null のままで、その場合は支店名も自由入力のまま候補を出さない。
  const [bankCode, setBankCode] = useState<string | null>(null);
  const bankSuggestions = useBankSuggestions(form.bankName);
  const branchSuggestions = useBranchSuggestions(bankCode, form.branchName);
  /* R4 r4 #11/#17: 固定バーが常時出ているため、ヒーローのリード文に重なり（390px 実測で
     「…カタヅケで開拓する。」の次の行が隠れる）、同じ文言のボタンが画面に2つ並んでいた。
     監視対象はヒーロー節そのもの（CTA 単体だと、390px では画像 487px の下にある CTA が
     初期表示で画面外のため固定バーが即出て h1 に重なる）。ヒーローが一部でも見えている間は
     出さず、読み終えてから確約 CTA を出す。IntersectionObserver が無い環境では常時表示。 */
  const heroRef = useRef<HTMLElement | null>(null);
  const [dockOn, setDockOn] = useState(false);
  useEffect(() => {
    const el = heroRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setDockOn(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => setDockOn(!entries[0].isIntersecting),
      { threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (invalid[key]) {
      setInvalid((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    REQUIRED_KEYS.forEach((k) => {
      const v = form[k];
      if (typeof v === "string" && !v.trim()) next[k] = REQUIRED_MESSAGE[k] ?? "必須項目です";
    });
    if (form.licenseNumber.trim() && form.licenseNumber.trim().length < LICENSE_NUMBER_MIN_LENGTH) {
      next.licenseNumber = LICENSE_NUMBER_TOO_SHORT_MESSAGE;
    }
    if (!form.agree) next.agree = AGREE_REQUIRED_MESSAGE;
    setInvalid(next);
    const firstKey = firstErrorKey(FIELD_ORDER, next);
    if (firstKey) {
      // noValidate のためブラウザは欄へ移動しない。最初の誤りの欄へ移動して焦点を当てる。
      const field = document.getElementById(FIELD_IDS[firstKey]);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    setSubmitError(null);
    setBusy(true);
    try {
      await submitOperatorApplication({
        company_name: form.company,
        representative_name: form.repName,
        registered_address: form.registeredAddress,
        contact_name: form.rep,
        email: form.email,
        phone: form.phone,
        business_type: form.bizType as "corp" | "sole",
        service_area: AREA_LABEL[form.area] ?? form.area,
        categories: form.cats.trim() || undefined,
        message: form.message.trim() || undefined,
        license_number: form.licenseNumber,
        invoice_number: form.invoiceNumber.trim() || undefined,
        bank_account: {
          bank_name: form.bankName,
          branch_name: form.branchName,
          account_type: form.accountType as "ordinary" | "checking",
          account_number: form.accountNumber,
          account_holder: form.accountHolder,
        },
        agreed: form.agree,
      });
      setSubmitted(true);
      const target = document.getElementById("register");
      if (target) window.scrollTo({ top: target.offsetTop - 80, behavior: "smooth" });
    } catch (err) {
      setSubmitError(toDisplayMessage(err, "送信に失敗しました。もう一度お試しください。"));
    } finally {
      setBusy(false);
    }
  };

  /* ペルソナ第4周: 口座ブロックから FAQ の支払い項目へ。#faq へ移動しつつ「買取代金」の質問を開く。
     JS が無くても href="#faq" で FAQ 節までは届く。
     ペルソナ第11周: この質問は最初から開いているため、開閉の切替ではなく「開く」だけにした（閉じてしまわない）。 */
  const openPaymentFaq = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const faq = document.getElementById("faq");
    if (!faq) return;
    e.preventDefault();
    if (PAYMENT_FAQ_INDEX >= 0) setFaqOpen((o) => (o.includes(PAYMENT_FAQ_INDEX) ? o : [...o, PAYMENT_FAQ_INDEX]));
    faq.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const invClass = (key: string) => (invalid[key] ? " has-error" : "");
  /** フィールド直下に置くインラインエラー。無ければ何も描画しない
   *  （JSX を返す関数であってコンポーネントではないため、レンダーごとの再定義でも再マウントは起きない）。 */
  const fieldError = (key: keyof typeof FIELD_IDS) =>
    invalid[key] ? (
      <p className="field-error" id={`${FIELD_IDS[key]}-error`}>
        {invalid[key]}
      </p>
    ) : null;
  /** 誤りがある欄に付ける属性（読み上げでエラー文まで届くようにする）。 */
  const errorAttrs = (key: keyof typeof FIELD_IDS) =>
    invalid[key] ? { "aria-invalid": true, "aria-describedby": `${FIELD_IDS[key]}-error` } : {};
  const errorSummary = formErrorSummary(invalid);

  return (
    <div className="business-page bare-scope">
      {/* ============ 独自ヘッダー ============ */}
      <header className={`header scrolled${menuOpen ? " menu-open" : ""}`}>
        <div className="container inner">
          <Link href="/" className="logo" aria-label="カタヅケ トップへ">
            <KdzLogo size={23} />
          </Link>
          <nav className="nav" aria-label="業者向けナビゲーション">
            {NAV.map((n) =>
              n.href.startsWith("/") ? (
                <Link key={n.href} href={n.href}>
                  {n.label}
                </Link>
              ) : (
                <a key={n.href} href={n.href}>
                  {n.label}
                </a>
              ),
            )}
          </nav>
          <a href="#register" className="btn btn-primary h-cta">
            <SendIcon />
            業者登録を申し込む
          </a>
          <button
            type="button"
            className="hamburger"
            aria-label="メニュー"
            aria-expanded={menuOpen}
            aria-controls="mobile-menu"
            onClick={() => setMenuOpen((o) => !o)}
          >
            <Ic name={menuOpen ? "x" : "menu"} />
          </button>
        </div>
      </header>
      <div className="mobile-menu" id="mobile-menu">
        {NAV.map((n) =>
          n.href.startsWith("/") ? (
            <Link key={n.href} href={n.href} onClick={() => setMenuOpen(false)}>
              {n.label}
            </Link>
          ) : (
            <a key={n.href} href={n.href} onClick={() => setMenuOpen(false)}>
              {n.label}
            </a>
          ),
        )}
        <a href="#register" className="btn btn-primary btn-block mm-cta" onClick={() => setMenuOpen(false)}>
          {/* r5 #16 と同じ理由（ページ内アンカーに送信アイコンを付けない） */}
          <Ic name="arrow" />
          業者登録を申し込む
        </a>
      </div>

      <main id="main">
        {/* ============ HERO ============
            ファーストビューのため Reveal は付けない（無 JS でも読める）。
            画像は LCP 候補なのでページ内で唯一 eager + fetchPriority="high"。 */}
        <section className="biz-hero" ref={heroRef}>
          <div className="container">
            <div className="media-split media-split--rev biz-hero-split">
              {/* 顔の写る写真は使わない（景表法: 実在のスタッフ・業者に見えるため）。手元と品物だけの写真（top-handover）。
                  色調補正と角丸は共通の .kdz-photo。「（写真はイメージです）」は右の .biz-photo-note が担う。 */}
              <figure className="kdz-photo kdz-photo--32 biz-hero-fig">
                {/* eslint-disable @next/next/no-img-element */}
                <img
                  src="/img/v2/top-handover.webp"
                  width={1536}
                  height={1024}
                  alt="引き取りに使う段ボール箱を両手で持つ手元（イメージ）"
                  loading="eager"
                  fetchPriority="high"
                  decoding="async"
                />
                {/* eslint-enable @next/next/no-img-element */}
              </figure>
              <div className="biz-hero-copy">
                <span className="eyebrow">買取業者の方へ</span>
                <h1>
                  まとめ買取の<br className="sp-br" />仕入れルートを、
                  <br />
                  <span className="hl">カタヅケ</span>で開拓する。
                </h1>
                <p className="hero-sub">
                  {/* 第5周 PDCA（AD）: スマホで「出品し／ます。」と割れたため文末をひとまとまりにする。 */}
                  個人が家じゅうの不用品を、<span className="nw">まとめて1件として</span><span className="nw">出品します。</span>
                  {/* ペルソナ第10周: スマホでは強制改行を外す（PC だけ2文を改行） */}
                  <br className="pc-br" />
                  業者は写真と品目から買取総額を入札し、選ばれた1社だけがユーザーと直接やりとりします。
                </p>
                {/* ペルソナ第7周: 3つのボタンが同じ重さで主ボタンが無かった。主＝「業者登録を申し込む」（#register）、
                    二つ目＝「参加メリットを見る」（枠線）、依頼者の戻り道は文字リンクに下げる。
                    経緯: R4 r4 #11（固定バー・ヒーロー・末尾の3か所が同文で正規の入口が不明）→ 固定バーは出現条件を
                    絞って（dockOn）解消済みのため、ヒーローには主ボタンを戻す。 */}
                <div className="biz-hero-cta">
                  <a href="#register" className="btn btn-primary btn-lg">
                    業者登録を申し込む
                    <Ic name="arrow" />
                  </a>
                  <a href="#merit" className="btn btn-ghost btn-lg btn-swipe">
                    参加メリットを見る
                  </a>
                </div>
                {/* r5 #25 → 第7周: 依頼者が「業者の方へ」から入ってしまったときの戻り道。ボタンにすると
                    主ボタンと同じ重さに並ぶため、文字リンク（下線・タップ領域 44px）にする。 */}
                <div className="biz-hero-alt-row">
                  <Link href="/" className="biz-hero-alt-link">
                    ご依頼（売りたい）の方はこちら
                  </Link>
                </div>
                {/* R4 r4 #22: 申し込みの所要時間・審査期間・入札が使えるようになる時点を、
                    CTA を押す前に1行で置く。E.2-1（CTA 直下に条件1行を足さない）は費用条件の
                    反復と 8% 欠落による有利誤認を避けるための判断なので、費用に触れない
                    手続きの1行はその対象外。件数は実際の必須項目数（14）。 */}
                <p className="biz-hero-steps">
                  入力は3ステップ（必須14項目）。送信後3営業日以内にご連絡します。審査の通過後に入札できるようになります。
                </p>
                {/* ペルソナ第3周: 旧 .biz-beta（白い箱が地の境目にまたがっていた）を、CTA 下の注記1行としてヒーローの内側に収めた。
                    r6 #18: 登録後に案件が少ないことを先に伝える（件数・目標は書かない）。 */}
                <p className="biz-hero-status">
                  サービスは公開前の準備段階のため、いまご覧いただける案件数は限られます。
                </p>
                {/* ペルソナ第11周: 「誰がやっているのか」を CTA の前後で確かめられるよう、運営主体を1行で示す。
                    根拠: company/page.tsx:24-29（事業者名「カタヅケ運営事務局」・運営形態「個人事業（法人ではありません）」）。 */}
                <p className="biz-hero-operator">
                  運営は個人事業のカタヅケ運営事務局です（<Link href="/company">運営者情報</Link>）。
                </p>
                {/* 最終検査（legal）: 写真には可視の打消しを /vendors・/login と同じ文言で置く */}
                <p className="biz-photo-note">※ 写真はイメージです。</p>
              </div>
            </div>
          </div>
        </section>

        {/* ============ 数値帯（事実ベースのみ） ============ */}
        <section className="biz-stats" aria-label="サービスの条件">
          <div className="container">
            <div className="inner">
              {STATS.map((s) => (
                <div className="stat-item" key={`${s.num}${s.unit}`}>
                  <div className="stat-num">
                    {s.num}
                    <span>{s.unit}</span>
                  </div>
                  <div className="stat-label">{s.label}</div>
                </div>
              ))}
            </div>
            {/* ペルソナ第3周: 「カテゴリ」の中身（品目名）。根拠: lib/categories.ts VENDOR_CATEGORY_NAMES（業者プロフィールの取扱カテゴリ） */}
            <p className="biz-stats-cats">{BIZ_CATEGORY_NAMES.join("・")}</p>
          </div>
        </section>

        {/* ============ 章の切れ目（見出し＋独立した写真帯） ============
            文字は写真に重ねない: 見出しと注記は写真の上、写真は直下の細い帯（.kdz-photo--strip）。
            人物の写る素材（biz-band-sorting）は使わず、台所の品物だけの写真に替えた。 */}
        <section className="kdz-lead biz-band-sorting">
          <div className="container">
            <h2>写真と品目から、入札できる。</h2>
            <p className="biz-band-note">最終額は、訪問時の現物確認で決まります。</p>
          </div>
          <div className="container kdz-strip">
            <figure className="kdz-photo kdz-photo--strip">
              {/* eslint-disable @next/next/no-img-element */}
              <img
                src="/img/v2/ex-lot-kitchen.webp"
                width={1536}
                height={1024}
                alt="台所まわりの食器や調理道具を並べた写真（イメージ）"
                loading="lazy"
                decoding="async"
              />
              {/* eslint-enable @next/next/no-img-element */}
              <figcaption>（写真はイメージです）</figcaption>
            </figure>
          </div>
        </section>

        {/* ============ 参加メリット ============ */}
        <section className="section" id="merit">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">仕入れの条件</span>
              {/* ペルソナ第7周: 決まり文句の見出し「カタヅケで仕入れる、3つの理由」→ 中身（まとめ・下見なし・入札制）を言う見出し */}
              {/* ペルソナ第3周: スマホで「仕入／れる」と語中で折れたため、文節ごとに折り返し禁止の塊にする */}
              <RevealLines
                lines={[
                  <>
                    <span className="nw">家じゅうの品物を、</span>
                    <span className="nw">1回の訪問で</span>
                    <span className="nw">まとめて仕入れる</span>
                  </>,
                ]}
              />
              <p className="sub">家まるごとの一括出品だからこそ、1回の訪問でまとめて仕入れられるルートになります。</p>
            </div>
            <div className="biz-reason-grid">
              {REASONS.map((r, i) => (
                <Reveal as="article" className="biz-reason" stagger={i} key={r.n}>
                  {/* ペルソナ第10周: 並列の項目（01〜03）は番号を外して見出しだけにした。番号は手順（登録・入札の流れ 1〜9）だけに使う。 */}
                  <h3>{r.h}</h3>
                  <p>{r.p}</p>
                </Reveal>
              ))}
            </div>

            {/* 別見出しのヘアラインリスト。番号は 01 から振り直し、「3つの理由」の数と続き番号にしない */}
            <div className="biz-assure">
              {/* r2 L4 是正: 同ページの .section-head と同じ語彙（eyebrow ＋ 明朝見出し ＋ 短罫）に揃える。
                  見出しレベルは #merit の h2 配下なので h3 のまま。 */}
              <div className="biz-assure-head-wrap">
                <span className="eyebrow">運営のしくみ</span>
                {/* ペルソナ第7周: 「安心して参加できる理由」→ 中身（連絡・金額・お断りの決まり）を言う見出し */}
                <h3 className="biz-assure-head">連絡・金額・お断りの決まり</h3>
              </div>
              <ul className="biz-assure-list">
                {ASSURANCES.map((a) => (
                  <li key={a.n}>
                    <div className="biz-assure-body">
                      <h4>{a.h}</h4>
                      <p>{a.p}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        {/* ============ 参加のモデルケース（架空） ============
            R4 C.2: 抽象（#merit の3つの理由）→ 具体（モデルケース）→ 手順（#flow）の順に読ませる。
            面は白のまま（bg-pale を付けない）。直後の #flow が淡青なので章の境界はそちらで立つ。
            景表法: ①架空であることの明示 .model-chip を金額より手前・カード先頭に、
            ②注記 .model-note をカード群より手前に置く。③サイト全体の集計値（累計・平均・成約率・
            登録業者数）は出さない。④入札数は持たない（成約数と並べると割り算で成約率が出るため）。
            ⑤（旧）成約手数料の行 .vc-fee は、料金を公開ページに載せない方針のため 2026-09-18 に撤去。 */}
        <section className="section vc-cases" id="model-cases" aria-labelledby="vc-cases-h">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">参加の例（作った例）</span>
              {/* 第5周 PDCA: スマホで「イメージし／ています」と3字だけ残ったため、句ごとに折り返し禁止の塊にする。 */}
              <h2 id="vc-cases-h"><span className="nw">こんな使い方を</span><span className="nw">イメージしています</span></h2>
              {/* ペルソナ第11周: 「架空」が導入文・注記・カードの札・（仮名）で4回出ていたため、導入文からは外し、
                  直下の注記（.model-note ＝ VENDOR_CASE_NOTE）に一本化した。PC ではカードの札・（仮名）も残し、スマホ（859px 以下）では隠す。 */}
              <p className="sub">参加した場合の使われ方のイメージです。</p>
            </div>
            <p className="model-note" role="note">{VENDOR_CASE_NOTE}</p>
            <div className="vc-grid">
              {VENDOR_CASES.map((v) => (
                <article className="vc-card" key={v.id}>
                  {/* ペルソナ第3周: 旧型の淡い藍の札「モデルケース（架空の利用イメージ）」をやめ、/examples と同じ小さな「想定のケース（架空）」にした
                      （examples/page.tsx:87・.case-assume と同じ。大きな札は節頭の注記 .model-note に任せる）。 */}
                  <span className="case-assume">想定のケース（作った例）</span>
                  <div className="vc-head">
                    <div className="vc-meta">
                      <h3>
                        {v.shop.replace(/（仮名）$/, "")}
                        {v.shop.endsWith("（仮名）") ? <span className="vc-alias">（仮名）</span> : null}
                      </h3>
                      <p className="vc-attr">
                        {/* 第5周 PDCA（AD）: スマホで「家具が／中心」と2字だけ落ちたため、最後の句点の後ろ（取扱品目）をひとまとまりにする。 */}
                        {v.area}／{(() => {
                          const cut = v.kind.lastIndexOf("。") + 1;
                          return (
                            <>
                              {v.kind.slice(0, cut)}
                              <span className="nw">{v.kind.slice(cut)}</span>
                            </>
                          );
                        })()}
                      </p>
                    </div>
                  </div>
                  {/* ペルソナ第3周: 「成約4件／6件・86,000円」の行は業者には期待件数・期待収入に見えるため削除し、
                      「1件の流れ（品目リスト→入札→選ばれる→訪問）」の手順例に差し替えた（VENDOR_CASES.flow）。
                      金額の幅を示す .vc-range（/examples の 31,000〜148,000円）も、金額の行が無くなったため外した。
                      「下見0回（現物確認は成約後）」はサービスの仕様なので事実行として残す。 */}
                  <p className="vc-visit">下見・現地調査は0回（現物確認は成約後）。</p>
                  <p className="vc-facts-label">1件の流れ</p>
                  <ol className="vc-flow">
                    {v.flow.map((t, i) => (
                      <li key={i}>
                        <span className="vc-flow-n" aria-hidden="true">{i + 1}</span>
                        <span>{t}</span>
                      </li>
                    ))}
                  </ol>
                  {/* 架空の人物の「声」に見せない（景表法）。一人称の引用ではなく、ケースの要点として三人称で書く。 */}
                  <div className="vc-point">
                    <h4 className="vc-point__label">このケースのポイント</h4>
                    <p>{v.point}</p>
                  </div>
                </article>
              ))}
            </div>
            {/* r6 #19: 「何社と競るのか」の手触りが業者向けページに無かったため、定性1行を置く。
                件数・平均・上限は書かない（数値を出すと入札数の集計値の提示になる）。
                カードごとに繰り返すと2枚の非対称になるため、節末に1回だけ置く。 */}
            {/* ペルソナ第15周（田中②）: 2文が「このケースのポイント」の付け足しに見えたため、小見出し付きの帯（.vc-after）にして、
                カード群と位置を分けた。文言は変えていない。 */}
            <div className="vc-after">
            <h4 className="vc-after__label">入札と現物確認について</h4>
            <p className="vc-bids">
              1件の案件には複数の業者が入札できます（入札の数は案件によって異なります）。
            </p>
            {/* r5 #4: 現物確認の但し書きは節末に1回だけ置く（カードごとに繰り返すと
                表の下に細字の注記が3段続き、読む前に疲れる）。文面は R4 r4 #21 のまま、
                FAQ「最終的な買取額は入札額と異なってもいいですか？」と同義。 */}
            <p className="model-note vc-terms" role="note">
              現物確認で条件が合わない場合、ユーザーが取引を断ることがあります。提示額を下回る変更は、理由を明示してユーザーの了解を得た場合にのみ可能です。
            </p>
            </div>
          </div>
        </section>

        {/* ============ 流れ（登録→入札→引き取りの通し番号 1〜9） ============
            ペルソナ第4周: 「登録の流れ（5段）」と「入札の流れ（4段）」が2枚続いて別の話に見えたため、
            1つの節・通し番号で2区切り（「申込と承認」「入札から引き取り」）にした。REG_FLOW の根拠コメントを参照。
            #signup-flow / #flow のアンカー（ナビ・外部リンク）は各区切りに残す。 */}
        <section className="section" id="signup-flow">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">登録から引き取りまでの流れ</span>
              {/* スマホで「…流／れ」と1字だけ落ちたため、文節ごとに折り返し禁止の塊にする */}
              <h2>
                <span className="nw">申込から入札開始、</span>
                <span className="nw">引き取りまでの流れ</span>
              </h2>
              <p className="sub">1から9まで、順番に進みます。下見なし・一斉の営業電話なしで進められます。</p>
            </div>
            <h3 className="biz-flow-group">申込と承認（1〜5）</h3>
            <ol className="biz-regflow">
              {REG_FLOW.map((f) => (
                <li className="biz-regstep" key={f.n}>
                  <span className="biz-regstep-n" aria-hidden="true">{f.n}</span>
                  <div className="biz-regstep-body">
                    <h4>{f.h}</h4>
                    <p>{f.p}</p>
                  </div>
                </li>
              ))}
            </ol>
            <h3 className="biz-flow-group" id="flow">入札から引き取り（6〜9）</h3>
            <ol className="biz-regflow">
              {FLOW.map((f) => (
                <li className="biz-regstep" key={f.n}>
                  <span className="biz-regstep-n" aria-hidden="true">{f.n}</span>
                  <div className="biz-regstep-body">
                    <h4>{f.h}</h4>
                    <p>{f.p}</p>
                  </div>
                </li>
              ))}
            </ol>
            {/* ペルソナ第7周: 「先にアカウントを作成する（招待コード不要）」と「承認メール後に招待コードで作成」が
                矛盾して見えた。2つの関係を言い切る。根拠: operator/signup/page.tsx:6-7,179（招待コードの有無にかかわらず
                許可証の提出と運営の承認後に開放）、backend auth.py:455-461（招待コードの有無に関わらず pending で登録）。
                ペルソナ第11周: 手順5の後ろにあると流れを切るため、ボタン（手順9の後ろ）の直上へ移し、2行以内に縮めた。 */}
            <p className="biz-regflow-note">
              招待コードなしでも、先にアカウントを作成できます。閲覧・入札は運営の承認後です。
            </p>
            {/* ペルソナ第10周: 手順5と6の間に割り込んで見えたため、手順9の後ろへ移した。
                料金・契約条件を申込前に問い合わせる導線（FAQ・フォーム冒頭と同じ行き先 /contact?category=partner）。
                ペルソナ第4周: 種別名を案内する文（「料金・費用について」）は、リンクが「業者登録・提携について」を選んだ状態で開くのと矛盾したため削除。 */}
            <p className="biz-regflow-ask">
              <Link href="/contact?category=partner" className="btn btn-ghost">料金・契約条件を先に問い合わせる</Link>
            </p>
          </div>
        </section>

        {/* ============ 登録要件 ============ */}
        <section className="section" id="requirements">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">ご利用条件</span>
              <h2>登録要件</h2>
              <p className="sub">次の条件を満たす事業者さまを対象としています。登録の審査では、古物商許可証の画像と許可番号を確認します。</p>
            </div>
            <Reveal className="media-split media-split--rev biz-req-split">
              <Reveal as="figure" variant="zoom" className="img-frame img-frame--1x1 img-frame--pale biz-req-fig sp-bleed">
                {/* eslint-disable @next/next/no-img-element */}
                <img
                  src="/img/v2/biz-req-docs.webp"
                  width={800}
                  height={800}
                  alt=""
                  loading="lazy"
                  decoding="async"
                />
                {/* eslint-enable @next/next/no-img-element */}
              </Reveal>
              <ul className="req-list">
                {REQUIREMENTS.map((r) => (
                  <li className="req-item" key={r.h}>
                    <div className="req-body">
                      <h4>{r.h}</h4>
                      <p>{r.p}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </Reveal>
          </div>
        </section>

        {/* ============ FAQ ============ */}
        <section className="section bg-pale" id="faq">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">よくある質問</span>
              <h2>業者向けよくある質問</h2>
            </div>
            {/* 第3周 PDCA: 他の節見出しは container の左端。一覧だけ中央寄せだと軸が割れるため左端にそろえる。 */}
            <div style={{ maxWidth: 760 }}>
              <BizFaq open={faqOpen} onToggle={toggleFaq} />
            </div>
          </div>
        </section>

        {/* ============ 登録フォーム ============ */}
        <section className="section" id="register">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">お申し込み</span>
              <h2>業者登録を申し込む</h2>
              <p className="sub">内容を確認のうえ、担当者よりご連絡いたします。</p>
            </div>

            {/* セキュリティレビュー対応: 個人情報・利用規約同意チェックボックスを含む申込フォーム全体を
                スクロール演出でラップすると、JS遅延時に「同意UIが不可視だが操作可能」な状態が生じうるため、
                演出をかけない素のdivに変更する(演出はsection-headの見出し側にのみ残す)。 */}
            <div className="reg-card">
              {!submitted ? (
                <form onSubmit={onSubmit} noValidate>
                  {/* R4 r4 #22: フォームの長さと審査期間の予告を冒頭に置く。会社情報 →
                      許可・エリア → 口座情報の3見出しに分け、どこまで進んだか分かるようにする。 */}
                  {/* ペルソナ第15周（田中④）: ここにあった「入力は3ステップ（必須14項目）…」はヒーローと重複して3回目だったため、
                      下の主従の太字1行（.biz-form-alt__lead）の直下の1行にまとめた。 */}
                  {/* R4 r4 #23: 重い申込フォームだけが入口に見えていた。/operator/signup は招待コード
                      なしでもアカウントを作成できるため、軽い入口を併置する。
                      M-2（法務・表記レビュー）: 以前は「アカウントだけ作って案件を見る」と書いていたが、
                      案件の閲覧は審査の通過後（vendor_status が active/limited）に限られ、作成直後の
                      pending では 403 approval_required になる（lib/katadzuke-api.ts
                      OPERATOR_CASE_VIEW_STATUSES・backend api/deps.py と対称）。閲覧できるとは書かない。 */}
                  {/* r5 #13: 退避路が説明の文中の小さなテキストリンクで、重さを感じた業者が
                      気付かなかった。説明の外・フォーム開始位置の直前に .btn-ghost で置く。 */}
                  <div className="biz-form-alt">
                    {/* ペルソナ第13周: 枠線ボタン（先にアカウント）と文字リンク（問い合わせ）のどちらが本筋か分からなかったため、
                        先頭に「主＝下の申込フォーム／従＝先にアカウントだけ作る」の1行を置いた。事実: 招待コードの有無にかかわらず
                        アカウントを先に作成でき、閲覧・入札は許可証の提出と運営の承認後（auth.py:455-461・operator/signup/page.tsx:6-7）。 */}
                    <p className="biz-form-alt__lead">下の申込フォームから申し込めます。先にアカウントだけ作ることもできます。</p>
                    <p>入力は3ステップ（必須14項目）、送信後3営業日以内にご連絡します。アカウントの作成に招待コードは不要で、どちらの場合も、許可証の提出と運営の承認を経て、閲覧・入札できます。</p>
                    <Link href="/operator/signup" className="btn btn-ghost btn-swipe">
                      先にアカウントを作成する
                    </Link>
                    {/* ペルソナ第4周: フォーム冒頭の小さな文字リンクを、登録の流れ直後と同じ枠線ボタンにそろえた（行き先も同じ）。 */}
                    {/* ペルソナ第10周: 2つの枠線ボタンがくっついて1つに見えたため、問い合わせ側は文字リンクにして間を空けた。 */}
                    <Link href="/contact?category=partner" className="biz-ask-link biz-form-alt__ask">
                      料金・契約条件を先に問い合わせる
                    </Link>
                  </div>
                  <div className="biz-form-group">
                    <h4 className="biz-form-heading">
                      <span aria-hidden="true">1</span>
                      会社情報
                    </h4>
                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="company">
                          会社名・屋号<span className="req">必須</span>
                        </label>
                        <input
                          type="text"
                          id="company"
                          {...errorAttrs("company")}
                          name="company"
                          placeholder="株式会社〇〇"
                          className={invClass("company").trim()}
                          value={form.company}
                          onChange={(e) => update("company", e.target.value)}
                        />
                        {fieldError("company")}
                      </div>
                      <div className="field">
                        <label htmlFor="rep">
                          担当者名<span className="req">必須</span>
                        </label>
                        <input
                          type="text"
                          id="rep"
                          {...errorAttrs("rep")}
                          name="rep"
                          placeholder="山田 太郎"
                          className={invClass("rep").trim()}
                          value={form.rep}
                          onChange={(e) => update("rep", e.target.value)}
                        />
                        {fieldError("rep")}
                      </div>
                    </div>

                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="rep-name">
                          代表者名<span className="req">必須</span>
                        </label>
                        <input
                          type="text"
                          id="rep-name"
                          {...errorAttrs("repName")}
                          name="rep-name"
                          placeholder="代表取締役 山田 太郎"
                          className={invClass("repName").trim()}
                          value={form.repName}
                          onChange={(e) => update("repName", e.target.value)}
                        />
                        {fieldError("repName")}
                      </div>
                      <div className="field">
                        <label htmlFor="registered-address">
                          所在地（法人は本店、個人事業主は事業所）<span className="req">必須</span>
                        </label>
                        <input
                          type="text"
                          id="registered-address"
                          {...errorAttrs("registeredAddress")}
                          name="registered-address"
                          placeholder="東京都千代田区〇〇1-2-3"
                          className={invClass("registeredAddress").trim()}
                          value={form.registeredAddress}
                          onChange={(e) => update("registeredAddress", e.target.value)}
                        />
                        {fieldError("registeredAddress")}
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="email">
                        メールアドレス<span className="req">必須</span>
                      </label>
                      <input
                        type="email"
                        id="email"
                        {...errorAttrs("email")}
                        name="email"
                        placeholder="info@company.co.jp"
                        className={invClass("email").trim()}
                        value={form.email}
                        onChange={(e) => update("email", e.target.value)}
                      />
                      {fieldError("email")}
                    </div>

                    <div className="field">
                      <label htmlFor="phone">
                        電話番号<span className="req">必須</span>
                      </label>
                      <input
                        type="tel"
                        id="phone"
                        {...errorAttrs("phone")}
                        name="phone"
                        placeholder="03-0000-0000"
                        className={invClass("phone").trim()}
                        value={form.phone}
                        onChange={(e) => update("phone", e.target.value)}
                      />
                      {fieldError("phone")}
                    </div>

                    <div className="field">
                      <label htmlFor="biz-type">
                        事業形態<span className="req">必須</span>
                      </label>
                      <div className="select-wrap">
                        <select
                          id="biz-type"
                          {...errorAttrs("bizType")}
                          name="biz-type"
                          className={invClass("bizType").trim()}
                          value={form.bizType}
                          onChange={(e) => update("bizType", e.target.value)}
                        >
                          <option value="" disabled>
                            選択してください
                          </option>
                          <option value="corp">法人</option>
                          <option value="sole">個人事業主</option>
                        </select>
                      </div>
                      {fieldError("bizType")}
                    </div>
                  </div>

                  <div className="biz-form-group">
                    <h4 className="biz-form-heading">
                      <span aria-hidden="true">2</span>
                      許可・対応エリア
                    </h4>
                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="license-number">
                          古物商許可番号<span className="req">必須</span>
                        </label>
                        <input
                          type="text"
                          id="license-number"
                          {...errorAttrs("licenseNumber")}
                          name="license-number"
                          placeholder="東京都公安委員会 第XXXXXXXXXX号"
                          className={invClass("licenseNumber").trim()}
                          value={form.licenseNumber}
                          onChange={(e) => update("licenseNumber", e.target.value)}
                        />
                        {fieldError("licenseNumber")}
                      </div>
                      <div className="field">
                        <label htmlFor="invoice-number">
                          インボイス制度登録番号<span className="opt">任意</span>
                        </label>
                        <input
                          type="text"
                          id="invoice-number"
                          name="invoice-number"
                          placeholder="T1234567890123"
                          value={form.invoiceNumber}
                          onChange={(e) => update("invoiceNumber", e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="area">
                        主な対応エリア<span className="req">必須</span>
                      </label>
                      <div className="select-wrap">
                        <select
                          id="area"
                          {...errorAttrs("area")}
                          name="area"
                          className={invClass("area").trim()}
                          value={form.area}
                          onChange={(e) => update("area", e.target.value)}
                        >
                          <option value="" disabled>
                            選択してください
                          </option>
                          <option value="tokyo">東京都</option>
                          <option value="chiba">千葉県</option>
                          <option value="saitama">埼玉県</option>
                          <option value="kanagawa">神奈川県</option>
                          <option value="multi">複数都県</option>
                        </select>
                      </div>
                      {fieldError("area")}
                    </div>

                    <div className="field">
                      <label htmlFor="cats">
                        得意なカテゴリ<span className="opt">任意</span>
                      </label>
                      <input
                        type="text"
                        id="cats"
                        name="cats"
                        placeholder="例：家電・ブランド品・家具"
                        value={form.cats}
                        onChange={(e) => update("cats", e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label htmlFor="message">
                        ご質問・備考<span className="opt">任意</span>
                      </label>
                      <textarea
                        id="message"
                        name="message"
                        placeholder="ご質問や確認したいことがあればご記入ください。"
                        value={form.message}
                        onChange={(e) => update("message", e.target.value)}
                      />
                    </div>
                  </div>

                  {/* ペルソナ第7周: 口座を預ける前に「誰が運営しているか」が読めなかったため、口座ブロックの直前に要約1行と開示請求の導線を置く。
                      根拠: company/page.tsx COMPANY_ROWS（個人事業・神奈川県横浜市）・about-disclose（ご請求があれば遅滞なく開示）、
                      /contact?category=disclosure は contact/page.tsx:24,56 の既存の種別。 */}
                  <p className="biz-bank-operator">
                    運営は個人事業のカタヅケ運営事務局（神奈川県横浜市）です。代表者名・詳細な住所は、ご請求があれば開示します。
                    <Link href="/contact?category=disclosure" className="biz-ask-link">開示を請求する</Link>
                  </p>
                  <div className="biz-bank-section">
                    {/* R4 r4 #10/#19: 初回接触の時点で口座を必須で聞く心理的負担が最大だったため、
                        ブロックをフォームの最後（会社情報・許可の後）へ移した。任意化・別ステップ化は
                        API 契約（submitOperatorApplication の bank_account は必須）の変更が必要なため
                        ここでは行わない。 */}
                    <h4 className="biz-bank-heading biz-form-heading">
                      <span aria-hidden="true">3</span>
                      口座情報（申込内容の確認用）
                    </h4>
                    <p className="biz-bank-lead">
                      {/* ペルソナ第3周: 見出し「振込先口座」が「お金を受け取る口座」に読め、用途「申込内容の確認」と矛盾したため
                          「口座情報（申込内容の確認用）」にし、手順1の語もそろえた。確認の中身（名義の照合など）は、admin の申込詳細が
                          マスク表示と必要時の全桁表示を持つこと（backend admin.py:144-176,1572）以外に実装上の根拠が無く、privacy も
                          「申込内容の確認」としか書かないため、語を足さない。
                          ペルソナ第7周: 口座の用途は「申込内容の確認」だけと実装上確認できる（privacy/page.tsx:32-33,184「業者の振込先口座の精算・返金への利用は
                          実装に無いため書かない」）ため、旧「精算のために」「精算に関する連絡にのみ」を外した。暗号化保存は privacy/page.tsx:33。
                          代金の支払い方法は成約後に案内（privacy/page.tsx:182・本ページ FAQ）。
                          「申込時点で請求なし」「料金は個別にご案内」は FAQ「料金はいくらですか？」へ集約した。 */}
                      口座情報は、お申し込み内容の確認に使い、暗号化して保存します。現時点では、代金の受け取りや振込には使いません（代金の扱いは<a href="#faq" onClick={openPaymentFaq} className="biz-faq-link">よくある質問「買取代金は、誰がどのように支払いますか？」</a>をご覧ください）。
                    </p>
                    {/* r5 #27: 口座5項目は API 契約（submitOperatorApplication の bank_account）が
                        必須のため任意化できない。代わりに、口座を出さずにアカウントを作る道を
                        このブロックと同じ視野に置く（#13 の退避路と同じ行き先）。
                        「審査通過後に登録できます」は現在の実装で確認できないため書かない。
                        M-2: 案件の閲覧も審査の通過後のため「案件を見る」とは書かない。 */}
                    <p className="biz-bank-alt">
                      口座の登録が難しい場合は、
                      <Link href="/operator/signup">先にアカウントを作成する</Link>
                      こともできます（アカウント作成後、許可証の提出と審査を経て閲覧・入札できます）。
                    </p>

                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="bank-name">
                          銀行名<span className="req">必須</span>
                        </label>
                        <BankAutocompleteInput
                          id="bank-name"
                          value={form.bankName}
                          onChange={(v) => {
                            update("bankName", v);
                            setBankCode(null);
                          }}
                          onSelect={(s) => {
                            update("bankName", s.name);
                            setBankCode(s.code);
                          }}
                          suggestions={bankSuggestions.suggestions}
                          loading={bankSuggestions.loading}
                          placeholder="〇〇銀行"
                          hasError={!!invalid.bankName}
                          errorId={invalid.bankName ? "bank-name-error" : undefined}
                        />
                        {fieldError("bankName")}
                      </div>
                      <div className="field">
                        <label htmlFor="branch-name">
                          支店名<span className="req">必須</span>
                        </label>
                        <BankAutocompleteInput
                          id="branch-name"
                          value={form.branchName}
                          onChange={(v) => update("branchName", v)}
                          onSelect={(s) => update("branchName", s.name)}
                          suggestions={branchSuggestions.suggestions}
                          loading={branchSuggestions.loading}
                          placeholder="〇〇支店"
                          hasError={!!invalid.branchName}
                          errorId={invalid.branchName ? "branch-name-error" : undefined}
                        />
                        {fieldError("branchName")}
                      </div>
                    </div>

                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="account-type">
                          預金種別<span className="req">必須</span>
                        </label>
                        <div className="select-wrap">
                          <select
                            id="account-type"
                            {...errorAttrs("accountType")}
                            name="account-type"
                            className={invClass("accountType").trim()}
                            value={form.accountType}
                            onChange={(e) => update("accountType", e.target.value)}
                          >
                            <option value="" disabled>
                              選択してください
                            </option>
                            <option value="ordinary">普通</option>
                            <option value="checking">当座</option>
                          </select>
                        </div>
                        {fieldError("accountType")}
                      </div>
                      <div className="field">
                        <label htmlFor="account-number">
                          口座番号<span className="req">必須</span>
                        </label>
                        <input
                          type="text"
                          id="account-number"
                          {...errorAttrs("accountNumber")}
                          name="account-number"
                          placeholder="1234567"
                          className={invClass("accountNumber").trim()}
                          value={form.accountNumber}
                          onChange={(e) => update("accountNumber", e.target.value)}
                        />
                        {fieldError("accountNumber")}
                      </div>
                    </div>

                    <div className="field">
                      <label htmlFor="account-holder">
                        口座名義<span className="req">必須</span>
                      </label>
                      <input
                        type="text"
                        id="account-holder"
                        {...errorAttrs("accountHolder")}
                        name="account-holder"
                        placeholder="カ）〇〇"
                        className={invClass("accountHolder").trim()}
                        value={form.accountHolder}
                        onChange={(e) => update("accountHolder", e.target.value)}
                      />
                      {fieldError("accountHolder")}
                    </div>
                  </div>

                  <div className={`check-field${invalid.agree ? " has-error" : ""}`}>
                    {/* ペルソナ第4周: チェック箱とラベルを同じ <label> に入れ、箱と文章の全体を押せる範囲（高さ 44px 以上）にした。 */}
                    <label htmlFor="agree" className="check-label">
                      <input
                        type="checkbox"
                        id="agree"
                        {...errorAttrs("agree")}
                        name="agree"
                        checked={form.agree}
                        onChange={(e) => update("agree", e.target.checked)}
                      />
                      {/* 同意リンクは 3 本とも /terms を指していたため、それぞれの正しい文書へ配線し直す */}
                      <span>
                        <Link href="/legal">特定商取引法に基づく表記</Link>・
                        <Link href="/privacy">プライバシーポリシー</Link>および
                        {/* r5 #29: /terms はタブ構成で、既定はユーザー規約に着地する。同意対象の
                            業者利用規約へ直接届くよう #biz アンカーへ配線する。 */}
                        <Link href="/terms#biz">業者利用規約</Link>に同意します
                      </span>
                    </label>
                    {fieldError("agree")}
                  </div>

                  {submitError ? <Notice tone="danger">{submitError}</Notice> : null}

                  <div className="submit-area">
                    {errorSummary ? (
                      <p className="field-error" role="alert">
                        {errorSummary}
                      </p>
                    ) : null}
                    <button type="submit" className="btn-submit" disabled={busy}>
                      <SendIcon />
                      {busy ? "送信中…" : "業者登録を申し込む"}
                    </button>
                    <p className="submit-note">送信後、担当者より3営業日以内にご連絡します。</p>
                  </div>
                </form>
              ) : (
                <div className="thanks" style={{ display: "block" }}>
                  <div className="thanks-ic">
                    <Ic name="check-circle" />
                  </div>
                  <h3>お申し込みを受け付けました</h3>
                  {/* r10 H4 是正: 旧CTAは「招待コードでアカウントを作成」を主導線として押し出しており、
                      まだコードが手元に無い申込直後の事業者がアカウント作成に進んで詰まっていた。
                      次の行動は「承認メールを待つ」であることを本文で明示し、リンクは
                      コードが届いた後の入口として説明付きで残す。 */}
                  {/* ペルソナ第7周: 「招待コードでアカウントを作成」が「先にアカウントを作成する（招待コード不要）」と矛盾して見えた。
                      招待コードは任意で、どちらの経路でも入札できるのは許可証の提出と運営の承認後（申込前の「登録の流れ」節と同じ文）。
                      根拠: operator/signup/page.tsx:6-7,165-185、backend auth.py:444-500。 */}
                  <p>
                    ご入力内容を確認のうえ、担当者より3営業日以内にメールでご連絡します。
                    <br />
                    <strong>承認メールが届いたら、アカウントを作成してください（招待コードは任意です）。</strong>
                    <br />
                    アカウント作成後、古物商許可証の画像を提出し、運営が承認すると、案件の閲覧と入札ができるようになります。
                  </p>
                  <Link href="/operator/signup" className="btn btn-ghost btn-lg btn-swipe" style={{ marginBottom: 10 }}>
                    アカウントを作成する
                    <Ic name="arrow" />
                  </Link>
                  <Link href="/" className="btn btn-ghost btn-lg btn-swipe">
                    トップページへ戻る
                  </Link>
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

      {/* ============ モバイル固定バー（BARE ページなので共通 .dock は描かれない） ============
          R4 r4 #11/#17: ヒーローの CTA が見えている間は出さない（.is-on が付いたときだけ
          display:flex。CSS 側で閾値 859px にゲートしている）。 */}
      <a
        href="#register"
        className={`biz-dock${dockOn ? " is-on" : ""}`}
        aria-hidden={!dockOn}
        tabIndex={dockOn ? undefined : -1}
      >
        {/* r5 #16: 紙飛行機（送信）アイコンは、フォームへ移動するだけの導線を送信操作に見せる。
            ラベル・href は変えず、アイコンだけ右向き矢印にする。 */}
        <Ic name="arrow" />
        業者登録を申し込む
      </a>

      {/* ============ FOOTER ============ */}
      <footer className="footer">
        <div className="container">
          <div className="footer-grid">
            <div>
              {/* r2 M2 是正: 共通 .footer は白地なので variant="white" だと明朝の「カタヅケ」が
                  白抜きで消え、--lime の小さな英字「KATAZUKE」だけが残っていた。共通 SiteFooter と
                  同じ brand（墨の明朝 ＋ --primary の英字ラベル）・同じ size に揃える。 */}
              <Link href="/" className="logo footer-logo" aria-label="カタヅケ トップへ">
                <KdzLogo size={22} />
              </Link>
              {/* ペルソナ第11周: 共通フッター（components/kdz/chrome.tsx:9 SiteFooter）と説明文を同じにした。
                  フッター全体を SiteFooter に差し替えない理由: この LP は SiteChrome の外（BARE_PREFIXES）で自前のヘッダー・
                  フッターを持ち、「業者の方へ」列がページ内アンカー（#merit・#flow・#requirements・#register）で
                  フォームへ誘導する業者専用の構成のため（SiteFooter の列は /business・/operator/login への外向きリンク）。 */}
              <p className="about">
                家じゅうの不用品を写真でまとめて出品し、買い取る業者を金額を見て選べるサービスです。選ぶまで、業者から連絡は来ません。
                <span className="nw">東京・千葉・埼玉・神奈川</span>に対応しています。
              </p>
            </div>
            <div>
              <h5>業者の方へ</h5>
              <ul>
                <li><a href="#merit">参加メリット</a></li>
                <li><a href="#flow">入札の流れ</a></li>
                <li><a href="#requirements">登録要件</a></li>
                <li><a href="#register">業者登録を申し込む</a></li>
                {/* r5 #18/#29: 業者が同意する文書への導線がページ内に無かった（同意チェックの
                    リンクだけ）。/terms の #biz アンカーへ1本置く。共通フッター
                    （components/kdz/chrome.tsx）側の1本はコア担当。 */}
                <li><Link href="/terms#biz">業者利用規約</Link></li>
              </ul>
            </div>
            <div>
              <h5>ユーザーの方へ</h5>
              <ul>
                {/* 2026-11-19 トップ作り直し: 区画の id は daily/trust/fee/founder（旧 #choose は無くなった） */}
                <li><Link href="/#daily">使い方</Link></li>
                <li><Link href="/#trust">安心の取り組み</Link></li>
                <li><Link href="/faq">よくある質問</Link></li>
              </ul>
            </div>
            <div>
              <h5>カタヅケについて</h5>
              <ul>
                <li><Link href="/#founder">運営者</Link></li>
                <li><Link href="/company">運営者情報</Link></li>
                <li><Link href="/contact">お問い合わせ</Link></li>
                <li><Link href="/legal">特定商取引法に基づく表記</Link></li>
                <li><Link href="/privacy">プライバシーポリシー</Link></li>
                <li><Link href="/terms">利用規約</Link></li>
              </ul>
            </div>
          </div>
          <div className="footer-bottom">
            <span>© 2026 カタヅケ</span>
            <span>東京都・千葉県・埼玉県・神奈川県（順次拡大）</span>
          </div>
        </div>
      </footer>
    </div>
  );
}

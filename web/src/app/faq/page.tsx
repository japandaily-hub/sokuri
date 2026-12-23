"use client";

/** よくある質問（FAQ）。デザインハンドオフ「よくある質問.html」由来。
 *  検索・カテゴリフィルタ・アコーディオン開閉を伴うためクライアントコンポーネント。
 *  ヘッダー/フッターは共通 SiteChrome が付与するため、ここでは <main id="main"> の中身のみを描画する。
 *  写真・イラストは置かない（見出しは文字だけ）。Q&A の間にも帯を入れない
 *  （打消し表示の近接を壊さないため）。サイドバーは既存の線アイコン .ic に一本化する。 */

import "./faq.css";
import { Children, cloneElement, isValidElement, useMemo, useState } from "react";
import Link from "next/link";
import { Ic } from "@/components/kdz/Icons";
import { Reveal, RevealLines } from "@/components/kdz/interactions";

type CatKey = "fee" | "privacy" | "item" | "flow" | "area";

/** 業者に見えるもの（入札中／選んだあと）。ペルソナ第9周: 「個人情報はどう扱われますか？」の答えを表にする。
 *  中身はトップ（web/src/app/page.tsx の WHO_SEES・事実の出典は privacy 第4条と backend の build_case_masked_out）と
 *  一致させてある（トップを直したらここも直す）。 */
/* ペルソナ第10周: 1列目のラベルを短くした（意味はトップと同じ。「地域は市区町村まで」→「地域（市区町村まで）」、
   「住まいの情報（間取り・階数など）」→「間取り・階数など」）。列幅は faq.css の .faq-who で項目名の列を広げた。 */
const WHO_SEES: { what: string; during: { text: string; seen: boolean }; after: { text: string; seen: boolean } }[] = [
  { what: "品物の写真・品目", during: { text: "見えます", seen: true }, after: { text: "見えます", seen: true } },
  { what: "地域（市区町村）", during: { text: "見えます", seen: true }, after: { text: "見えます", seen: true } },
  { what: "間取り・階数など", during: { text: "見えます", seen: true }, after: { text: "見えます", seen: true } },
  { what: "番地までの住所・メール", during: { text: "見えません", seen: false }, after: { text: "選んだ1社のみ", seen: true } }, // ペルソナ第11周: 「選んだ1社だけ」→「のみ」（意味は同じ。スマホで枠からはみ出さない短さ）
  { what: "お名前・電話番号", during: { text: "見えません", seen: false }, after: { text: "見えません", seen: false } },
];

/** 回答文の「〜ません」を語の途中で折らせない（「ありま／せん」の防止。ペルソナ第9周）。
 *  文字列だけを対象に、直前のかな・漢字 2 字までと「ません」を1つの nowrap の塊にする。
 *  ペルソナ第10周: サービス名「カタヅケ」も同じ仕組みで折り返し禁止にした（「カタ／ヅケ」の防止）。 */
/* ペルソナ第14周: 12字以内の括弧書き（「（訪問購入）」「（約束ごとを書いた紙）」など）も1つの塊にして折り返さない。
   長い括弧書き（13字以上）は塊にしない（スマホの幅を超えて枠外にはみ出すため）。 */
const NO_BREAK_RE = /(カタヅケ|（[^（）]{1,12}）|[ぁ-んァ-ヶ一-龠]{0,2}ません)/g;
function protectWords(node: React.ReactNode): React.ReactNode {
  if (typeof node === "string") {
    return node.split(NO_BREAK_RE).map((part, i) =>
      i % 2 === 1 ? (
        <span className="nw" key={i}>
          {part}
        </span>
      ) : (
        part
      )
    );
  }
  if (isValidElement(node)) {
    const children = (node.props as { children?: React.ReactNode }).children;
    if (children === undefined) return node;
    return cloneElement(node, undefined, Children.map(children, protectWords));
  }
  return node;
}

type Category = {
  key: CatKey;
  label: string;
  /** popular: 「よく見られる質問」として「すべて」表示の最上段に出し、初期表示で開く項目。 */
  items: { q: string; a: React.ReactNode; popular?: boolean }[];
};

/** カテゴリ別 FAQ データ（デザインの本文をそのまま移植） */
const CATEGORIES: Category[] = [
  {
    key: "fee",
    label: "費用・料金",
    items: [
      {
        q: "利用にお金はかかりますか？",
        popular: true,
        a: (
          <>
            {/* ペルソナ第15周: 約10行の塊だったため3段落に分けた（文言と意味は変えていない）。
                真ん中の「出張・運搬・処分の費用は業者ごとに異なる」はこの問いの最大の疑問（美咲）なので独立した段落にして太字にした。 */}
            <p>
              出品からお断りまで、<strong>カタヅケのご利用に費用はかかりません。</strong>
              {/* ペルソナ第12周: 「成約」「交渉成立」は和子に通じにくい。FAQ では「話がまとまった」に言い換えた（意味は同じ。
                  法的表記の legal/page.tsx は「成約」のまま。ここは読み物としての言い換え） */}
              話がまとまった後も同様です。カタヅケの運営にかかる費用をユーザーにご負担いただくことはありません。
            </p>
            <p>
              <strong>出張・運搬・処分にかかる費用の扱いは業者ごとに異なりますので、話がまとまる前にお確かめください。</strong>
            </p>
            <p>
              買取額や条件は事前に明示されますが、訪問時の現物確認により減額のご相談が届くことがあります。同意しない場合は取引を断れます。
            </p>
          </>
        ),
      },
      {
        q: "話がまとまった後に追加費用は発生しますか？", // ペルソナ第12周: 「成約後」→「話がまとまった後」
        // M-5（法務・表記レビュー）: 「運搬・引き取りの費用は業者が負担」はカタヅケが業者に課している
        // 条件ではなく（入札・成約の実装に費用負担の項目は無い）、断定できない。カタヅケの利用料と、
        // 業者との取引にかかる費用を分けて書く。
        a: "カタヅケのご利用料は、話がまとまった後もかかりません。カタヅケは、ユーザーがずっと無料で使えるプラットフォームを目指しています。なお、出張・運搬・処分にかかる費用の扱いは業者ごとに異なります。話がまとまる前に、出張・運搬・処分にかかる費用の有無をお確かめください。",
      },
      {
        q: "買取代金はいつ、どのように受け取れますか？",
        // 根拠: web/src/app/legal/page.tsx の支払い方法・支払い時期（当事者が取引画面のチャットで確認する）、
        // web/src/app/mypage/bank-account/page.tsx:417（振込希望なら口座登録。業者へ自動では開示されない）。
        // 現金か振込か・時期は決済方針の確定まで断定しない（business/page.tsx:264 と同じ扱い）。
        a: "お支払いの方法と時期は、話がまとまった後に、取引画面のチャットで業者とご確認ください。ご不明な点は運営へお問い合わせください。お振込を希望される場合は、マイページの振込口座に口座を登録できます（登録した口座情報は業者へ自動では開示されません）。",
      },
    ],
  },
  {
    key: "privacy",
    label: "個人情報・安心",
    items: [
      {
        q: "しつこい営業電話は来ますか？",
        popular: true,
        a: "連絡が来るのは、あなたが選んだ1社だけです。選ばなかった業者には自動でお断りが入るため、一括査定にありがちな、複数の業者から一斉に営業電話がかかってくることはありません。",
      },
      {
        q: "個人情報はどう扱われますか？",
        popular: true,
        a: (
          <>
            {/* 第5周 PDCA（依頼者ペルソナ）: 結論（名前と電話番号は渡らない）を先頭に置く。
                ペルソナ第9周: 約12行の塊だったため3段落に分け、真ん中を「業者に見えるもの」の表にした
                （中身はトップの表と一致。上の WHO_SEES）。文の中身は従来のまま（成約時開示の実範囲＝住所と連絡用メールのみ）。 */}
            <p>
              <strong>お名前と電話番号は、カタヅケのサービス上で業者に開示されません。</strong>
            </p>
            <table className="faq-who">
              <caption>業者に見えるもの</caption>
              <thead>
                <tr>
                  <th scope="col">情報</th>
                  <th scope="col">入札中</th>
                  <th scope="col">選んだあと</th>
                </tr>
              </thead>
              <tbody>
                {WHO_SEES.map((row) => (
                  <tr key={row.what}>
                    <th scope="row">{row.what}</th>
                    <td className={row.during.seen ? "is-yes" : "is-no"}>{row.during.text}</td>
                    <td className={row.after.seen ? "is-yes" : "is-no"}>{row.after.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p>
              詳細住所と連絡用のメールアドレスは、
              {/* ペルソナ第12周: 「交渉が成立した1社にのみ」→「話がまとまった1社にだけ」（意味は同じ） */}
              <strong>話がまとまった1社にだけ開示されます。</strong>
            </p>
            <p>
              なお、古物営業法により、1万円以上の買取など法令で定める場合には、買取業者が住所・氏名・職業・年齢を確認するため、訪問時に業者から身分証のご提示を求められることがあります。詳しくは<Link href="/privacy">プライバシーポリシー</Link>をご確認ください。
            </p>
          </>
        ),
      },
      {
        q: "訪問買取は安全ですか？",
        // ペルソナ第7周: 「よく見られる質問」に加え、初期表示で開く（問い自体は既存。答えの文言は変えていない）。
        // 根拠（業者の登録条件）: web/src/app/business/page.tsx:259,270,827（古物商許可証の画像と許可番号を審査で確認。許可証が無い業者は登録できない）。
        // 連絡先の開示時点は上の「個人情報はどう扱われますか？」と同じ（交渉が成立した1社のみ）。
        popular: true,
        // ペルソナ第9周: 約12行の塊だったため、3段落（登録業者／法令の扱い／不安なとき）に分けた。文言は変えていない。
        a: (
          <>
            <p>
              参加できるのは、古物商許可番号を登録し、運営が許可証を確認した登録業者のみです。連絡先が渡るのは、話がまとまった後です。
            </p>
            {/* ペルソナ第11周: 「特定商取引法（訪問購入）」に言い換えを添えた（法的な意味は変えない） */}
            <p>訪問による買取には特定商取引法（訪問購入）の規定（訪問して買い取るときのきまり）が適用される場合があります。</p>
            <ul>
              {/* ペルソナ第10周: 難語に括弧書きの言い換えを添えた（法的な意味は変えない。本文の他の語句はそのまま） */}
              <li>クーリング・オフ（契約のあと一定の期間なら取り消せるしくみ）の対象となるか否かは訪問購入の態様によります（対象外の物品は法令で定められています）。</li>
              <li>該当する場合の取扱いは、法令が定める書面（約束ごとを書いた紙）でお知らせします（書面は買取業者から交付されます）。</li>
            </ul>
            <p>ご不明な場合はお問い合わせください。不安な点はチャットで事前に業者へ確認いただけます。</p>
          </>
        ),
      },
    ],
  },
  {
    key: "item",
    label: "品物・入札",
    items: [
      {
        q: "1点だけでも出品できますか？",
        a: "登録はできますが、おすすめしていません。カタヅケは、一軒分をまるごと片付けるためのサービスです。家の中の手放したい品物を部屋ごとに撮って、1つのアルバムとして出品してください。業者は、アルバム全体に対する買取総額で入札します。一人暮らしのお部屋も一軒分として出品できます。",
      },
      {
        q: "値段がつかない物はどうなりますか？",
        // ペルソナ第8周: 「よく見られる質問」に加え、初期表示で開く（既存の問い。答えの文言は変えていない）。
        // 根拠: 総額入札は直前の「1点だけでも出品できますか？」と同じ内容（web/src/app/business/page.tsx にも総額入札の説明がある）。
        popular: true,
        a: "業者は1点ごとではなく、出品した品物すべてに対する買取総額で入札します。引き取りの可否・条件は業者ごとに異なります。廃棄物にあたるものは取り扱えない場合があります。",
      },
      {
        q: "入札額はそのまま確定しますか？",
        a: (
          <>
            業者の提示額は参考値です。最終的な買取額は、業者が現物を確認したうえで決まります。ただし、提示した買取金額を下回る変更は、
            <strong>訪問時に品物を確認し、理由を明示したうえでユーザーの了解を得た場合にのみ可能</strong>
            です。ユーザーの同意なく一方的に減額することはできません。
          </>
        ),
      },
      {
        q: "出品を取り下げられますか？",
        // 根拠: web/src/app/legal/page.tsx:217,254（業者を選択する前は任意で取り下げ可）、
        // web/src/app/vendors/page.tsx:231（「業者を選ぶ前なら、いつでも出品を取り下げられます」）。
        a: "はい、業者を選ぶ前であれば、いつでも出品を取り下げられます。入札の受付も、あなたが業者を選んだ時点で終了します。",
      },
      {
        q: "出品した写真は誰が見られますか？",
        // 根拠: web/src/app/create/page.tsx:997,1029（登録業者へ公開・業者に見えるのは写真・品目・利用目的・地域・住居情報などの出品内容のみ）。
        a: "出品した写真は、登録業者に公開されます。業者に見えるのは、写真・品目・品物の状態や説明・撮った部屋・利用目的・地域（都道府県・市区町村）・住居情報などの出品内容のみで、詳細住所と連絡先は業者を決めるまで開示されません。",
      },
    ],
  },
  {
    key: "flow",
    label: "流れ・操作",
    items: [
      {
        q: "入札期間はどのくらいですか？",
        a: (
          <>
            <strong>入札期間の上限は設けていません。</strong>
            入札は随時届き、あなたが業者を選んだ時点で受付が終了します。十分な入札が集まったら、いつでも業者を選んで交渉に進めます。
          </>
        ),
      },
      {
        q: "業者を選んだ後に断れますか？",
        // 根拠: backend/app/api/v1/endpoints/transactions.py の cancel_transaction
        // （完了前なら当事者の一方の操作で取り消せて、相手に通知する。取り消した取引は元に戻せない）。
        // 減額: web/src/app/terms/TermsTabs.tsx（業者利用規約 第5条。ユーザーの了解なく減額できない）。
        a: "引き取りが完了する前であれば、取引画面からキャンセルできます。キャンセルすると相手に通知し、元に戻すことはできません。業者の側からキャンセルされる場合もあります。なお、訪問時の確認で提示額を下回る金額を求められた場合、その変更はあなたが了解しない限り成立しません（業者利用規約 第5条）。",
      },
      {
        q: "入札がなかった場合はどうなりますか？",
        // M-4: 郵便番号入力の粗大ごみ案内は実装に存在しないため削除した（作ったら戻す）。
        a: "入札がなかった場合の処分方法は、お住まいの市区町村の案内をご確認ください。市区町村以外の事業者に家庭のごみの収集を依頼する場合は、その市区町村の一般廃棄物収集運搬業の許可を持つ事業者かどうかを、市区町村の案内でご確認ください。依頼には別途費用がかかります。",
      },
      {
        q: "業者とのやり取りはどこで行いますか？",
        // N-3（2周目監査・中）: チャット新着はメール登録者にもメールで届く（backend notify_dispatch.dispatch_message_received:
        // LINE 優先・未連携/失敗時はメール・受信設定に従う・同一取引5分に1通・未読のあいだはメールを再送しない）。
        a: "入札が届いたときは、LINE連携済みの方はLINEへ、未連携の方はメールでお知らせします（どちらか一方に届きます）。業者とのチャットに新着があったときも、LINE連携済みの方はLINEへ、未連携の方はメールでお知らせします（LINEでお届けできなかったときもメールでお送りします）。メールはお知らせメールの受信設定がオンの場合に限り、新着があることだけをお伝えします（メッセージの本文は含みません）。新着のお知らせは同じ取引につき5分に1通までで、メールは前の新着をお読みいただくまで（または24時間が経つまで）再送しません。業者とのやり取りは、カタヅケのサイト内のチャットで行います。連絡先を交換しなくても、スムーズにやり取りできます。",
      },
    ],
  },
  {
    key: "area",
    label: "エリア・対応",
    items: [
      {
        q: "対応エリアはどこですか？",
        a: (
          <>
            現在は<strong>東京都・千葉県・埼玉県・神奈川県</strong>
            に対応しています。エリアは順次拡大予定です。対象外エリアの場合は、
            <Link href="/contact">お問い合わせ</Link>よりご連絡ください。
          </>
        ),
      },
    ],
  },
];

/** カテゴリタブ（「すべて」を先頭に追加）。モバイルの横スクロールチップと
 *  デスクトップのサイドバーの両方がこの一覧を使う（導線を一本化する）。 */
const CAT_TABS: { key: "all" | CatKey; label: string }[] = [
  { key: "all", label: "すべて" },
  ...CATEGORIES.map((c) => ({ key: c.key, label: c.label })),
];

/** 初期表示（2026-11-19 ペルソナ評価）: 「よく見られる質問」（popular）の5問だけ開く（第7周で「訪問買取は安全ですか？」、第8周で「値段がつかない物はどうなりますか？」を加えた）。
 *  以下は旧方針（ラウンド6 指摘 11）。全閉に統一した理由は残す。
 *  ラウンド6 指摘（11）: 初期表示は全節とも「全閉」に統一する。
 *  BRIEF §2.4 #3 は「個人情報・安心」の3問を既定で展開していたが、その結果
 *  「費用・料金」は全閉・「個人情報・安心」だけ3問展開という不統一な初期画面になり、
 *  どこを押せば答えが出るのかの基準が読者に伝わらなかった。
 *  代わりに (a) 各節見出しに「すべて開く」トグルを1つ置き、
 *  (b) 検索語があるときは該当項目を自動展開する（探している答えを1タップ手前で止めない）。 */

/** 「よく見られる質問」。元のカテゴリの項目を参照し、キーは `<カテゴリ>-<元の添字>` と同一にする
 *  （開閉状態を共有するため、カテゴリ側と二重に開閉がずれない）。 */
type FaqEntry = { key: string; q: string; a: React.ReactNode; popular: boolean };
const ENTRIES_BY_CAT: Record<CatKey, FaqEntry[]> = Object.fromEntries(
  CATEGORIES.map((c) => [
    c.key,
    c.items.map((it, i) => ({ key: `${c.key}-${i}`, q: it.q, a: it.a, popular: !!it.popular })),
  ])
) as Record<CatKey, FaqEntry[]>;
const POPULAR_ENTRIES: FaqEntry[] = CATEGORIES.flatMap((c) => ENTRIES_BY_CAT[c.key]).filter(
  (e) => e.popular
);
const POPULAR_KEYS: string[] = POPULAR_ENTRIES.map((e) => e.key);

/** 検索用にカテゴリをまたいだ全 Q&A をフラット化。プレーンテキストは検索一致判定に使う。 */
type FlatItem = { q: string; a: React.ReactNode; catLabel: string; text: string };
const ALL_ITEMS: FlatItem[] = CATEGORIES.flatMap((c) =>
  c.items.map((it) => ({
    q: it.q,
    a: it.a,
    catLabel: c.label,
    text: `${it.q} ${reactNodeToText(it.a)}`,
  }))
);

/** React ノード（answer）から検索照合用のプレーンテキストを抽出する簡易ヘルパー。 */
function reactNodeToText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(reactNodeToText).join("");
  if (typeof node === "object" && "props" in (node as { props?: unknown })) {
    const props = (node as { props?: { children?: React.ReactNode } }).props;
    return reactNodeToText(props?.children);
  }
  return "";
}

/** 検索一致テキストにハイライト（<mark>）を付与して返す。 */
function highlight(text: string, kw: string): React.ReactNode {
  if (!kw) return text;
  const idx = text.indexOf(kw);
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + kw.length)}</mark>
      {text.slice(idx + kw.length)}
    </>
  );
}

/** 1件のアコーディオン項目。開閉は grid-template-rows（0fr→1fr）で伸ばすため、
 *  max-height の固定値で長文が途中で切れることがない。 */
function FaqItem({
  q,
  a,
  open,
  onToggle,
  catLabel,
}: {
  q: React.ReactNode;
  a: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  catLabel?: string;
}) {
  return (
    <div className={`faq-item${open ? " open" : ""}`}>
      <button className="faq-q" type="button" aria-expanded={open} onClick={onToggle}>
        <span className="qmark">Q</span>
        <span className="faq-q-text">{q}</span>
        <Ic name="chev" className="faq-chev" />
      </button>
      <div className="faq-a">
        <div className="faq-a-inner">
          {catLabel ? <em className="faq-a-cat">{catLabel}</em> : null}
          {protectWords(a)}
        </div>
      </div>
    </div>
  );
}

/** 1節（見出し＋一括開閉＋Q&A 一覧）。カテゴリ節と「よく見られる質問」で共用する。 */
function FaqSection({
  label,
  entries,
  openKeys,
  onToggle,
  onToggleAll,
}: {
  label: string;
  entries: FaqEntry[];
  openKeys: Set<string>;
  onToggle: (key: string) => void;
  onToggleAll: (entries: FaqEntry[]) => void;
}) {
  if (entries.length === 0) return null;
  return (
    <div className="faq-section">
      <div className="faq-section-header">
        {/* ペルソナ第7周: 見出し前の汎用アイコン（¥・鍵・虫眼鏡・時計・ピン・✧）を撤去。見出しは文字だけ。 */}
        <RevealLines as="h2" className="faq-section-title" lines={[label]} />
        <span className="faq-section-count">{entries.length}問</span>
        {/* 節ごとの一括開閉（ラウンド6 指摘 11 で初期表示を全閉にした名残。第5周から「よく見られる質問」の3問だけ初期展開）。
            状態はラベルの文字が持つので aria-expanded は付けない
            （1つのボタンが複数の領域を制御するため状態の指す先が曖昧になる）。 */}
        <button type="button" className="faq-section-all" onClick={() => onToggleAll(entries)}>
          {entries.every((e) => openKeys.has(e.key)) ? "すべて閉じる" : "すべて開く"}
        </button>
      </div>
      <div className="faq-list">
        {entries.map((e, i) => (
          <Reveal key={e.key} stagger={i}>
            <FaqItem q={e.q} a={e.a} open={openKeys.has(e.key)} onToggle={() => onToggle(e.key)} />
          </Reveal>
        ))}
      </div>
    </div>
  );
}

export default function FaqPage() {
  const [activeCat, setActiveCat] = useState<"all" | CatKey>("all");
  const [query, setQuery] = useState("");
  // 開閉状態は "<scope>-<index>" をキーに管理（複数同時に開ける）。
  // 既定は「よく見られる質問」（popular）だけ開き、それ以外は全閉
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => new Set<string>(POPULAR_KEYS));
  // 検索結果は既定で展開する。ここには「利用者が明示的に閉じた項目」だけを入れ、
  // 検索語が変わったら捨てる（openKeys とは意味が逆なので別の state にしている）
  const [closedHits, setClosedHits] = useState<Set<string>>(() => new Set<string>());

  const kw = query.trim();

  const hits = useMemo(() => {
    if (!kw) return null;
    return ALL_ITEMS.filter((it) => it.text.includes(kw));
  }, [kw]);

  function selectCat(cat: "all" | CatKey) {
    setActiveCat(cat);
    setQuery("");
    setClosedHits(new Set());
    // QA M6 是正: ここで既定3問へ戻すと、利用者が閉じた回答がカテゴリを切り替えるたびに
    // 開き直る。既定は初回マウント（useState の初期値）だけに適用し、切替では開閉を触らない。
  }

  function toggle(key: string) {
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /** 検索結果の開閉（既定=開。閉じたものだけを覚える）。 */
  function toggleHit(key: string) {
    setClosedHits((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /** 節の一括開閉。1問でも閉じていれば全部開く、全部開いていれば全部閉じる。 */
  function toggleSection(entries: FaqEntry[]) {
    const keys = entries.map((e) => e.key);
    setOpenKeys((prev) => {
      const next = new Set(prev);
      const allOpen = keys.every((k) => next.has(k));
      for (const k of keys) {
        if (allOpen) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  }

  const visibleCats =
    activeCat === "all" ? CATEGORIES : CATEGORIES.filter((c) => c.key === activeCat);

  return (
    <main id="main" className="faq-page">
      {/* 見出しは文字だけ（顔の写る帯・水彩イラストは廃止。景表法: 実在の人物に見える写真を使わない） */}
      <div className="faq-lead kdz-lead">
        <div className="container">
          <h1>よくある質問</h1>
          <p>
            ご利用前の疑問にまとめてお答えします。解決しない場合は
            <Link href="/contact">お問い合わせ</Link>
            ください。
          </p>
        </div>
      </div>

      {/* 検索窓は帯の外・リード文の下に置く（R4 ラウンド5 指摘 3/7/15/17）。
          帯の中に置くと白地 1px 枠の箱が人物の顔の直下に接し、顔を分断して「雑な合成」に見えた。
          件数（aria-live）は検索窓の直下＝操作した場所に置く。 */}
      <div className="faq-searchbar">
        <div className="container">
          <div className="faq-search-wrap">
            <input
              type="text"
              className="faq-search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                // 検索語が変わったら「閉じた項目」の記憶を捨てる（新しい検索は全件展開から始める）
                setClosedHits(new Set());
              }}
              placeholder="キーワードで検索（例：費用、エリア）"
              autoComplete="off"
              aria-label="質問を検索"
            />
            {kw ? (
              <button
                className="faq-search-clear show"
                type="button"
                aria-label="クリア"
                onClick={() => {
                  setQuery("");
                  setClosedHits(new Set());
                }}
              >
                ×
              </button>
            ) : (
              <svg className="faq-search-icon" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="M21 21l-4.35-4.35" />
              </svg>
            )}
          </div>
          <p className="search-hint" aria-live="polite">
            {kw
              ? hits && hits.length > 0
                ? `${hits.length}件見つかりました`
                : "一致する質問が見つかりませんでした"
              : ""}
          </p>
        </div>
      </div>

      {/* カテゴリタブ（859px 以下のみ。デスクトップはサイドバーに一本化） */}
      <div className="faq-cats">
        <div className="container">
          <div className="faq-cats-inner">
            {CAT_TABS.map((t) => (
              <button
                key={t.key}
                className={`cat-chip${activeCat === t.key && !kw ? " active" : ""}`}
                type="button"
                onClick={() => selectCat(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="section">
        <div className="container">
          <div className="faq-body">
            {/* サイドナビ（行頭は既存の線アイコン .ic。3D アイコンは使わない） */}
            <aside className="faq-side">
              <div className="faq-side-title">カテゴリ</div>
              {CAT_TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`faq-side-link${!kw && activeCat === t.key ? " active" : ""}`}
                  onClick={() => selectCat(t.key)}
                >
                  {t.label}
                </button>
              ))}
              {/* ラウンド6 指摘（25）: 検索から /faq に落ちた業者が、手数料・審査の答え
                  （/business の「業者向けよくある質問」）に届かなかった。カテゴリ列の末尾に
                  1 本だけ置く。859px 以下はサイドバーが消えるので、末尾の
                  .faq-biz-line が同じ導線を担う（導線の本数は常に1本）。 */}
              <Link href="/business#faq" className="faq-side-link faq-side-link--biz">
                業者向けの質問
              </Link>

              <div className="faq-side-foot">
                <div className="faq-side-title">解決しない場合</div>
                <Link href="/contact" className="faq-side-link faq-side-link--link">
                  お問い合わせ
                </Link>
              </div>
            </aside>

            {/* メインコンテンツ */}
            <div className="faq-main">
              {kw ? (
                /* 検索結果 */
                <div>
                  {hits && hits.length > 0 ? (
                    hits.map((it, i) => {
                      const key = `search-${i}`;
                      return (
                        <FaqItem
                          key={key}
                          q={highlight(it.q, kw)}
                          a={it.a}
                          catLabel={it.catLabel}
                          /* 検索中は該当項目を自動展開する（ラウンド6 指摘 11） */
                          open={!closedHits.has(key)}
                          onToggle={() => toggleHit(key)}
                        />
                      );
                    })
                  ) : (
                    <div className="faq-empty">
                      <p>
                        「{kw}」に一致する質問が見つかりませんでした。
                        <br />
                        <Link href="/contact">お問い合わせ</Link>
                        からご質問ください。
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                /* カテゴリ別 */
                <div>
                  {/* 「よく見られる質問」: 「すべて」表示のときだけ最上段に置き、初期表示で開く。
                      同じ項目を下のカテゴリ側には出さない（二重表示を避ける）。
                      カテゴリを個別に選んだときは、その節の中で元の位置に戻る。 */}
                  {activeCat === "all" ? (
                    <FaqSection
                      label="よく見られる質問"
                      entries={POPULAR_ENTRIES}
                      openKeys={openKeys}
                      onToggle={toggle}
                      onToggleAll={toggleSection}
                    />
                  ) : null}
                  {visibleCats.map((c) => (
                    <FaqSection
                      key={c.key}
                      label={c.label}
                      entries={ENTRIES_BY_CAT[c.key].filter(
                        (e) => activeCat !== "all" || !e.popular
                      )}
                      openKeys={openKeys}
                      onToggle={toggle}
                      onToggleAll={toggleSection}
                    />
                  ))}
                </div>
              )}

              {/* お問い合わせ誘導 */}
              <div className="faq-contact">
                <div className="faq-contact-info">
                  <RevealLines as="h2" lines={["解決しない場合はお問い合わせください"]} />
                  <p>フォームよりお気軽にご連絡ください。通常3営業日以内にご返信いたします。</p>
                  <Link href="/contact" className="btn btn-primary faq-contact-btn">
                    お問い合わせフォームへ
                    <Ic name="arrow" />
                  </Link>
                  {/* サイドバーが消える 859px 以下だけ表示（ラウンド6 指摘 25） */}
                  <p className="faq-biz-line">
                    業者の方は<Link href="/business#faq">業者向けよくある質問</Link>をご覧ください。
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

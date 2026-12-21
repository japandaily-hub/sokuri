/* eslint-disable @next/next/no-img-element */
import Link from "next/link";
import { ListingCta } from "@/components/kdz/ListingCta";
import { RevealLines } from "@/components/kdz/interactions";
import { publicPageMetadata } from "@/lib/seo";
import "./company.css";

export const metadata = publicPageMetadata({
  path: "/company",
  title: "運営者情報",
  description:
    "カタヅケ（家まるごと・まとめて片付け買取プラットフォーム）の運営者情報・ミッションのご紹介です。",
});

/**
 * 運営者情報テーブル（デザインの .company-table）
 *
 * 運営主体は個人事業主（事業者名「カタヅケ運営事務局」）。法人前提の項目
 * （資本金・従業員数・設立登記・加盟団体）、未取得の古物商許可番号、実績のない数字・
 * 架空の創業チームは、虚偽表示を避けるため掲載しない。代表者名・電話番号など
 * 特商法上の開示事項は /legal（特定商取引法に基づく表記）側で扱う。
 */
const COMPANY_ROWS: { th: string; td: React.ReactNode }[] = [
  { th: "事業者名", td: "カタヅケ運営事務局" },
  /* 運営形態は /legal（特定商取引法に基づく表記）に既出の「個人で運営しているため…」の再掲。
     許可証と口座を預ける業者側から「法人格・運営体制が読めない」と指摘が出たため、
     /legal にある事実だけを表に上げる（資本金・従業員数・設立年などの法人前提の項目、
     代表者名・稼働状況は実データ／掲載可否がユーザー確認待ちのため追加しない）。 */
  { th: "運営形態", td: "個人事業（法人ではありません）" },
  { th: "所在地", td: "神奈川県横浜市" },
  /* ラウンド5 指摘（14）: 連絡先が gmail のアドレス1行だけだと「メールしか窓口がない」に見え、
     知らない業者を家に呼ぶ判断をする面で不安が最大化する。既存の窓口（/contact のフォーム）を
     同じセルに並記する。
     第3周 PDCA（田中 #3）: 返信の目安「通常3営業日以内」は /legal・/contact・/faq に既出の
     運用条件なので、ここにも同じ文言で並べる（新しい約束ではない）。 */
  {
    th: "お問い合わせ",
    /* ペルソナ第4周: フォームを先に、gmail のアドレスは「またはメール」に格下げ（フォームが窓口の主、メールは代替）。 */
    td: (
      <>
        <Link href="/contact">お問い合わせフォーム</Link>
        <span className="company-table__or">
          またはメール: <a href="mailto:katazuke.info@gmail.com">katazuke.info@gmail.com</a>
        </span>
        <span className="company-table__or">通常3営業日以内にご返信します。</span>
        {/* ペルソナ第11周（美咲）: 営業のご連絡はお断りしている旨を窓口の行に明記。
            「返信は運営者本人が行います」は書かない: 実装・文書に根拠が無い（contact/page.tsx:204 は「担当：カタヅケ運営事務局」とだけ記す）。 */}
        <span className="company-table__or">営業のご連絡はお断りしています。</span>
      </>
    ),
  },
  { th: "事業内容", td: "不用品買取マッチングプラットフォームの運営" },
  /* ペルソナ第4周: 開示請求の導線を、表の下の別枠（.about-disclose）から表の最終行へ移した。
     根拠: legal/page.tsx（代表者名・詳細住所・電話番号は請求があれば遅滞なく開示）、contact/page.tsx の種別 disclosure。 */
  {
    th: "代表者名・詳細住所・電話番号",
    td: (
      <>
        請求により開示します（<Link href="/legal" className="nw">特定商取引法に基づく表記</Link>）。
        {/* ペルソナ第12周（美咲）: 請求の方法を1行で示す。種別名は contact/page.tsx:302 の option「事業者情報の開示請求」と同じ。
            対応期限などの約束は書かない（根拠が無い）。 */}
        <span className="company-table__or">お問い合わせフォームで、種別「事業者情報の開示請求」を選んでください。</span>
        <span className="company-table__or">
          <Link href="/contact?category=disclosure">開示を請求する →</Link>
        </span>
      </>
    ),
  },
];

/**
 * 安心の3点（ラウンド5 指摘 14）。第6周で、運営者情報テーブルの直前から「考え方」の節の頭へ移した。
 * 「個人事業・所在地は市まで・代表者名は非掲載・連絡先は gmail」が縦に並ぶ面に安心材料が
 * 同居していないため、トップの .assure 帯と無料表記からの再掲を同じ視野に入れる。
 * 出典: 古物商許可の確認＝/business の登録条件、開示範囲＝
 * /privacy 第4条（詳細住所と連絡用メールは成立した業者にのみ／氏名・電話は提供しない）、
 * 0円＝/ の料金表（出品・査定・お断り・成約すべて無料）。新しい事実・数値は作らない。
 */
const ASSURE: { h: string; p: string }[] = [
  { h: "登録業者のみ", p: "買取を行うのは登録業者です。その古物商許可は運営が確認します。" },
  {
    h: "連絡先は交渉成立後に開示",
    p: "カタヅケのサービス上で業者に渡るのは、交渉が成立した1社への詳細な住所と連絡用のメールアドレスだけです。氏名・電話番号は渡りません。訪問時には、業者が法令に基づき本人確認をする場合があります。",
  },
  /* ペルソナ第4周: 「カタヅケの利用料は0円」は /legal・トップの料金節と重複するため、この節からは外した（2×2 にそろえるため）。 */
];

/**
 * 業者の方へ：お預かりする情報の扱い（ラウンド5 指摘 18）。
 * 業者側には古物商許可証のコピーと振込先口座を求めるのに、運営側は個人事業・代表者名非掲載で
 * 情報の非対称が大きく、登録の最後で止まる、という指摘。既出の事実の再掲とリンクだけで埋める。
 * 出典: 許可証のコピー＝/business の登録条件、暗号化保存＝/privacy 第2条（業者情報）、
 * 削除＝/privacy 第8条、窓口＝/contact の種別「業者登録・提携について」。
 * 保管期間・無償期間・返信日数など、現時点で確定していない約束は書かない。
 */
const VENDOR_NOTES: { h: string; p: React.ReactNode }[] = [
  {
    h: "古物商許可証のコピー",
    p: (
      <>
        登録時にご提出いただき、古物営業法に基づく許可を運営が確認するために使います。登録条件は
        <Link href="/business">業者向けページ</Link>に掲載しています。
      </>
    ),
  },
  {
    h: "振込先口座",
    p: (
      <>
        ご登録いただいた振込先口座は暗号化して保存します。取り扱いは
        <Link href="/privacy">プライバシーポリシー</Link>のとおりです。
      </>
    ),
  },
  {
    h: "退会・削除のお申し出",
    /* H-2: 業者退会の実装（backend services/operator_pii_erasure.py）に合わせる。消すものと残すもの・
       理由は /privacy 第8条と同じ範囲に留める。残す記録の保存期間は運営が決める事項のため書かない。 */
    p: (
      <>
        退会されると、古物商許可証の画像・許可番号、業者プロフィールの内容を消去します。招待コードを使って登録した場合は、業者申込の代表者名・所在地・電話番号・振込先口座・ご質問・備考も消去します。招待コードを使わずに登録した場合、業者申込の情報は自動では消えないため、削除をご希望のときは<Link href="/contact">お問い合わせ</Link>ください。成約した取引・チャット・入札の記録は、取引の整合と紛争への対応のため残します。詳しくは
        <Link href="/privacy#pp-8">プライバシーポリシー 第8条</Link>のとおりです。進行中の取引がある間は退会できません。
      </>
    ),
  },
  {
    h: "業者からのお問い合わせ",
    p: (
      <>
        <Link href="/contact">お問い合わせ</Link>
        の種別「業者登録・提携について」からお送りください。
      </>
    ),
  },
];

/**
 * 入札・連絡先・料金の扱い（5項目を1つの2列グリッドに）。
 * ペルソナ第3周: 上段（安心の3点）が3列・下段（旧 VALUES）が2列でグリッドが変わっていたため、1つの2列にまとめた。
 * 並びは 登録業者／連絡先 → 入札の見比べ／トラブル仲介（2×2。ペルソナ第4周で重複する0円項目を外した）。
 * 出典: ASSURE 各項の出典コメント（上）、入札の一覧＝business/page.tsx FLOW 3、口コミの掲載方針＝vendors/page.tsx ReviewPolicy、
 * 仲介の窓口＝contact/page.tsx 種別「トラブル・クレーム」（"trouble"）。実績値・体験談は置かない。
 */
const FACTS: { h: string; p: React.ReactNode }[] = [
  ASSURE[0],
  ASSURE[1],
  {
    h: "届いた入札は、すべて見比べられる",
    /* AD: 「見比べられ／ます。」と取り残されたため、述語をひとまとまりにする */
    p: (
      <>
        ユーザーに届いた入札の金額は、すべて一覧で見比べられます。業者の評価と口コミは、成約したユーザーの投稿をそのまま掲載する方針です。
      </>
    ),
  },
  {
    h: "トラブルは、運営が仲介する",
    p: (
      <>
        トラブルが起きたときは、
        <Link href="/contact">お問い合わせ（トラブル・クレーム）</Link>
        からご連絡ください。運営が業者との連絡を仲介します。
      </>
    ),
  },
];

export default function CompanyPage() {
  return (
    <main id="main">
      {/* ============ ヒーロー（見出し＋独立した写真帯・LCP） ============
          文字は写真に重ねない: 見出しは写真の上、写真は直下の細い帯（.kdz-photo--strip） */}
      <section className="kdz-lead">
        {/* ペルソナ第4周: h1 の左端を本文と同じ列（.co-lead = --maxw-text）にそろえた。写真だけ .container の全幅。 */}
        <div className="co-lead">
          <h1>
            「片付ける」を、
            <br />
            もっとかんたんに。
          </h1>
        </div>
        {/* ペルソナ第10周: 写真も本文と同じ列幅（.co-lead）にし、写真の左端と見出し・本文の左端を1本にした（旧 .container の全幅で2本に割れた）。 */}
        <div className="co-lead kdz-strip">
          <figure className="kdz-photo kdz-photo--strip co-hero-photo">
            <img
              src="/img/v2/co-band.webp"
              width={1920}
              height={1088}
              alt=""
              loading="eager"
              fetchPriority="high"
              decoding="async"
            />
            <figcaption>（写真はイメージです）</figcaption>
          </figure>
        </div>
      </section>

      <div className="about-wrap">
        {/* ペルソナ第11周（美咲）: スマホで「選べる／プラットフォームです」「運営は／個人事業の」と句の途中で割れたため .nw で束ねたが、
            ペルソナ第12周: 束ねた句が丸ごと次行へ落ち、前の行の右に 60〜80px の空きができた（AD）ため、.nw を外し、
            company.css の text-wrap: pretty ＋ auto-phrase だけに任せる。 */}
        {/* ペルソナ第15周（AD⑤）: 「自分で／選べる」と句の途中で折れた。2行に収まる PC 幅だけ text-wrap: balance（company.css の .about-text--lead）で、
            行を文節の切れ目の近くでそろえる（3行以上になるスマホでは使わない。第12周の指摘）。文言は変えていない。 */}
        <p className="about-text about-text--lead">
          カタヅケは、家の不用品をまとめて出品し、複数の業者の入札を見比べて自分で選べるプラットフォームです。
        </p>

        {/* ============ 運営の要点（本文の段落） ============
            ペルソナ第3周: 事実の文が「引用」の箱（左線＋白地＋署名）のままだったため、箱と署名をやめて本文の段落にした。
            ペルソナ第7周: 引用「不用品を手放すことは…」は根拠が書けないため外し、運営形態・確認の範囲という事実にした。
            根拠: 個人運営＝上の COMPANY_ROWS「運営形態」、古物商許可の確認＝ASSURE 1 つ目（/business の登録要件）。 */}
        <p className="about-text">
          引越し・遺品整理・断捨離で出る不用品を、まとめて1件として出品できます。運営は個人事業のカタヅケ運営事務局で、買取を行う登録業者の古物商許可は運営が確認します。
        </p>

        {/* ============ 運営者情報テーブル（掲載項目は現行のまま） ============
            表の直下に開示請求の導線のみを置く。代表者名・番地・電話番号の扱いは
            /legal（特定商取引法に基づく表記）に既出の事実をそのまま案内するだけで、
            新しい事実・期限・理由は書かない（掲載可否はユーザー確認待ちのため）。 */}
        <div className="about-section">
          <span className="eyebrow">運営者</span>
          <h2>運営者情報</h2>
          {/* 第6周 PDCA（田中さん）: 見出し「運営者情報」の直後に安心の3点が来て、肝心の表が後ろに下がっていた。
              見出しの直後に表を置き、3点は「考え方」の節の頭へ移した。 */}
          <div className="company-table-wrap">
            <table className="company-table">
              <tbody>
                {COMPANY_ROWS.map((r) => (
                  <tr key={r.th}>
                    <th>{r.th}</th>
                    <td>{r.td}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* ペルソナ第12周（田中）: 業者登録の入口が本文の最後（「買取業者の方」列）にしか無く、運営者を確かめに来た業者が
              表を読んだあとに進む先が見えなかったため、表の直後に業者向けの1行リンクを置く（主ボタンは末尾の列のまま）。 */}
          <p className="co-vendor-jump">
            <Link href="/business">業者の方：登録の条件と流れを見る →</Link>
          </p>
        </div>

        {/* ============ 私たちが大切にすること ============ */}
        <div className="about-section">
          <span className="eyebrow">しくみ</span>
          {/* ペルソナ第7周: 決まり文句の見出し「私たちが大切にすること」→ 中身（入札・連絡先・料金の扱い）を言う見出し */}
          <RevealLines lines={["入札・連絡先・料金の扱い"]} />
          {/* 安心の3点（再掲）。第6周で「運営者情報」の表の前からここへ移した */}
          <ul className="co-facts" aria-label="入札・連絡先・料金の扱い">
            {FACTS.map((f) => (
              <li key={f.h}>
                <b>{f.h}</b>
                <span>{f.p}</span>
              </li>
            ))}
          </ul>
          {/* ペルソナ第4周: 0円の項目をグリッドから外した代わりに、利用料の言及は注記の1行に残す。
              public-copy-guard.test.mts「無料の表示の近くに、業者との取引の費用の注記がある（N-1）」は /company に「出張・運搬・処分」を要求するため、
              0円と同じ文の中に置く（出典: /legal の「カタヅケの利用料は0円」ブロック）。 */}
          <p className="co-facts-note">カタヅケの利用料は0円です。出張・運搬・処分にかかる費用の扱いは、業者ごとに異なります。</p>
        </div>

        {/* ============ 業者の方へ：お預かりする情報の扱い（既出の事実の再掲） ============
            p4（田中さん・美咲さん）: 依頼者向けの流れの途中に挟まって邪魔だったため、考え方の後ろへ移した */}
        <div className="about-section">
          <span className="eyebrow">業者の方へ</span>
          <h2>業者の方へ：お預かりする情報の扱い</h2>
          {/* 第6周 PDCA（田中さん）: 依頼者には長いため、1行の案内＋業者向けページへのリンクにし、細目はたたむ */}
          <p className="co-vendor-lead">
            ご登録の際にお預かりする書類と口座情報の扱いです。登録条件は<Link href="/business">業者向けページ</Link>をご覧ください。
          </p>
          {/* ペルソナ第10周: 初期表示で開く（業者が口座・許可証の扱いを探す面なので、たたんだままだと読まれない） */}
          <details className="co-vendor-details" open>
            <summary>お預かりする情報の扱いを開く（{VENDOR_NOTES.length}項目）</summary>
            <ul className="co-vendor">
              {VENDOR_NOTES.map((v) => (
                <li key={v.h}>
                  <b>{v.h}</b>
                  <span>{v.p}</span>
                </li>
              ))}
            </ul>
          </details>
        </div>

        {/* ============ CTA ============
            ラウンド6 指摘（12）: 補足が「業者登録・提携のお問い合わせはこちらから」の1文なのに
            主ボタンは依頼者向けの「出品してみる」で、依頼者・業者のどちらが押すボタンなのか
            判別できなかった。補足を2文に分け、どの文がどのボタンに対応するかを名指しする。
            ラウンド6 指摘（13）は主ボタンを「業者登録を申し込む」に差し替える案だが採らない:
            この CTA の直上は VALUES 節（FOR VENDORS 節はその手前）で、/company は依頼者も読む面。
            依頼者の出口を消すのではなく、宛先の対応を明示して受け手の入れ替わりを解消する。 */}
        <div className="about-cta">
          {/* ペルソナ第3周: 締めの見出しを事実（誰がどこへ進むか）に。売りたい方はトップと同じ LINE＋メールの組に差し替え。 */}
          <h3>売りたい方・業者の方の入口</h3>
          <div className="about-cta-cols">
            <div>
              <p className="about-cta-who">売りたい方</p>
              <ListingCta className="about-cta-group" noteClassName="about-line-note" />
            </div>
            <div>
              <p className="about-cta-who">買取業者の方</p>
              <div className="about-cta-group">
                {/* ペルソナ第7周: 業者向けの出口。/vendors と同型の「業者登録の詳細を見る」 */}
                {/* ペルソナ第4周: 業者向けの主導線は藍の主ボタン、お問い合わせは文字リンクに下げた */}
                <Link href="/business" className="btn btn-primary">
                  業者登録の詳細を見る
                </Link>
                <Link href="/contact" className="about-cta-textlink">
                  お問い合わせ
                </Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

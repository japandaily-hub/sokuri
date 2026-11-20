/* eslint-disable @next/next/no-img-element */
import Link from "next/link";
import { Reveal, RevealLines } from "@/components/kdz/interactions";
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
    td: (
      <>
        <a href="mailto:katazuke.info@gmail.com">katazuke.info@gmail.com</a>
        <span className="company-table__or">
          または<Link href="/contact">お問い合わせフォーム</Link>
        </span>
        <span className="company-table__or">通常3営業日以内にご返信します。</span>
      </>
    ),
  },
  { th: "事業内容", td: "不用品買取マッチングプラットフォームの運営" },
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
  { h: "カタヅケの利用料は0円", p: "出品からお断りまで、成約後もかかりません。出張・運搬・処分の費用の扱いは業者ごとに異なります。" },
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
        退会されると、古物商許可証の画像・許可番号、業者申込の代表者名・所在地・電話番号・振込先口座・ご質問・備考、業者プロフィールの内容を消去します。成約した取引・チャット・入札の記録は、取引の整合と紛争への対応のため残します。詳しくは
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
 * 私たちが大切にすること（デザインの VALUES）。
 * 各項に検証できる事実の1文（fact）を添える。実績値・体験談は置かない。
 * 2026-11-19 写真の見直し第2弾: 比喩の静物（ガラスの立方体・器の輪）と /business からの
 * 使い回し（biz-req-docs）は作り物に見えるため、画像を外して文字だけのカードにした。
 */
const VALUES: { title: string; body: string; fact: React.ReactNode | null }[] = [
  {
    title: "透明性",
    body: "入札価格・評価情報をユーザーに公開します。納得して判断できる環境を作ります。",
    /* 第6周: 利用料0円は「考え方」の頭の安心の3点で述べるため、ここでは繰り返さない */
    /* AD: 「見比べられ／ます。」と取り残されたため、述語をひとまとまりにする */
    fact: (
      <>
        届いた入札の金額は、すべて一覧で<span style={{ whiteSpace: "nowrap" }}>見比べられます。</span>
      </>
    ),
  },
  {
    title: "安全・安心",
    /* p4（田中さん・美咲さん）: 許可の確認は運営者情報・業者向けの節で述べているため、ここでは繰り返さず
       「困ったときの窓口」に絞る（仲介は従来この欄に書いていた事実のまま） */
    body: "困ったときに、ひとりで業者と向き合わなくて済むようにします。",
    fact: (
      <>
        トラブルが起きたときは、
        <Link href="/contact">お問い合わせ（トラブル・クレーム）</Link>
        からご連絡ください。運営が業者との連絡を仲介します。
      </>
    ),
  },
  {
    title: "サーキュラーエコノミー",
    body: "まだ使えるものが、廃棄ではなく再流通に回ることを目指します。",
    /* p4: 「古物商許可を受けた登録業者」の3回目の言い直しだったため補足を外す */
    fact: null,
  },
];

export default function CompanyPage() {
  return (
    <main id="main">
      {/* ============ ヒーロー（見出し＋独立した写真帯・LCP） ============
          文字は写真に重ねない: 見出しは写真の上、写真は直下の細い帯（.kdz-photo--strip） */}
      <section className="kdz-lead">
        <div className="container">
          <h1>
            「片付ける」を、
            <br />
            もっとかんたんに。
          </h1>
        </div>
        <div className="container kdz-strip">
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
        <p className="about-lead">
          カタヅケは、家の不用品をまとめて出品し、複数の業者の入札を見比べて自分で選べるプラットフォームです。
        </p>

        {/* ============ ミッション（白地＋左罫） ============ */}
        <div className="mission-card">
          <blockquote>
            「不用品を手放すことは、新しい暮らしのはじまり。その最初の一歩を、もっと気軽に、もっと納得できるものにしたい。」
          </blockquote>
          <p>
            引越し・遺品整理・断捨離。それぞれのライフイベントで生まれる不用品には、まだ価値があります。カタヅケは、ユーザーと誠実な買取業者をつなぐことで、その価値を適切に届けます。
          </p>
          {/* 署名。運営者メッセージの書き手を明示する（ラウンド4 指摘: 誰が運営しているのか分からない）。
              記載は運営者情報テーブルと同一の確定値のみで、代表者名・肩書は /legal のとおり
              請求時開示のため書かない。人物写真は置かない（CONSTRAINTS §3・R4 D の維持項目）。 */}
          <p className="mission-sign">カタヅケ運営事務局</p>
        </div>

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
          <p className="about-disclose">
            個人で運営しているため、代表者名・詳細な住所（番地等）・電話番号は常時掲載していません。
            <Link href="/legal">特定商取引法に基づく表記</Link>
            のとおり、ご請求があれば遅滞なく開示します。
          </p>
          {/* 第6周 PDCA（田中さん）: 文の後ろの小さなリンクでは見落とすため、枠の直下にボタンの形で置く */}
          <p className="about-disclose__cta">
            <Link href="/contact?category=disclosure" className="btn btn-ghost about-disclose__btn">
              開示を請求する
            </Link>
          </p>
        </div>

        {/* ============ 私たちが大切にすること ============ */}
        <div className="about-section">
          <span className="eyebrow">考え方</span>
          <RevealLines lines={["私たちが大切にすること"]} />
          {/* 安心の3点（再掲）。第6周で「運営者情報」の表の前からここへ移した */}
          <ul className="co-assure" aria-label="ご利用にあたっての安心の3点">
            {ASSURE.map((a) => (
              <li key={a.h}>
                <b>{a.h}</b>
                <span>{a.p}</span>
              </li>
            ))}
          </ul>
          <div className="values-grid">
            {VALUES.map((v, i) => (
              <Reveal as="div" className="value-card" stagger={i} key={v.title}>
                <strong>{v.title}</strong>
                <p>{v.body}</p>
                {v.fact ? <p className="value-fact">{v.fact}</p> : null}
              </Reveal>
            ))}
          </div>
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
          <details className="co-vendor-details">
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
          <h3>一緒に、片付けをもっと良くしませんか？</h3>
          <p>
            売りたい方は「出品してみる」からお進みください。業者登録・提携のご相談は「お問い合わせ」からお送りください。
          </p>
          <div className="about-cta-btns">
            <Link href="/create" className="btn btn-primary btn-lg">
              出品してみる
            </Link>
            <Link href="/contact" className="btn btn-ghost btn-lg btn-swipe">
              お問い合わせ
            </Link>
          </div>
        </div>
      </div>
    </main>
  );
}

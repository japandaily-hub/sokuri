/* eslint-disable @next/next/no-img-element */
import type { Metadata } from "next";
import Link from "next/link";
import { publicPageMetadata } from "@/lib/seo";
import "./photo-guide.css";
import { Ic } from "@/components/kdz/Icons";
import { ListingCta } from "@/components/kdz/ListingCta";
import { Reveal, RevealLines } from "@/components/kdz/interactions";

export const metadata: Metadata = publicPageMetadata({
  path: "/photo-guide",
  title: "撮影ガイド",
  description:
    "カタヅケの撮影ガイド。上手に撮ると、業者が品物を判断しやすくなります。",
});

/** まずはこの3つだけ（ペルソナ第7周: 71歳の読み手には本文が長いので、冒頭に要点3行を大きな字で置く。
    ペルソナ第9周: 手順 01「明るい場所」・02「1点ずつ全体」・05「傷・汚れ」はこの3つと同じ内容で重複して長かったため、
    手順から外してこの3つの補足文に統合した。手順は残りの3ステップ（01〜03）だけになった。
    重複していた「スマホで十分」「写真が多いほど〜」のチェック行（旧 MERITS・.merit-bar）は廃止済み） */
const THREE: { h: string; p: string }[] = [
  { h: "明るい所で撮る", p: "窓際か、部屋の電気をつけて撮ります。フラッシュより自然光のほうがきれいに写ります。" },
  {
    h: "品物の全体を1枚撮る",
    p: "品物は1点ずつ、「引きの写真」（品物の全体が写った写真）を1枚撮ります。段ボールや袋の中のものは出してから撮りましょう。",
  },
  { h: "傷や汚れも写す", p: "隠さず、近づいて大きく写します（アップ）。正直に伝えると、訪問時に金額が変わりにくくなります。" },
];

/** 良い例と避けたい例の対比表（ペルソナ第7周: 避けたい例に写真が無く、良い例の写真と釣り合わなかった。
    public/img/v2 に避けたい例として使える写真素材が無く（pg-bad.webp は p4 で外した）、新しい写真は作らないため、
    良い例側も含めて両方を文字の対比表にそろえた） */
const COMPARE: { k: string; good: string; bad: string }[] = [
  { k: "写す数", good: "1枚に1点だけ写す", bad: "1枚に複数の品物を詰め込む" },
  { k: "明るさ", good: "明るい場所で撮る", bad: "暗い場所で撮る" },
  { k: "写る範囲", good: "品物の全体が写っている", bad: "品物の端が枠から切れている" },
  { k: "まわり", good: "背景がすっきりしている", bad: "手前に別の物が重なっている" },
];

/** 撮影の手順（3ステップ）。ペルソナ第7周: 難しい言葉は初出に括弧で言い換えを添えた。
    ペルソナ第9周: 旧 01（明るい場所）・02（1点ずつ全体）・05（傷・汚れ）は冒頭の THREE に統合した（6 → 3 ステップ）。
    枚数の上限（1点12枚・1回150枚）は枠の札をやめ、手順の見出し直下の注記1行にした。 */
const STEPS: { h: string; p: string; tip: string; photo?: { src: string; alt: string } }[] = [
  {
    h: "正面だけでなく全方位から撮る",
    p: "正面・背面・側面・底面・内側など、できる限りいろいろな角度から撮りましょう。全方位の写真があるほど状態が正確に伝わります。",
    tip: "家具・家電は裏側や底面も忘れずに",
  },
  {
    h: "価値がありそうなものは近づいて撮る",
    p: "ブランド品・家電・時計・カメラなど、値がつきそうなものは近づいて大きく写します（アップ）。メーカーロゴ・型番シール（製品の名前や番号が書かれたシール）・製造タグ（製造元や製造年が書かれたタグ）が読めると、業者が品物を特定しやすくなります。",
    tip: "ブランドバッグはロゴ・内側・金具（ファスナーや留め具）も撮るのがおすすめです", // ペルソナ第12周: 「撮るとベ／スト」の語中折れ（長いカタカナ語）を避け、やさしい言い方にした
  },
  {
    h: "品目名（品物の名前）を出品画面に入力する",
    p: "写真に加えて品目名を入力すると、業者が検索して品物を特定しやすくなります。「ブランド名＋品物の種類」が理想です。",
    tip: "例：「SONY α7III」「シャネル チェーンバッグ」「ダイソン V12」",
  },
];

/** ポイントのうち、写真で見せる点（zig-zag の .media-split）
    ラウンド6 指摘（8）: 1:1 の画像に対して本文が2行しかなく、テキスト側に 150px 超の空きが残って
    読み進む動機が切れていた。画像の表示 AR は BRIEF §1.5「表示AR＝生成AR」（素材 1024x1024）の
    ため変えられないので、テキスト側に具体例の1行（tip）を足して左右の分量を均す。
    書式は §2 手順の .tip と同じ（左に罫の縦線）。
    ペルソナ第7周: 「明るく撮る」は手順 01 と重複するため外した（残りの2点を写真で見せる）。 */
const TIP_SPLITS: { img: string; h: string; p: string; tip: string }[] = [
  {
    img: "pg-tip-bg",
    h: "背景をすっきりさせる",
    p: "無地の床や壁の前に品物を1点だけ置き、まわりのものはいったんどけます。背景が整うほど、形も色もそのまま伝わります。",
    tip: "例：無地の布やシーツを1枚敷いて、その上に置く",
  },
  {
    img: "pg-tip-detail",
    h: "全体と詳細の両方を撮る",
    p: "1点ごとに、全体が写る写真と、気になる部分を大きく写した写真（アップ）を組み合わせます。この組み合わせが、いちばんよく伝わります。",
    tip: "例：全体を1枚＋ロゴ・型番・傷のアップを数枚",
  },
];

/** 残りの撮影ポイント（ヘアラインリスト）。
    ペルソナ第7周: 黒い角タイル＋汎用アイコン（タグ・箱・チェック・上矢印）を撤去し、見出しと本文だけの罫線リストにした。
    「ブランドロゴ・型番シール・タグはアップで」は手順 04、「枚数は多いほどいい」は LIMITS と重複するため外した。 */
const POINTS: { h: string; p: string }[] = [
  { h: "付属品も一緒に撮る", p: "箱・リモコン・充電器・説明書など付属品があれば一緒に撮影。付属品の有無まで業者に伝わります。" },
  { h: "動作状態を伝える", p: "電源が入る家電は、電源を入れた状態の写真を。動作が確認できると、業者が状態を判断しやすくなります。" },
];

/** 品物の種類別チェックリスト（品目名＋確認項目のみ。サムネイルは置かない）
    ラウンド6 指摘（5）: 行頭の 72px サムネは 3D 静物の中身が判別できず、1px 枠のボックスに
    小さな画像が乗るだけの構成が安く見えていた（512px 素材を 72px＝7.1倍で敷く BRIEF §1.11 の
    2x 規約超過もここが唯一の残件だった）。3D 静物（cat-*）の参照を外し、箱組も畳んで
    ヘアラインの台帳（.point-list / /company の .co-vendor と同じ作法）にそろえる。
    Icons.tsx は core 所有・R4 で変更不可のため、6品目すべてに合う .ic が無い（家電・PC／ゲーム）。
    半端なアイコンを混ぜるより品目名のみで通す。
    ペルソナ第7周: 時計の専門語（ケースバック・竜頭・余りコマ）に短い言い換えを添えた。 */
/* ペルソナ第10周: 先頭に「家具・家電・食器」（家具・家電・PC・食器の3枚）を置き、ブランド品・時計・カメラ・ゲームは
   「そのほかの品目」（開閉）の中へ移した。食器を追加（セット数・箱・割れ欠けは撮り方の一般的な注意で、査定額の約束は書かない）。
   時計の専門語は短くした（「文字盤・裏ぶた・竜頭（巻くつまみ）」）。 */
const CATS_MAIN: { name: string; items: string[] }[] = [
  { name: "家具", items: ["正面・側面・背面・底面を撮影", "傷・へこみ・色あせはアップで", "サイズが分かる写真があると◎", "解体できる場合は伝える"] },
  { name: "家電・PC", items: ["型番・メーカーが見える写真", "電源を入れた状態の写真があると◎", "リモコン・充電器も一緒に", "製造年が分かれば伝える"] },
  { name: "食器", items: ["セットの数が分かるよう並べて撮影", "箱や付属品があれば一緒に", "割れ・欠け・ヒビはアップで", "底のメーカー名・刻印が見える写真"] },
];
const CATS_MORE: { name: string; items: string[] }[] = [
  { name: "ブランド品", items: ["ロゴ・刻印が見える写真", "バッグは内側・金具（留め具）も撮影", "付属品（保存袋・箱）も", "傷・汚れ・色あせは正直に"] },
  { name: "時計", items: ["文字盤・裏ぶた・竜頭（巻くつまみ）", "ブランドロゴが読めるアップ", "箱・保証書・余りコマ（外した調整用のコマ）も撮影", "傷・色あせの状態を正直に"] },
  { name: "カメラ", items: ["ボディ・レンズを別々に撮影", "センサーの状態（埃・カビ確認）", "付属レンズ・フラッシュも", "動作確認済みなら必ず伝える"] },
  { name: "ゲーム", items: ["本体・コントローラーを一緒に", "ソフトはタイトルが読める写真", "付属品・箱があれば一緒に", "動作確認済みは必ず伝える"] },
];

/** 通し番号。番号は手順（1〜3）だけに使う（ペルソナ第7周）。ペルソナ第11周: 「01」形式をやめ「1」形式にした */
const numOf = (i: number) => String(i + 1);

export default function PhotoGuidePage() {
  return (
    <main id="main">
      {/* ============ ヒーロー（左に見出し・リード、右に写真1枚） ============ */}
      <section className="kdz-lead pg-hero">
        <div className="container">
          {/* ペルソナ第10周: 目印の「撮影ガイド」は2列のグリッドの外（上）に出した。PC で右の写真の上端を
              h1 の上端にそろえるため（旧: 目印の高さぶん写真が h1 より上に出ていた） */}
          <span className="eyebrow pg-hero__eyebrow">撮影ガイド</span>
          <div className="pg-hero__grid">
          <div className="pg-hero__text">
            <h1>
              撮るほど、
              <br />
              伝わる。
            </h1>
            <p>
              {/* 「入札します」は折り返さない（PC で「入札し／ます」と1字落ちした） */}
              カタヅケでは、業者は写真と品目情報（品物の名前や種類）をもとに<span className="nw">入札します。</span>上手に撮ると、業者が品物を判断しやすくなります。
            </p>
          </div>

          {/* ============ まずはこの3つだけ（ペルソナ第7周）============
              節の番号・手順の番号とは別物なので数字は付けない。
              ペルソナ第9周: ヒーローのグリッドの中（左列・文の下）へ移した。スマホは文 → 3点 → 写真の順になり、
              1画面目で3点が読める（写真が1画面目の約6割を占めて3点が画面外だった）。 */}
          <section className="pg-three" aria-labelledby="pg-three-h">
            <h2 id="pg-three-h" className="pg-three__title">
              まずはこの3つだけ
            </h2>
            <ul className="pg-three__list">
              {THREE.map((t) => (
                <li key={t.h}>
                  <strong>{t.h}</strong>
                  <span>{t.p}</span>
                </li>
              ))}
            </ul>
          </section>

          {/* ペルソナ第8周: 撮り方のページなのに1画面目に写真が無かった。既存の写真 pg-tip-light.webp
              （窓の光と白いやかん・人物なし。第7周で「明るく撮る」の組を外して本ページでは未使用）をヒーロー右列に置く。
              新しい画像は作っていない。ペルソナ第9周: スマホでは「まずはこの3つだけ」の下に置く。
              注記は他の写真と同じ「（写真はイメージです）」。 */}
          <figure className="kdz-photo kdz-photo--43 pg-hero__photo">
            <img
              src="/img/v2/pg-tip-light.webp"
              width={800}
              height={800}
              alt="窓のカーテン越しの光が入る床に、白いやかんが1つ置かれている"
              decoding="async"
            />
            <figcaption>（写真はイメージです）</figcaption>
          </figure>
          </div>
        </div>
      </section>

      {/* ============ ヒーローの CTA（帯の外） ============
          R4 ブリーフ A.4「LINE CTA を写真帯／濃紺帯の上に置かない」に合わせ、CTA 行を帯の外へ出す。
          .hero-cta は Dock の IntersectionObserver の監視対象なのでクラスは残す（Dock 挙動は不変）。
          ペルソナ第7周: 白地（.pg-hero-actions の background:var(--white)）を外し、ヒーローと同じ生成り単色に。
          白地への切り替えがリード文の直下で面を割って見えた。 */}
      <div className="pg-hero-actions">
        <div className="container">
          <div className="hero-cta pg-hero-cta">
            {/* LINE CTA は 7 箇所共通の 2 トーン構造（主色ブルーの面＋左端に LINE 緑のタイル）。
                タイルは aria-hidden の純装飾で、アクセシブル名はラベル＋補足の文字が担う。 */}
            {/* 2026-09-15 ユーザー指示: LINEログイン着地先を/createから/mypageへ変更（他CTAと統一） */}
            <Link href="/login?callbackUrl=%2Fmypage" className="btn btn-line btn-lg">
              <span className="btn-line__tile" aria-hidden="true" />
              <span className="btn-line__body">
                <span className="btn-line__label">LINEではじめる（無料）</span>
                <span className="btn-line__sub">規約に同意のうえ登録・ログイン</span>
              </span>
              <Ic name="arrow" className="btn-line__arr" />
            </Link>
            <a href="#basics" className="btn btn-ghost btn-lg btn-swipe">
              読んでから決める ↓
            </a>
          </div>
        </div>
      </div>

      <div className="section">
        <div className="container">
          {/* ============ 良い例と避けたい例 ============
              ペルソナ第7周: 節の番号（黒タイル 1〜4）は手順 01〜06 と二重になるため廃止。節は見出し＋小見出しだけ。 */}
          <div className="guide-section" id="basics">
            <div className="guide-section-head">
              <RevealLines lines={["良い例と避けたい例"]} />
              <p>
                撮った写真はまとめて1つのアルバム（写真をひとまとめにしたもの）になり、業者はそれを見て、入札する買取総額を決めます。1枚に1つの品物だけを、全体が写るように収めましょう。
              </p>
            </div>

            <table className="compare-table">
              <caption className="pg-vh">撮り方の良い例と避けたい例の比べ方</caption>
              <thead>
                <tr>
                  <th scope="col" className="pg-vh">
                    見る点
                  </th>
                  <th scope="col" className="is-good">
                    <span aria-hidden="true">○</span>良い例
                  </th>
                  <th scope="col" className="is-bad">
                    <span aria-hidden="true">△</span>避けたい例
                  </th>
                </tr>
              </thead>
              <tbody>
                {COMPARE.map((r) => (
                  <tr key={r.k}>
                    <th scope="row">{r.k}</th>
                    <td data-label="良い例" className="is-good">
                      {r.good}
                    </td>
                    <td data-label="避けたい例" className="is-bad">
                      {r.bad}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="pg-note">
              避けたい撮り方だと、何が写っているか分かりにくく、業者が品物を判断しにくくなります。買取額は、訪問時に業者が現物を確認して決まります。
            </p>
          </div>

          {/* ============ 撮影の手順 ============ */}
          <div className="guide-section" id="steps">
            <div className="guide-section-head">
              <h2>撮影の手順</h2>
              <p>特別な機材や準備はいりません。スマートフォンで、上の3つに加えて次の3ステップを撮ると、業者が品物を把握しやすくなります。</p>
            </div>

            {/* 枠の札（.limit-chip）は押せるボタンに見えたため廃止し、本文の注記1行にした（ペルソナ第9周） */}
            <p className="pg-note pg-limit">写真は1点につき12枚まで、1回の出品につき150枚まで載せられます。</p>

            <ol className="shoot-steps">
              {STEPS.map((s, i) => (
                <Reveal as="li" className="shoot-step" stagger={i} key={s.h}>
                  <span className="shoot-step-num" aria-hidden="true">
                    {numOf(i)}
                  </span>
                  <div className="shoot-step-body">
                    <h3>{s.h}</h3>
                    <p>{s.p}</p>
                    <span className="tip">{s.tip}</span>
                    {s.photo ? (
                      <figure className="kdz-photo kdz-photo--43 shoot-step-photo">
                        <img src={`/img/v2/${s.photo.src}.webp`} width={800} height={800} alt={s.photo.alt} loading="lazy" decoding="async" />
                        <figcaption>（写真はイメージです）</figcaption>
                      </figure>
                    ) : null}
                  </div>
                </Reveal>
              ))}
            </ol>

            <p className="pg-note">
              写真に住所・氏名や他の人が写り込まないようご注意ください。書類や画面は伏せて撮ってください。
            </p>
            {/* ラウンド6 指摘（9）: 手順 06 の例示が他社の登録商標の実名で、記述的使用ではあっても
                自社の販促面に他社商標が並ぶため提携の誤認リスクが残る。「メーカー名＋型番」という
                書き方を示すには実名の例が最も伝わるので例示は残し、指摘が併記した代替のとおり
                商標の帰属と無関係であることを同一視野に1行で添える。 */}
            <p className="pg-note">
              ※ 記載の会社名・製品名は各社の商標または登録商標です。カタヅケと各社の提携関係を示すものではありません。
            </p>
          </div>

          {/* ============ 伝わりやすくなる撮影のポイント ============ */}
          <div className="guide-section" id="tips">
            <div className="guide-section-head">
              <h2>伝わりやすくなる撮影のポイント</h2>
              <p>少し意識するだけで、伝わり方が変わります。</p>
            </div>

            <div className="tip-splits">
              {TIP_SPLITS.map((t) => (
                <Reveal
                  as="div"
                  className="media-split tip-split"
                  key={t.h}
                >
                  <div className="tip-photo">
                    <div className="img-frame img-frame--1x1 sp-bleed">
                      <img
                        src={`/img/v2/${t.img}.webp`}
                        width={800}
                        height={800}
                        alt=""
                        loading="lazy"
                        decoding="async"
                      />
                    </div>
                    <p className="kdz-photo-note">（写真はイメージです）</p>
                  </div>
                  {/* ラウンド6 指摘（11）: この節の 01/02/03 は §2「撮影の手順」と同じ番号書式で、
                      どちらが手順でどちらが補足か読み分けられなかった。番号は手順章だけの記号として残し、
                      ポイント側は見出しのみにする。 */}
                  <div className="tip-copy">
                    <h3>{t.h}</h3>
                    <p>{t.p}</p>
                    <span className="tip">{t.tip}</span>
                  </div>
                </Reveal>
              ))}
            </div>

            <ul className="point-list">
              {POINTS.map((pt) => (
                <li className="point-item" key={pt.h}>
                  <div className="point-body">
                    <h3>{pt.h}</h3>
                    <p>{pt.p}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          {/* ============ 品物の種類別・撮影チェックリスト ============
              ペルソナ第7周: 見出しの「カテゴリ」を「品物の種類」に言い換えた。 */}
          <div className="guide-section" id="cats">
            <div className="guide-section-head">
              <h2>品物の種類別・撮影チェックリスト</h2>
              <p>品物の種類（家具・家電・食器など）によって、業者が見たいポイントが異なります。</p>
            </div>

            <div className="cat-guide-grid">
              {CATS_MAIN.map((c, i) => (
                <Reveal as="div" className="cat-guide-card" stagger={i} key={c.name}>
                  <h3 className="cat-name">{c.name}</h3>
                  <ul>
                    {c.items.map((li) => (
                      <li key={li}>{li}</li>
                    ))}
                  </ul>
                </Reveal>
              ))}
            </div>

            {/* ペルソナ第10周: ブランド品・時計・カメラ・ゲームは開閉の中へ（初期は閉じる）。summary は押せる行全体 */}
            <details className="cat-more">
              {/* ペルソナ第13周: 第12周に品目名ごとへ入れた nowrap の span が、summary（display:flex）の中で
                  別々の flex 項目になり、見出しが左右2列に割れた。span をやめ、1つの文の見出しにして自然に折り返す。
                  開閉の印は CSS（.cat-more > summary::after。company.css の .co-vendor-details と同じ山形）。 */}
              <summary>そのほかの品目を見る（ブランド品・時計・カメラ・ゲーム）</summary>
              <div className="cat-guide-grid">
                {CATS_MORE.map((c) => (
                  <div className="cat-guide-card" key={c.name}>
                    <h3 className="cat-name">{c.name}</h3>
                    <ul>
                      {c.items.map((li) => (
                        <li key={li}>{li}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </details>
          </div>
        </div>
      </div>

      {/* ============ 末尾 CTA（見出し・本文・ボタンを1ブロックに内包） ============
          ラウンド6 指摘（3 High / 6 High・同一箇所）: 濃紺帯が見出し＋本文2行で終わり、
          LINE と副 CTA の2本が帯の外の白地に落ちていたため、帯の下端に無駄な余白が残り
          「ボタンが帯からはみ出した崩れ」「章に属さず浮いたボタン」に見えていた。
          指摘3 の推奨案 A を採る: 面を --pale-2 に替え、CTA 行を同じ section の中に内包する。
          これで LINE CTA を --deep の上に置かない規約（BRIEF §1.3・R4 A.4）を保ったまま、
          見出し→本文→ボタンが1つのブロックとして読める（帯とボタンの間の白い谷が消える）。
          .deep-band は外す（面が濃紺でなくなるため）。READY ラベルは書式だけ
          .deep-band__label から借り、色を --primary に落とす（案 A の指定どおり）。 */}
      <section className="pg-cta-band">
        <div className="container">
          <span className="deep-band__label">出品へ</span>
          <RevealLines lines={["準備ができたら、さっそく出品しよう"]} />
          <p>
            撮って、まとめて出すだけ。1点ずつ売る手間も、しつこい営業電話もありません。
            <br />
            カタヅケの利用料はかかりません（出張・運搬・処分の費用の扱いは業者ごとに異なります）。
          </p>
          {/* ペルソナ第14周: 二つ目のボタンが「サービスの詳細を見る」で他ページの締めと形が違った（AD④）。
              トップ・モデルケース・運営者情報と同じ共通部品 ListingCta（LINE → 補足 → メールアドレスで登録する）にそろえた。
              着地先（/login?callbackUrl=/mypage・/signup）は部品側で共通。 */}
          <ListingCta className="pg-cta-btns" noteClassName="pg-cta-note" />
        </div>
      </section>
    </main>
  );
}

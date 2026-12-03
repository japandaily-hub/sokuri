"use client";

/** 利用イメージ（カードグリッド・金額/カテゴリ）。
 *  デザイン handoff: docs/design_handoff_katazuke/成約事例.html を移植。
 *  ヘッダー/フッターは共通 SiteChrome が付与するため、ここでは <main id="main"> の中身のみ描画する。
 *  カテゴリフィルターはクライアント側の状態で切り替える（元デザインの filterCases 相当）。
 *  ビジュアル再構築 v2（BRIEF §2.3）: 帯は置かず、6件の主役画像でリズムを作る。
 *  主役画像は人物の写らない品物・部屋の写真（model-cases.ts の lot・.img-frame--3x2）。
 *  3D アイコンの小2枚は廃止した。写真には「（写真はイメージです）」を添える。
 *  奇数番目=画像左／偶数番目=画像右（.media-split--rev）で交互に置く。
 *
 *  R4: 事例データ（CASES）は @/lib/model-cases の単一正本を読む。トップ（/）の「利用イメージ」
 *  節と同じ値を共有し、金額・入札数・日数がページ間で食い違わないようにする。ここに再定義しない。
 *
 *  仮名・人物アイコン（頭文字の円）・肖像は使わない（架空の体験談を実在の利用者に見せない）。
 *  カードはケースの説明（年代・地域）と「このケースのポイント」（三人称の地の文）だけで構成する。
 *  参照の再混入は src/lib/photo-guard.test.mts で固定している。
 *  /examples の v2 画像点数は 6（6件の主役画像）。
 *
 *  【景品表示法（優良誤認）対応】掲載する事例は handoff 由来の架空データであり、実際の
 *  取引実績ではない。よって本ページでは (1)「実際の」等の実在を示す表現を使わない
 *  (2) 架空である旨はページ冒頭の注意書き（3項目）で1回はっきり示し、各カードには小さな「作った例」の札を金額より手前に置く（ペルソナ第7周）
 *  (3) 計測実績風の統計値（平均入札件数等）は実データ集計が配線されるまで掲載しない。
 *  実データへの差し替え時にこの注記類を外すこと。 */

import { useMemo, useState } from "react";
import { ListingCta } from "@/components/kdz/ListingCta";
import { Reveal, RevealLines } from "@/components/kdz/interactions";
import { CASES, type CaseItem } from "@/lib/model-cases";
import "./examples.css";

/** フィルターチップ（label=表示, tag=照合する事例タグ。"all" は全件）。 */
const FILTERS: { label: string; tag: string }[] = [
  { label: "すべて", tag: "all" },
  { label: "引越し", tag: "引越し" },
  { label: "実家整理", tag: "実家整理" },
  { label: "断捨離", tag: "断捨離" },
  { label: "遺品整理", tag: "遺品整理" },
  { label: "模様替え", tag: "模様替え" },
];

/* ペルソナ第7周(12): 数値バー（STATS・.stats-bar）は削除した。¥0・連絡先・対応エリアはトップと業者向けページで
   同じ事実を出しており、このページでは繰り返さない（4項目が 3＋1 で折り返してもいた）。 */

/** 1件のケース。index が偶数=画像左／奇数=画像右（.media-split--rev）。 */
function CaseCard({ c, index }: { c: CaseItem; index: number }) {
  return (
    <Reveal
      as="article"
      className={`case-card media-split${index % 2 === 1 ? " media-split--rev" : ""}`}
      stagger={index}
    >
      <div className="case-media">
        {/* data-label: 画像が未着・失敗のとき枠中央に品目名を出す（共有 .img-frame[data-label]::before）。
            画像が届けば img が上に乗って隠れる */}
        <Reveal
          as="figure"
          variant="zoom"
          className="img-frame img-frame--3x2 kdz-toned"
          data-label={c.tag}
          stagger={index}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`/img/v2/${c.lot}.webp`}
            width={c.lotSize[0]}
            height={c.lotSize[1]}
            alt={c.lotAlt}
            loading="lazy"
            decoding="async"
          />
        </Reveal>
        <p className="kdz-photo-note">（写真はイメージです）</p>
      </div>

      <div className="case-body">
        {/* 打消し表示。DOM 順で必ず金額（.case-amount-box）より手前に置く（R4_BRIEF B.3）。
            クラスは共有の .model-chip（katazuke-pages.css）。ページ CSS で再定義しない。
            R4 ラウンド5 指摘（8）: チップとカテゴリタグを同じ行に並べると 2 行に折り返し、
            タグの塊に視線が取られて氏名・数値に入るのが遅れる。チップを単独行に分ける
            （.model-chip 自体は共有クラスなので上書きせず、行を分ける器を足すだけ）。 */}
        {/* ペルソナ第7周(11): 6枚すべての先頭に大きな札（.model-chip）が並び、最も目立っていた。
            架空であることは冒頭の注意書き（.cases-hero-note）で1回はっきり示し、カード側は小さな「想定」の注記にする。
            表示自体は消さない（金額より手前＝DOM 順は変えない） */}
        <div className="case-chip-row">
          <span className="case-assume">作った例（架空）</span>
        </div>
        <div className="case-cats">
          <span className="case-tag-chip">{c.tag}</span>
          {/* ペルソナ第8周(8): タグが3行に折れてノイズだった。主なカテゴリ2つまでを1行に出す。
              ペルソナ第9周(4)④: 枠・地色のある札は押せそうに見えたため、枠なしの小さな文字にした（CSS） */}
          {c.cats.slice(0, 2).map((cat) => (
            <span className="case-cat" key={cat}>
              {cat}
            </span>
          ))}
        </div>

        {/* 仮名・人物の丸アイコンは使わない（架空の体験談を実在の利用者に見せない）。ケースの説明だけを出す */}
        <div className="case-persona">
          <div className="case-persona-info">
            {/* ペルソナ第9周(4)③: 見出しの都道府県を外す（「60代・東京都のケース」→「60代のケース」）。実在の利用者に読ませない */}
            <div className="attr">{c.persona.replace(/・[^・]*?[都道府県]/, "")}</div>
          </div>
        </div>

        <div className="case-amount-box">
          {/* R4_BRIEF E.1／p4（田中さん）: 架空の金額より「流れ」を先に・大きく読ませる。
              出品→入札→成約の時系列で並べ、数字（22px）は金額（.case-amount 18px）より大きい字で出す */}
          {/* ペルソナ第9周(4)②: 「◯社が入札／◯日で成約」は、掲載業者0社の現状では誤認を招くため削り、品物数だけ残す */}
          <p className="case-count"><b>{c.count}点</b>をまとめて出品</p>
          {/* ラウンド6 指摘（7/13/18）: 1カードに ※ が3本（金額注記・セリフ注記・ページ冒頭の
              注記）あり、6件で計19本の小活字が本文より面積を占めていた。カード内の打消しは
              「チップ1つ＋金額の1行」に統合し、現物査定と引用の断り書きはカード群の手前の
              .cases-hero-note に一度だけ集約する。
              指摘 18（先頭カードが最高額 ¥148,000 で、上から読む人が最初に触れる金額が最大値に
              なる）に合わせ、この1行は金額の「手前」に置く（打消し表示を強調表示より先に読ませる。
              R4_BRIEF B.3 の「金額より手前」を .model-chip に続いて二重に満たす）。 */}
          {/* ペルソナ第13周(1)②: 各カードで繰り返していた「※ 買取額は…」は、ページ上部の箱（.cases-hero-note）に1回だけにし、カードでは消した（カード内は金額が先）。 */}
          {/* ラウンド6 指摘（3/8＝2視点・High）: 「¥148,000円」と通貨記号「¥」と単位「円」が
              二重だった（6件すべて）。ページ内で最も大きい数字の誤植なので単位は1つに統一する。
              「円」側を残す: /business の vc-facts（業者側モデルケースの買取総額）が「円」のみで、
              2ページで表記が揃う。数字は <b> で括って tabular-nums を当て桁を揃える
              （<b> の既定 700 は使わず CSS で明朝 400 に戻す。正典「明朝のウェイトは 400/600 のみ」）。 */}
          {/* ペルソナ第12周(4)②: 「作った例：」「（想定）」は外した（「架空」の表示が増えすぎたため。カード内は「想定のケース（架空）」だけ残す）。
          ペルソナ第11周(3)④: 金額が太字で大きく目立っていた。本文に近い大きさ・太さにし、前に「作った例：」を付ける（旧ラベル「買取額の例」はこの前置きに統合） */}
          <div className="case-amount">
            <span className="case-amount__pre">作った例の買取額 </span>
            <b>{c.amount.toLocaleString()}</b>
            <span>円</span>
          </div>
        </div>

        <div className="case-quote">
          <h3 className="case-point-label">このケースのポイント</h3>
          <p>{c.point}</p>
        </div>
      </div>
    </Reveal>
  );
}

export default function ExamplesPage() {
  const [activeFilter, setActiveFilter] = useState("all");

  const filtered = useMemo(
    () => (activeFilter === "all" ? CASES : CASES.filter((c) => c.tag === activeFilter)),
    [activeFilter]
  );

  return (
    <main id="main">
      {/* ============ ヒーロー ============ */}
      {/* R4 ラウンド5 指摘（11）: eyebrow が「成約事例」だと、直下の h1 という打消し表示の
          直前に、実在の成約実績を示唆する語を置くことになる。トップの .model-cases 節
          （eyebrow「利用イメージ」）と語彙を揃える。
          ラウンド6 指摘（1/15/19＝3視点が一致）: h1 も「成約イメージ」のままで eyebrow と
          食い違っていた。「成約」は実取引の成立を示唆する語で、稼働直前の現状では最も避けたい。
          h1 と layout.tsx の metadata.title を「利用イメージ（モデルケース）」に統一する
          （ヘッダーナビ・フッターのラベルは core 所有のため差し戻し）。 */}
      <section className="cases-hero">
        <div className="container">
          <span className="eyebrow">利用イメージ</span>
          {/* ペルソナ第10周(3): 「モデルケース」は硬いので、見出しは平易に。ページの title・metadata・URL（layout.tsx）は変えない */}
          <h1>こんなふうに進みます<span className="nw">（作った例）</span></h1>
          <p>
            利用の流れを紹介します。
          </p>
          {/* ペルソナ第8周(7): 1画面目が注意書きの箱で埋まっていた。箱は見出し1行＋本文2行に短縮し、字下げもやめた。
              残りの詳細（写真・ケースのポイント・成果の保証）はカード一覧の直前の小さな注記（.cases-pre-note）に移した。
              カード内の「架空」表示は 1 カード 1 回（想定のケース（架空））にそろえた。
              DOM 順は「この箱 → カード（想定の注記）→ 金額」で、金額より手前（R4_BRIEF B.3）を維持する。 */}
          {/* ペルソナ第9周(4)①: 「架空」の注記が3か所（この箱・絞り込み行の右端・一覧直前の段落）に出ていた。
              ここ1つに集約し、絞り込み行の「すべて架空のモデルケース」・一覧直前の段落・一覧末尾の段落は削除した。
              旧・段落の中身（写真・ケースのポイント・成果の保証）はこの箱の本文に収めた。 */}
          <div className="cases-hero-note" role="note">
            <p className="cases-hero-note__ttl">このページの例は、すべて架空の作った例です</p>
            {/* ペルソナ第11周(3)②: 箱を本文2行程度に縮めた。「ケースのポイント」が体験談でない旨は各カードの見出し（想定）で示す */}
            {/* ペルソナ第13周(1)①: 「架空」の言い方を「作った例」に統一（札・箱の見出し・h1）。②: カードの「※ 買取額は…」をここへ集約 */}
            <p>実際の取引の記録でも、成果の保証でもありません。買取額は、業者が現物を見て決まります。</p>
          </div>
        </div>
      </section>

      <div className="section">
        <div className="container">
          {/* ============ フィルター ============ */}
          <div className="filter-bar">
            <div className="filter-inner">
              {FILTERS.map((f) => (
                <button
                  key={f.tag}
                  type="button"
                  className={`filter-chip${activeFilter === f.tag ? " active" : ""}`}
                  onClick={() => setActiveFilter(f.tag)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            {/* ペルソナ第13周(1)③: 「6件」が札の行の右端で孤立していた。札の下に「6件の作った例」と1行で出す */}
            <span className="filter-count">{filtered.length}件の作った例</span>
          </div>

          {/* ============ 事例グリッド ============ */}
          <div className="cases-grid">
            {filtered.length === 0 ? (
              <div className="cases-empty">該当する事例が見つかりませんでした。「すべて」から他のケースをご覧ください。</div>
            ) : (
              filtered.map((c, i) => <CaseCard key={c.id} c={c} index={i} />)
            )}
          </div>

          {/* ============ CTA ============ */}
          <Reveal className="cases-cta">
            <div className="cases-cta-inner">
              <RevealLines lines={["あなたの家の不用品、いくらになる？"]} />
              <p>
                {/* ペルソナ第7周(5): <br> をやめ、文節で折る */}
                <span className="nw">1点ずつ撮って、</span>
                <span className="nw">業者に競ってもらうだけ。</span>
                <span className="nw">カタヅケの利用料はかかりません</span>
                <span className="nw">（出張・運搬・処分の費用の扱いは</span>
                <span className="nw">業者ごとに異なります）。</span>
              </p>
              {/* ペルソナ第9周(4)⑤: 箱の上に浮いていた中央揃えの1行（.cases-assure）を、箱の中の左揃えへ移した。
                  押す直前の安心1行（/signup の既存文言の再掲。新しい約束は足さない） */}
              {/* ペルソナ第10周(3): 利用料の説明が上の説明文（かかりません）と「無料」で2回あったため、この1行は連絡の件だけにした */}
              <p className="cases-assure">連絡が来るのは、選んだ1社だけです</p>
              {/* 締めのボタンはトップと同じ組（components/kdz/ListingCta）。 */}
              <ListingCta className="cases-cta-actions hero-cta" noteClassName="cases-cta-line-note" />
            </div>
          </Reveal>
        </div>
      </div>
    </main>
  );
}

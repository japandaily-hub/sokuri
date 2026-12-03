/* eslint-disable @next/next/no-img-element */
import type { Metadata } from "next";
import Link from "next/link";
import { ListingCta } from "@/components/kdz/ListingCta";
import "./top.css";

/** 2026-09-18 本採用のトップ。title・description・canonical は検索結果に出ているため変えない。 */
export const metadata: Metadata = {
  title: "カタヅケ｜家まるごと、まとめて片付け買取",
  description:
    "家じゅうの不用品を、1点ずつ撮って、あとは待つだけ。登録業者が買取総額で入札し、連絡が来るのはあなたが選んだ1社だけ。営業電話に追われない、家まるごとの片付け買取マッチング。",
  alternates: { canonical: "/" },
};

/**
 * 2026-11-19 見本 v12 へ作り直し（計画 C4）。
 * - 構成: ヒーロー → 営業電話が来ない理由（#trust）→ 使い方（#daily）→ 料金（#fee）→ 運営者（#founder）。
 * - ヘッダー・フッター・Dock は SiteChrome が描く。ここは <main> だけ。
 * - 業者向け区画・モデルケース区画は置かない（フッターの /examples・/business と、使い方の本文内リンクで足りる）。
 * - 運営者の値は company/page.tsx の COMPANY_ROWS と一致させる（変えるときは両方）。
 */

/**
 * CTA 一式（LINE → 補足1行 → メール登録）。ヒーローと料金の2か所で同じものを出す。
 * 中身は components/kdz/ListingCta（モデルケース・会社概要・業者一覧と共通）。
 * .hero-cta は Dock の監視対象（画面内にある間は下の追従 CTA を隠す）。外さない。
 */
function CtaBlock() {
  return <ListingCta className="tp-sub hero-cta" noteClassName="tp-line-note" />;
}

/** ヒーロー下の3つの事実。 */
const FACTS: { dt: string; dd: React.ReactNode }[] = [
  /* ペルソナ第7周: <br> の強制改行をやめ、文節を .nw で守る（「ま／せん」のように語の途中で落とさない） */
  {
    dt: "業者からの営業電話",
    dd: (
      <>
        <span className="nw">選ぶまで、</span>
        <span className="nw">来ません</span>
      </>
    ),
  },
  {
    dt: "業者に伝わる連絡先",
    dd: (
      <>
        <span className="nw">住所とメールだけ。</span>
        <span className="nw">選んだ1社にのみ</span>
      </>
    ),
  },
  { dt: "対応エリア", dd: "東京・千葉・埼玉・神奈川" },
];

/**
 * 業者に見えるもの（入札中／選んだあと）。事実の出典は privacy 第4条と backend の build_case_masked_out。
 * ペルソナ第7周: 「地域（市区町村ま／で）」のように1列目が語の途中で折れていた。
 * ラベルを文節の配列にして、各文節を .nw で包む（折れるのは文節の切れ目だけ）。
 */
const WHO_SEES: { what: string[]; during: { text: string; seen: boolean }; after: { text: string; seen: boolean } }[] = [
  { what: ["品物の写真・", "品目"], during: { text: "見えます", seen: true }, after: { text: "見えます", seen: true } },
  { what: ["地域は", "市区町村まで"], during: { text: "見えます", seen: true }, after: { text: "見えます", seen: true } },
  {
    what: ["住まいの情報", "（間取り・", "階数など）"],
    during: { text: "見えます", seen: true },
    after: { text: "見えます", seen: true },
  },
  {
    what: ["番地までの", "住所・メール"],
    during: { text: "見えません", seen: false },
    after: { text: "選んだ1社だけ", seen: true },
  },
  { what: ["お名前・", "電話番号"], during: { text: "見えません", seen: false }, after: { text: "見えません", seen: false } },
];

/** 料金の行。0円なのはカタヅケの利用料に限る（出張・運搬・処分は下の注記）。 */
const FEE_ROWS = ["出品する", "入札を受け取る", "お断りする", "業者を決める"] as const;

export default function HomePage() {
  return (
    <main id="main" className="tp-main">
      {/* ============ ヒーロー ============ */}
      <section className="tp-hero">
        <div className="tp-wrap">
          <div className="tp-hero-grid">
            <div>
              <p className="label">家まるごと、まとめて買取</p>
              {/* ペルソナ第7周(5): <br> をやめ、文節を .nw で守って text-wrap:balance に任せる */}
              <h1>
                <span className="nw">家じゅうの不用品を、</span>
                <span className="nw">写真でまとめて出品。</span>
                <span className="nw">買い取る業者は、</span>
                <span className="nw">金額を見て選べます。</span>
              </h1>
              {/* ペルソナ第10周(1): 第9周でカード直下へ移した「業者を募集している段階」の1文が1画面目から消え、後退と指摘された。
                  リードを短くして（6行→3行前後）、募集中の1文をリード直後（CTA の上）へ戻した。
                  「買取総額」の言い換えはここから外し、初出の下の節（手順2）で行う。入札だけ、ここで言い換える */}
              {/* ペルソナ第12周(1): 行末が詩のようにばらつく原因だった .nw の細切れを、意味の塊として必要な1か所（括弧つきの言い換え）だけに減らした。
                  折り返しは text-wrap:pretty と文節単位（auto-phrase）に任せる */}
              <p className="tp-lead">
                品物を撮って登録すると、審査を通った業者が<span className="nw">入札（値段をつけること）</span>します。選ぶまで、業者から連絡は来ません。
              </p>
              <p className="tp-vendor-status">
                いまは参加する業者を募集している段階で、入札が届かないこともあります。
                <Link href="/vendors" className="link tp-vendor-status__link">
                  参加している業者を見る
                </Link>
              </p>
              <CtaBlock />
            </div>
            <div>
              <div className="tp-visual">
                <figure className="tp-photo">
                  {/* LCP 画像。lazy にせず優先度を上げる。スマホ（900px 以下）は別の写真 */}
                  <picture>
                    <source media="(max-width:900px)" srcSet="/img/v2/top-scene-danshari.webp" />
                    <img
                      src="/img/lp/register-listing.webp"
                      alt="片付けを進める部屋と、畳に並べた品物のイメージ"
                      width={1024}
                      height={1024}
                      fetchPriority="high"
                      decoding="async"
                    />
                  </picture>
                </figure>
                <div className="tp-device" role="img" aria-label="入札が届いたときの画面の見本">
                  {/* ペルソナ第13周(3)②: 札（タブ風）が「カタヅケ」「マイページ」と並んで画面の一部に見えたため、
                      カードの外側の上に、タブ風でない小さなラベルとして置く（第7〜12周の「例」「見本」の札の経緯: 実在の店・実画面に見せない） */}
                  <p className="tp-ex">見本（実際の画面ではありません）</p>
                  <div className="tp-screen">
                    <div className="tp-bar">
                      <b>カタヅケ</b>
                      <span>マイページ</span>
                    </div>
                    <div className="tp-ttl">
                      <p>リビングと和室の片付け</p>
                      <h3>
                        届いた入札　<span className="tp-num">3</span>件
                      </h3>
                    </div>
                    <ol className="tp-bids">
                      <li className="tp-top">
                        {/* ペルソナ第15周(1): 42,000円だけ赤い太字だと実画面の強調に見えた。金額の色は B社・C社と同じ墨色にそろえ、最高額は A社の下の小さな札で示す */}
                        <span>
                          A社
                          <em className="tp-best">いちばん高い入札</em>
                        </span>
                        <b>
                          42,000<small>円</small>
                        </b>
                      </li>
                      <li>
                        <span>B社</span>
                        <b>
                          38,500<small>円</small>
                        </b>
                      </li>
                      <li>
                        <span>C社</span>
                        <b>
                          31,000<small>円</small>
                        </b>
                      </li>
                    </ol>
                    {/* ペルソナ第8周(4): 押せそうなボタンに見えたため、枠・塗りをやめて「見本」と読める灰色の文字にする */}
                    <div className="tp-act">
                      <div>見本：ここで「この業者に決める」を選びます</div>
                    </div>
                  </div>
                </div>
              </div>
              <p className="tp-cap">
                <span className="nw">入札が届くと、</span>
                <span className="nw">こう並びます。</span>
                <span className="nw">（写真はイメージ、</span>
                <span className="nw">業者名・金額は説明用の例です）</span>
              </p>
            </div>
          </div>
          <dl className="tp-facts">
            {FACTS.map((f) => (
              <div key={f.dt}>
                <dt>{f.dt}</dt>
                <dd>{f.dd}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* ============ 営業電話が来ない理由 ============ */}
      <section id="trust" className="tp-sec tp-promise-sec">
        <div className="tp-wrap">
          <div className="sec-head">
            <div>
              <p className="label">営業電話が来ない理由</p>
              <h2>
                <span className="nw">選ぶまで、</span>
                <span className="nw">業者は</span>
                <span className="nw">あなたの連絡先を</span>
                <span className="nw">知りません。</span>
              </h2>
            </div>
            <div className="tp-trust-side">
              <p>
                一括見積もりに申し込んだら電話が鳴りやまなかった、という話をよく聞きます。<span className="nw">カタヅケ</span>で業者が入札のときに見られるのは、品物の写真と、市区町村までの地域などの情報だけです。だから、電話のかけようがありません。
              </p>
              <figure className="kdz-photo kdz-photo--43 tp-trust-photo">
                <img
                  src="/img/v2/top-worry-phone.webp"
                  alt="机の上に受話器を外して置いた電話機とメモ帳"
                  width={800}
                  height={800}
                  loading="lazy"
                  decoding="async"
                />
                <figcaption>（写真はイメージです）</figcaption>
              </figure>
            </div>
          </div>
          <ol className="tp-promise">
            <li>
              <h3>連絡先は、選んだ1社にだけ</h3>
              {/* ペルソナ第12周(1): 文節の .nw 細切れ（行末がばらつく）をやめ、text-wrap:pretty に任せる。
                  「お名前と電話番号は…」は独立した1文（段落）に、「訪問時には…」は次の段落へ分けた。
                  「業者が法令に基づき本人確認をする場合があります」は public-copy-guard.test.mts（H-4）が一続きの文字列で検査するため、分割しない */}
              <p>
                あなたが1社を選び、話がまとまったとき、はじめて住所とご登録のメールアドレスがその1社に伝わります。LINEだけで登録した方は、メールが渡らず、LINEでの連絡のご案内になります。
              </p>
              <p>お名前と電話番号は、<span className="nw">どの業者にも渡りません。</span></p>
              <p>訪問時には、業者が法令に基づき本人確認をする場合があります。</p>
            </li>
            <li>
              <h3>お断りは、<span className="nw">カタヅケ</span>から</h3>
              <p>選ばなかった業者には、<span className="nw">カタヅケ</span>から自動でお断りを入れます。あなたが1社ずつ断りの連絡をする必要はありません。</p>
            </li>
            <li>
              <h3>入札できるのは、審査を通った業者だけ</h3>
              <p>登録の審査で、古物商許可番号（中古品の買取に必要な許可の番号）と許可証の画像を確認しています。確認が取れない業者は入札できません。</p>
            </li>
          </ol>
          <div className="tp-who">
            <table>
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
                  <tr key={row.what.join("")}>
                    <th scope="row">
                      {row.what.map((w) => (
                        <span key={w} className="nw">
                          {w}
                        </span>
                      ))}
                    </th>
                    <td className={row.during.seen ? "tp-yes" : "tp-no"}>{row.during.text}</td>
                    <td className={row.after.seen ? "tp-yes" : "tp-no"}>{row.after.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="tp-who__note">チャットに書いた内容は、選んだ業者に届きます。</p>
          </div>
        </div>
      </section>

      {/* ============ 使い方 ============ */}
      <section id="daily" className="tp-sec tp-flow">
        <div className="tp-wrap">
          <div className="sec-head">
            <div>
              <p className="label">使い方</p>
              <h2>出品から引き取りまで</h2>
            </div>
            <p>
              ジャンルが混ざっていても大丈夫です。大型の家具や、量の多い品物も、まとめてご相談いただけます。どんな使い方になるかは、
              <Link href="/examples" className="link">
                利用イメージ
              </Link>
              でも紹介しています。
            </p>
          </div>
          <ol className="tp-steps">
            <li>
              <div className="tp-step-t">
                <span className="tp-step-n tp-num">1</span>
                <h3>品物を撮って、まとめて出品</h3>
              </div>
              {/* ペルソナ第14周(4): DOM 順を「写真 → 本文」にして、スマホでも写真が見出しの直後（本文の前）に来る。PC は top.css の grid 指定で、写真は左列の見出しの下・本文は右列のまま */}
              <div className="tp-step-body">
                {/* ペルソナ第9周(3)⑥: 写真は対応する手順の直下へ戻した（第8周の「節の冒頭にまとめる」は、写真と手順の対応が離れた） */}
                <figure className="tp-step-photo tp-step-photo--1">
                  <img
                    src="/img/v2/top-hero.webp"
                    alt="床に一列に並べた花瓶・毛布・やかん・バッグ・靴などの品物"
                    width={900}
                    height={1350}
                    loading="lazy"
                    decoding="async"
                  />
                  <figcaption>
                    床に並べて、1点ずつ撮るだけ。
                    <span>（写真はイメージです）</span>
                  </figcaption>
                </figure>
                <p>
                  家じゅうの品物を1点ずつ撮影して、品目を選んで登録します。思いついた物から撮っていけば大丈夫です。
                  <small>スマートフォンのカメラだけでできます。</small>
                </p>
              </div>
            </li>
            <li>
              <div className="tp-step-t">
                <span className="tp-step-n tp-num">2</span>
                <h3>入札が届くのを待つ</h3>
              </div>
              <p>業者が写真を見て、品物すべての買取総額（品物ぜんぶの買取金額）で入札します。入札が届くと、LINEかメールでお知らせします。</p>
            </li>
            <li>
              <div className="tp-step-t">
                <span className="tp-step-n tp-num">3</span>
                <h3>金額を見比べて、1社を選ぶ</h3>
              </div>
              {/* ペルソナ第8周(2): 業者の口コミ機能は現状ないため「口コミ」と書かない（事実に合わせる） */}
              <p>
                届いた入札は高い順に並びます。入札額と業者の情報を見ながら、<span className="nw">納得できる1社を選んでください。</span>
                <small>選ばなかった業者には、自動でお断りが入ります。</small>
              </p>
            </li>
            <li>
              <div className="tp-step-t">
                <span className="tp-step-n tp-num">4</span>
                <h3>都合のいい日に引き取り</h3>
              </div>
              {/* ペルソナ第14周(4): スマホでも写真を見出しの直後（本文の前）に置き、PC と読み順をそろえた（PC の位置は CSS の grid 指定で変わらない） */}
              <div className="tp-step-body">
                <figure className="tp-step-photo">
                  <img
                    src="/img/lp/message-hands.webp"
                    alt="引き取りに出す毛布を段ボールにまとめている手元"
                    width={1024}
                    height={1024}
                    loading="lazy"
                    decoding="async"
                  />
                  <figcaption>
                    引き取りの日までに、出す物をひとまとめにしておくだけ。当日は業者が品物を確認して引き取ります。
                    <span>（写真はイメージです）</span>
                  </figcaption>
                </figure>
                <p>
                  業者が出した訪問日時の候補から、ボタンで選びます。当日、業者が現物を確認して、買取額が決まります。
                  <small>当日の現物確認で状態が違えば、<span className="nw">金額のご相談が届くことがあります。</span>納得できなければお断りできます。</small>
                </p>
              </div>
            </li>
          </ol>
        </div>
      </section>

      {/* ============ 料金 ============ */}
      <section id="fee" className="tp-sec tp-fee-sec">
        <div className="tp-wrap tp-fee">
          <div>
            <p className="label">カタヅケの利用料</p>
            <p className="tp-fee-big tp-num">
              0<small>円</small>
            </p>
            <h2>
              {/* ペルソナ第7周(5): <br> をやめ、文節の .tp-nb（折れない塊）と text-wrap:balance に任せる */}
              <span className="tp-nb">出品から話がまとまるまで、</span>
              <span className="tp-nb">カタヅケの利用料は</span>
              <span className="tp-nb">かかりません。</span>
            </h2>
            {/* ペルソナ第8周(3): 0円の打消しは 0円 と同じ視野・本文サイズ・太字で、見出し直下に置く（景表法）。
                右列の小さな注記と重複していたので、右列側の同趣旨の1文は統合して削除した */}
            <p className="tp-fee-caveat">
              <span className="nw">ただし、出張・運搬・処分の費用の扱いは</span>
              <span className="nw">業者ごとに異なります。</span>
              <span className="nw">入札額と条件を見て選べます。</span>
            </p>
          </div>
          <div>
            <ul className="tp-fee-list">
              {FEE_ROWS.map((label) => (
                <li key={label}>
                  <span>{label}</span>
                  <span>0円</span>
                </li>
              ))}
            </ul>
            <CtaBlock />
            {/* N-1: 無料なのはカタヅケの利用料に限る。業者との取引の費用は 0円 と同じ視野・同じ大きさで断る */}
            <p className="tp-fee-note">最終的な買取額は、業者が現物を見て決めます。費用の扱いは、話がまとまる前にお確かめください。</p>
          </div>
        </div>
      </section>

      {/* ============ 運営者 ============ */}
      <section id="founder" className="tp-sec tp-operator">
        <div className="tp-wrap">
          <p className="label">運営者</p>
          <dl>
            <div>
              <dt>運営</dt>
              <dd>
                <span className="nw">カタヅケ</span>運営事務局
                <small>個人事業（法人ではありません）</small>
              </dd>
            </div>
            <div>
              <dt>所在地</dt>
              <dd>神奈川県横浜市</dd>
            </div>
            <div>
              <dt>お問い合わせ</dt>
              <dd>
                <Link href="/contact" className="link">
                  お問い合わせフォーム
                </Link>
                <small>
                  <span className="nw">メールで、</span>
                  <span className="nw">通常3営業日以内に</span>
                  <span className="nw">ご返信します</span>
                </small>
                {/* ペルソナ第12周(5)③: company/page.tsx と同じ「営業のご連絡はお断りしています」を窓口の行に足す */}
                <small>営業のご連絡はお断りしています。</small>
              </dd>
            </div>
            <div>
              <dt>関連ページ</dt>
              <dd>
                <Link href="/company" className="link">
                  運営者情報
                </Link>
                <br />
                <Link href="/legal" className="link">
                  特定商取引法に基づく表記
                </Link>
                <br />
                <Link href="/privacy" className="link">
                  個人情報の取り扱い
                </Link>
              </dd>
            </div>
          </dl>
          <p className="tp-operator-note">
            個人で運営しているため、代表者名・詳細住所（番地等）・電話番号は常時掲載していません。請求があれば遅滞なく開示します。
          </p>
        </div>
      </section>
    </main>
  );
}

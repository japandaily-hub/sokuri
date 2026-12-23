import type { Metadata } from "next";
import Link from "next/link";
import { RevealLines } from "@/components/kdz/interactions";
import { publicPageMetadata } from "@/lib/seo";
import "./privacy.css";

export const metadata: Metadata = publicPageMetadata({
  path: "/privacy",
  title: "プライバシーポリシー",
  description:
    "カタヅケ運営事務局が、ユーザーおよび登録業者の個人情報をどのように収集・利用・保護するかを定めたプライバシーポリシーです。",
});

/** 第2条「収集する情報」の表データ。バックエンドの実収集項目
 *  （UserSignupRequest / UserProfileUpdateRequest / CaseCreateRequest /
 *  OperatorSignupRequest / OperatorApplication）と整合させて記載すること。
 *
 *  ラウンド5 指摘（16・モバイル）: 9 行が同じ箱の連続で、口座情報の箱が
 *  先に目に入るため「これも出さないと使えないのか」と読めていた。行の性質（必須／任意／
 *  自動）を tag として持たせ、カード見出しの右に出す（文言は「収集方法」列と矛盾させない）。
 *  req: 必須（その操作をするなら避けられない）／false: 任意・自動記録。
 *  ペルソナ第10周: ラベル（tag）は「必須」「任意」の2種類だけにした（旧「業者登録時に一部必須」「取引の記録」「自動取得」は第1列で隣の列に重なり文字を隠した）。
 *  取得方法（取引の過程で記録／自動取得）は第2列（how）の文へ移し、入力の無い行は tag なし（null）。 */
const COLLECTED: { type: string; how: string; detail: string; tag: "必須" | "任意" | null; req: boolean }[] = [
  { type: "アカウント情報", how: "会員登録時", detail: "メールアドレス、パスワード、氏名（任意）、LINE連携時はLINEユーザーID", tag: "必須", req: true },
  // H-7 / L-4: マイページのプロフィール画面（mypage/profile）の必須・任意の表示と一致させる。
  // 必須は姓・名だけ。住所欄は「住所を登録するときは入力」（UserProfileUpdateRequest と住所更新は別）。
  // お住まいのエリア（residence_area）は任意で、住所を保存すると都道府県から自動で決まる。
  { type: "プロフィール情報", how: "マイページでの入力（保存する場合は氏名が必須）", detail: "必須：氏名（姓・名）／住所を登録する場合：郵便番号・都道府県・市区町村・番地（建物名・部屋番号は任意）／任意：フリガナ、電話番号、生年月日、職業、お住まいのエリア（住所を保存すると都道府県から自動で設定されます）", tag: "任意", req: false },
  // M-6: 依頼者の口座を業者・運営の画面へ返す API は無い（backend users.py の本人用エンドポイントだけ）。
  { type: "振込口座情報（ユーザー）", how: "マイページでの任意入力", detail: "銀行名・支店名・預金種別・口座番号・口座名義（暗号化して保存し、ご本人のみが内容を確認できます）。口座は、ご本人が業者へお伝えすると決めた場合に限り、ご本人からその相手の業者へお伝えいただくものです。運営が自動で業者へ開示することはありません", tag: "任意", req: false },
  { type: "出品情報", how: "出品登録時", detail: "品物の写真（名前の無い品物は、AIが写真から名前を付けます。第5条）、品物の名前（ご自身で入れたもの、またはAIが付けたもの）、品物の状態・説明（ご自身で書いた内容）、品物を撮った部屋（リビング・台所などの選択肢）、利用目的、住所（都道府県・市区町村・番地等）、住居情報（住居種別・間取り・階数・エレベーターの有無）", tag: "必須", req: true },
  // H-7 / L-4: 業者申込フォーム（/business・OperatorApplicationCreateRequest）の必須・任意の表示に合わせる。
  // 口座の用途は実装上「申込内容の確認」だけ（精算・返金の処理は実装に無い）ため、第3条にも精算とは書かない。
  { type: "業者申込情報", how: "業者登録のお申し込み時（項目により必須／任意）", detail: "必須：会社名・屋号、代表者名、所在地（法人は本店、個人事業主は事業所）、担当者名、メールアドレス、電話番号、事業形態、主な対応エリア、古物商許可番号、振込先口座（暗号化して保存）／任意：取扱カテゴリ、インボイス制度登録番号、ご質問・備考", tag: "必須", req: true },
  // 業者アカウント（OperatorSignupRequest）・許可証画像（backend operator_license.py）・
  // 業者プロフィール（OperatorProfile。退会時に operator_pii_erasure.py が消す項目と同じ）。
  { type: "業者アカウント情報", how: "業者アカウントの作成・審査・プロフィールの入力時（項目により必須／任意）", detail: "必須：会社名・屋号、メールアドレス、パスワード、古物商許可番号、古物商許可証の画像（審査のため）／任意：招待コード、業者プロフィール（対応エリア・取扱カテゴリ・得意カテゴリ・スタッフ数・営業時間・紹介文）、LINE連携時はLINEユーザーID", tag: "必須", req: true },
  { type: "取引情報", how: "取引の過程で記録", detail: "入札額・入札メッセージ、成約額、訪問日時、チャットの内容、評価・レビュー", tag: null, req: false },
  { type: "お問い合わせ情報", how: "お問い合わせフォーム送信時", detail: "お名前、メールアドレス、お問い合わせ種別、お問い合わせ内容（回答のためにのみ利用します）", tag: "必須", req: true },
  { type: "アクセス情報", how: "自動取得（入力は不要）", detail: "IPアドレス、ブラウザ情報、Cookie、閲覧ページ・時間", tag: null, req: false },
];

/** 本文の目次（ラウンド5 指摘 12）。h2 の id（page.tsx の `pp-N`）と 1:1 で対応させる。 */
/* ペルソナ第15周（田中⑤）: 目次の2列で「外部サービスの利用と外国に／ある事業者」と語の途中で折れたため、
   phrases に文節の切れ目を持たせ、各文節を折り返し禁止（.nw）にして、折れるなら文節の間だけにする。見出し（h2）の文言は変えない。 */
const TOC: { id: string; label: string; phrases?: string[] }[] = [
  { id: "pp-1", label: "第1条　基本方針" },
  { id: "pp-2", label: "第2条　収集する情報" },
  { id: "pp-3", label: "第3条　利用目的" },
  { id: "pp-4", label: "第4条　第三者への提供" },
  { id: "pp-5", label: "第5条　外部サービスの利用と外国にある事業者", phrases: ["第5条　", "外部サービスの利用と", "外国にある事業者"] },
  { id: "pp-6", label: "第6条　安全管理措置" },
  { id: "pp-7", label: "第7条　Cookieの利用" },
  { id: "pp-8", label: "第8条　個人情報の開示・訂正・削除" },
  { id: "pp-9", label: "第9条　プライバシーポリシーの変更" },
  { id: "pp-10", label: "第10条　お問い合わせ" },
];

/**
 * 第5条「外部サービスの利用」の表データ（C-3）。
 * ペルソナ第11周: Render の所在国表記を「米国。サーバーも米国」に直した（表示は「事業者名（所在国）」なので、国の欄に括弧を入れると二重括弧になる。事実は不変）。
 *
 * 実装で実際に呼んでいる外部サービスだけを載せる（2026-10-06 時点の grep 結果）:
 * - Google Gemini: backend/app/services/vision.py・item_naming.py（写真は Exif 等のメタデータを除いてから送る）
 * - Brevo: backend/app/services/notify.py（api.brevo.com）
 * - Gmail: 運営の受信先。backend/app/api/v1/endpoints/contact.py が ADMIN_EMAILS（render.yaml）へ
 *   氏名・メール・本文を通知し、公開している問い合わせ先アドレスも Gmail。
 * - LINE: backend/app/services/line_notify.py・endpoints/auth.py（api.line.me）
 * - Render: render.yaml（region: oregon。API サーバーとデータベース）
 * - Vercel: web の配信と web/src/app/api の中継
 * - Cloudflare R2: backend/app/services/storage_backends/r2.py（R2 の設定がある場合だけ使う）。
 *   R2 に置くのは品物の写真だけ。許可証の画像はデータベースに保存する（M-1）。
 * - 郵便番号検索 zipcloud: web/src/lib/postal-lookup.ts（ブラウザから直接呼ぶ。M-1）
 * - 銀行・支店検索 bank.teraren.com: web/src/lib/bank-lookup.ts（ブラウザから直接呼ぶ。M-1）
 * - 運営向け障害通知の Webhook: backend/app/services/alerts.py（ALERT_WEBHOOK_URL が設定されている場合だけ。
 *   本文は app/core/masking.py の mask_sensitive_in_text を通したエラー文）
 * 事業者名・所在国は各社の公開情報に基づく（zipcloud＝株式会社アイビスの API 利用規約、
 * bank.teraren.com＝同サイトの運営者情報「合同会社テラレン」。2026-10-06 確認）。
 * サービスを足したり外したりしたら、この表も同時に直すこと。ブラウザから直接呼ぶホストは
 * BROWSER_EXTERNAL_HOSTS にも載せる（web/src/lib/external-hosts-guard.test.mts が src 全体の
 * 外部 URL と突き合わせる）。
 * H-1 / M-7: Gemini は無料枠を前提にしており（backend/app/config.py）、送信内容が提供元の製品改善に
 * 使われうるため「委託」とは断定しない。委託・第三者提供の区分と同意の取り方、外国にある第三者への
 * 提供の法的根拠は弁護士の確認前の暫定表記。
 */
const PROCESSORS: { purpose: string; vendor: string; country: string; data: string }[] = [
  { purpose: "AIによる写真の解析（品物の名前づけ）", vendor: "Google LLC（Gemini API）", country: "米国", data: "名前の無い品物の写真（位置情報などは除去済み）" },
  { purpose: "サーバー・データベースの運用", vendor: "Render Services, Inc.", country: "米国。サーバーも米国", data: "本ポリシー第2条の情報全般（保存・処理のため）" },
  { purpose: "ウェブサイトの配信", vendor: "Vercel Inc.", country: "米国", data: "アクセス情報、ウェブサイト経由で送信される入力内容" },
  { purpose: "品物の写真の保存（クラウドストレージを利用する場合）", vendor: "Cloudflare, Inc.（R2）", country: "米国", data: "品物の写真（許可証の画像はここには保存せず、データベースに保存します）" },
  { purpose: "メールの送信", vendor: "Sendinblue SAS（Brevo）", country: "フランス", data: "送信先のメールアドレス、メールの本文（お知らせの内容と、運営へのお問い合わせの通知）" },
  { purpose: "お問い合わせのメールの受信・保管", vendor: "Google LLC（Gmail）", country: "米国", data: "お問い合わせのお名前・メールアドレス・本文など（フォームから運営へ通知されるメールと、直接お送りいただいたメール）" },
  { purpose: "LINEでのログイン・通知", vendor: "LINEヤフー株式会社", country: "日本", data: "LINEユーザーID、通知の本文（LINE連携をした場合のみ）" },
  { purpose: "郵便番号からの住所の自動入力（お使いのブラウザから直接送信）", vendor: "株式会社アイビス（zipcloud）", country: "日本", data: "入力された郵便番号（ブラウザから直接通信するため、IPアドレスなどの通信情報も先方に届きます）" },
  { purpose: "銀行名・支店名の候補表示（お使いのブラウザから直接送信）", vendor: "合同会社テラレン（銀行くん）", country: "日本", data: "入力中の銀行名・支店名の文字列（口座番号・口座名義は送りません。ブラウザから直接通信するため、IPアドレスなどの通信情報も先方に届きます）" },
  { purpose: "運営者への障害の通知（運営者が通知先を設定している場合のみ）", vendor: "運営者が設定したチャットサービスの Webhook（Slack／Discord 互換）", country: "所在国は確認中", data: "障害の内容を伝えるエラー文（メールアドレスなどは伏せ字にしたもの）" },
];

/* ブラウザから直接呼んでいる外部ホスト（M-1）の一覧。上の PROCESSORS に対応する行があること。
   web/src/lib/external-hosts-guard.test.mts が、この行のホスト名と、src 配下で fetch している外部 URL の
   ホストを突き合わせる（page.tsx は Next のページなので named export は増やさず、コメントで持つ）。
   external-hosts: zipcloud.ibsnet.co.jp bank.teraren.com */

export default function PrivacyPage() {
  return (
    <main id="main">

      <section className="legal-head">
        <div className="legal-head__inner">
          <span className="legal-head__en">PRIVACY</span>
          <h1>プライバシーポリシー</h1>
          <p className="legal-head__meta">
            <span className="nw-date">制定・施行：2026年4月1日</span>　<span className="nw-date">最終改定：2026年12月23日</span>
          </p>
          {/* ペルソナ第14周（田中③）: 第5条の注記・表にだけ置いていた「弁護士の確認前」を、読み始める前に1行で伝える。
              第5条の注記箱と「弁護士の確認前の暫定表記」の文言は、法務判断のため削らず残している。 */}
          {/* ペルソナ第15周（田中③）: 暫定の中身を括弧で示した。第5条の注記箱の内容と一致させている
              （1つ目の注記＝AIによる写真の解析の扱いと同意の取り方、2つ目＝外国にある事業者への提供の扱い）。 */}
          <p className="legal-head__pending">現在、<a href="#pp-5">第5条</a>の一部（AIによる写真の解析、外国にある事業者への提供の扱い）は弁護士の確認前の記載です。</p>
        </div>
      </section>

      {/* privacy-body: terms.css も同名の .legal-body を定義しており、クライアント遷移で
          両方の CSS が同居する。v2 で変えた条見出し・表の規則だけは特異度で確実に勝たせる。 */}
      <div className="legal-body privacy-body">
        {/* 戻り導線は本文末尾（.legal-foot）に置く。第1条の直前に挟むと本文の流れを
            断ち切るため（r1 レビュー）。/terms も同じ位置に揃えてある。 */}
        {/* 目次（ラウンド5 指摘 12）: 9 条の長文に読み進めの手がかりが無く、帯 → 見出し →
            本文が一続きで「どこに何が書いてあるか」が分からなかった。/terms・/legal にも
            同じ構え（--ui の小さな字面・囲みは上下 1px の罫だけ）で置く。 */}
        <nav className="pp-toc" aria-label="このページの目次">
          <p className="pp-toc__label">このページの内容</p>
          <ol className="pp-toc__list">
            {TOC.map((t) => (
              <li key={t.id}>
                <a href={`#${t.id}`}>
                  {t.phrases
                    ? t.phrases.map((ph, i) => (
                        <span className="nw" key={i}>
                          {ph}
                        </span>
                      ))
                    : t.label}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <RevealLines as="h2" id="pp-1" lines={["第1条　基本方針"]} />
        <p>
          カタヅケ運営事務局（個人事業。以下「運営者」）は、ユーザーおよび登録業者（以下総称して「利用者」）の個人情報の保護を重要な責務と捉え、個人情報の保護に関する法律（以下「個人情報保護法」）その他の関連法令を遵守し、適切な取り扱いに努めます。
        </p>

        <RevealLines as="h2" id="pp-2" lines={["第2条　収集する情報"]} />
        <p>運営者は、サービス提供のため以下の情報を収集します。</p>
        {/* ラウンド5 指摘（16）: 口座情報の箱が先に目に入り、「業者にどこまで
            渡るのか」が 2 画面あと（第4条の注記）まで分からなかった。第4条・利用規約 第5条の
            範囲をそのまま1行に要約する（範囲を広げて書かない）。 */}
        <p className="pp-lead">
          <strong>業者に渡る情報は限られています。</strong>
          入札の段階で入札業者に見えるのは、写真・品物の名前（ご自身で入れたもの、またはAIが付けたもの）・品物の状態や説明（ご自身で書いた内容）・品物を撮った部屋（リビング・台所などの選択肢）・利用目的・地域（都道府県・市区町村）・住居情報だけです。詳細住所（番地・建物名など）と連絡用のメールアドレスは、交渉が成立した1社にのみ開示され、カタヅケのサービス上で氏名・電話番号が業者に渡ることはありません。訪問時には、業者が法令に基づき本人確認をする場合があります（
          <a href="#pp-4">第4条</a>）。
        </p>
        {/* 859px 以下ではカード積みに切り替える（privacy.css）。display:block で
            失われる表のセマンティクスは明示 role で維持する。data-label が
            カード時の項目名になるため、th の文言と一致させること。 */}
        <table role="table" className="collect-table">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" scope="col">情報の種類</th>
              <th role="columnheader" scope="col">収集方法</th>
              <th role="columnheader" scope="col">具体的な内容</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {COLLECTED.map((row) => (
              <tr role="row" key={row.type}>
                <td role="cell" data-label="情報の種類" className="collect-type">
                  {row.type}
                  {row.tag ? <span className={`pp-tag${row.req ? " pp-tag--req" : ""}`}>{row.tag}</span> : null}
                </td>
                <td role="cell" data-label="収集方法">{row.how}</td>
                <td role="cell" data-label="具体的な内容">{row.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <RevealLines as="h2" id="pp-3" lines={["第3条　利用目的"]} />
        <p>収集した個人情報は以下の目的で利用します。</p>
        <ul>
          <li>カタヅケサービスの提供・運営・改善</li>
          <li>ユーザーと登録業者とのマッチング処理</li>
          <li>入札状況・成約情報等の通知</li>
          <li>カスタマーサポートへの対応</li>
          <li>なりすまし・不正出品の防止</li>
          {/* H-3: 決済方針が未決のため、運営者が代金を受け取る・送金するとは書かない
              （/legal の支払い方法の欄と揃える）。
              M-6: 口座を業者へ渡す機能は無い（backend users.py の本人用エンドポイントだけ）。第2条・第4条と同じ文にそろえる。 */}
          <li>
            振込口座情報（任意登録）：ご本人が控えとして確認できるようにするため。口座は、ご本人が業者へお伝えすると決めた場合に限り、ご本人からその相手の業者へお伝えいただくものです。運営が自動で業者へ開示することはありません（お支払いの方法と時期は、成約後に取引画面のチャットで業者とご確認ください）
          </li>
          {/* L-4: 業者の振込先口座の精算・返金への利用は実装に無いため書かない（申込内容の確認のみ）。 */}
          <li>業者の審査（お申し込み内容・古物商許可番号・許可証の画像の確認）</li>
          <li>不正利用・規約違反の調査・対処</li>
          <li>法令に基づく対応・開示</li>
        </ul>

        <RevealLines as="h2" id="pp-4" lines={["第4条　第三者への提供"]} />
        <p>運営者は、以下の場合を除き、利用者の個人情報を第三者に提供しません。</p>
        <ul>
          <li>利用者本人の同意がある場合</li>
          <li>取引の成立に際し、相手方（業者またはユーザー）への開示が必要な場合</li>
          <li>法令に基づき開示が義務付けられている場合</li>
          <li>人命・財産保護のために緊急の必要がある場合</li>
          {/* H-1: Gemini への写真の送信を「委託」と断定しないため、外部サービスの扱いは第5条に寄せる。 */}
          <li>第5条に記載する外部サービスを、それぞれの目的に必要な範囲で利用する場合（各サービスの扱いは第5条のとおりです）</li>
          <li>業者の公開プロフィールと口コミを公開する場合（公開する内容は、この条の下に記載します）</li>
        </ul>
        <p>
          振込口座情報は、ご本人が業者へお伝えすると決めた場合に限り、ご本人からその相手の業者へお伝えいただくものです。運営が自動で業者へ開示することはありません。
        </p>
        <div className="note">
          <strong>入札の段階での情報開示について：</strong>
          入札の段階で入札業者に提供されるのは、写真・品物の名前（ご自身で入れたもの、またはAIが付けたもの）・品物の状態と説明（ご自身で書いた内容）・品物を撮った部屋（リビング・台所などの選択肢）・利用目的・地域（都道府県・市区町村）・住居情報（住居種別・間取り・階数・エレベーターの有無）です。ユーザーの詳細住所（番地・建物名など）と連絡用のメールアドレス（LINE連携のみの場合はLINEでの連絡のご案内）は、交渉が成立した業者にのみ開示され、それ以外の業者には一切渡りません。氏名・電話番号を業者に提供することはありません。なお、古物営業法により、1万円以上の買取など法令で定める場合には、買取業者が住所・氏名・職業・年齢を確認するため、訪問時に業者から身分証のご提示を求められることがあります。
        </div>

        {/* 根拠: backend operator_profile.py の無認証 API（GET /vendors・/vendors/{id}）と
            schemas_katadzuke.py の OperatorPublicProfileOut / PublicReviewOut。項目を増減したらここも直す。
            停止中・退会済みの業者は 404、運営が非表示にした口コミは出ない。 */}
        <p>
          <strong>ログインしていない方にも公開される情報：</strong>
          登録業者の会社名・屋号、対応エリア、取扱カテゴリ・得意カテゴリ、スタッフ数、営業時間、紹介文（業者が公開を選んでいる場合）、値がつかない物も相談できるかどうか、運営の審査が済んでいるかどうかは、ログインしていなくても見られます。利用者が投稿した業者への口コミ（「よかった」「伸びしろ」の評価、コメント、投稿日時）と件数も、同じように公開されます。口コミに投稿者のお名前や連絡先の欄は表示しませんが、コメントに書いた内容はそのまま公開されます。
        </p>

        {/* C-3: 実装で使っている外部サービスを列挙する（PROCESSORS のコメント参照）。
            外国にある事業者の記載は弁護士の確認前の暫定表記。法令の効果（同意の要否等）は断定しない。 */}
        <RevealLines
          as="h2"
          id="pp-5"
          lines={["第5条　外部サービスの利用と外国にある事業者"]}
        />
        <p>
          運営者は、サービスの提供に必要な範囲で、以下の外部サービスを利用しています。これらの事業者には、それぞれの目的に必要な情報だけを送ります。
        </p>
        <table role="table" className="collect-table pp-processors">
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" scope="col">利用目的</th>
              <th role="columnheader" scope="col">事業者（所在国）</th>
              <th role="columnheader" scope="col">送る情報</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {PROCESSORS.map((row) => (
              <tr role="row" key={row.purpose}>
                <td role="cell" data-label="利用目的" className="collect-type">
                  {row.purpose}
                </td>
                <td role="cell" data-label="事業者（所在国）">
                  {row.vendor}（{row.country}）
                </td>
                <td role="cell" data-label="送る情報">{row.data}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {/* H-1 / M-7: Gemini は無料枠を前提にしている（backend/app/config.py）。区分（委託か第三者提供か）・
            同意の取り方・外国にある第三者への提供の根拠は断定せず、暫定表記である旨を残す。 */}
        {/* ペルソナ第12周: 淡い地の注記箱2つが続いて見えたため、1つの箱・2段落にまとめた（文言は変えていない。
            「暫定表記」は法務判断のため据え置き）。 */}
        <div className="note">
          <p>
            <strong>AIによる写真の解析について：</strong>
            Google LLC（米国）の Gemini API に、名前の無い品物の写真（位置情報などは除去済み）を送信し、品物の名前だけを受け取ります。状態の判定や値段の推定には使いません。利用する契約の種類によっては、送信した内容が提供元の製品の改善に使われる場合があります。この送信を個人情報の取り扱いの委託と第三者への提供のどちらとして扱うか、および同意の取り方は、弁護士の確認前の暫定表記です。
          </p>
          <p>
            <strong>外国にある事業者について：</strong>
            上記のうち、日本以外の国にある事業者へは、個人情報が外国で保存・処理されます。提供先の国における個人情報の保護に関する制度や、提供先が講じている個人情報の保護のための措置についてお知りになりたい場合は、お問い合わせページからご連絡ください。本条の記載（外国にある事業者への提供の扱いを含みます）は、弁護士の確認前の暫定表記です。
          </p>
        </div>

        <RevealLines as="h2" id="pp-6" lines={["第6条　安全管理措置"]} />
        {/* C-4: 実装している措置だけを書く（していない「定期監査」「従業員教育」は書かない）。
            根拠: 通信＝https 配信／パスワード＝backend/app/core/security.py（scrypt）／
            口座＝backend/app/core/crypto.py（Fernet）／ログ＝backend/app/core/masking.py・app_logging.py／
            許可証画像＝運営者の管理画面だけが取得できる専用エンドポイント（operator_license.py）。 */}
        <p>運営者は、個人情報の漏洩・滅失・毀損を防ぐため、以下の措置を講じています。</p>
        <ul>
          <li>通信の暗号化（ウェブサイトとサーバーの通信はHTTPSで行います）</li>
          <li>パスワードはそのままの形では保存せず、復元できない形（ハッシュ）に変換して保存します</li>
          <li>振込口座の情報は暗号化して保存します</li>
          <li>許可証の画像は、運営者の管理画面からのみ閲覧できるよう、アクセスを制限しています</li>
          <li>システムの記録（ログ）に残るメールアドレスは、一部を伏せ字にしています</li>
          <li>外部サービスの利用先と所在国を把握し、第5条に記載しています</li>
        </ul>

        <RevealLines as="h2" id="pp-7" lines={["第7条　Cookieの利用"]} />
        <p>
          運営者のウェブサイトはCookieを使用しています。Cookieはブラウザの設定から無効にできますが、一部機能が利用できなくなる場合があります。
        </p>

        <RevealLines as="h2" id="pp-8" lines={["第8条　個人情報の開示・訂正・削除"]} />
        {/* L-5: 請求の窓口と本人確認の方法を書く。手数料は設定が無いため書かない。
            ログインした状態のフォーム送信は backend がアカウントに紐付ける（contact_messages.user_id）。 */}
        <p>
          利用者は、運営者が保有する自己の個人情報について、開示・訂正・追加・削除・利用停止を請求できます。
        </p>
        <ul>
          <li>
            窓口：
            <Link href="/contact" className="contact-link">
              お問い合わせページ
            </Link>
            の種別「個人情報の取り扱いについて」からお送りください。
          </li>
          <li>
            本人確認：カタヅケにログインした状態でお送りいただくか、ご登録のメールアドレスを入力してお送りください。回答は、ご登録のメールアドレス宛にお送りします。ご登録内容と照らして確認できない場合は、追加で確認をお願いすることがあります。
          </li>
          <li>本人確認ができたのち、合理的な期間内に対応します。</li>
        </ul>

        {/* H-2: 退会時の扱いは実装に合わせる。
            依頼者＝backend users.py _delete_and_anonymize_user（引き取り前の取引があると退会不可）。
            業者＝backend services/operator_pii_erasure.py ＋ operator_profile._delete_and_anonymize_operator
            （進行中の取引があると退会不可・未決の入札は取り下げ）。
            残す記録の保存期間は運営が決める事項のため書かない（実装に無い削除も書かない）。 */}
        <h3>退会されたときの扱い（ユーザー）</h3>
        <p>
          成約後、引き取りが完了していない取引がある間は、退会の手続きができません。退会されると、次の情報を消去します。
        </p>
        <ul>
          <li>氏名・フリガナ、電話番号、生年月日、職業、住所（郵便番号から建物名・部屋番号まで）、お住まいのエリア</li>
          <li>振込口座情報</li>
          <li>メールアドレス（復元できない内部用の値に置き換えます）、パスワード、LINE連携</li>
          <li>出品の詳細住所（番地・建物名など。引き取りが完了した取引のものを除きます）</li>
          <li>ログインした状態で送られたお問い合わせの、お名前・メールアドレス・内容</li>
        </ul>
        {/* 根拠: backend users.py の _delete_and_anonymize_user。案件は削除せず、完了した取引以外の
            address_detail だけを消す（成約しなかった出品・下書きの写真や品目も残る）。 */}
        <p>
          出品の記録は、成約しなかった出品や下書きのものも含めて、退会では消えません。写真、品目、品物の状態・説明、品物を撮った部屋、利用目的、地域（都道府県・市区町村）、住居情報が残り（AIの用途を品物の名前づけだけに改める前の出品には、当時AIが作った状態の推定と要約も残ります。業者には見せません）、上記のとおり詳細住所などを消去します。
        </p>
        <p>
          次の記録も残します：入札・取引・チャット・評価の記録（取引の相手方である業者の記録でもあるため、取引の整合と紛争への対応のために残します）、引き取りが完了した取引の詳細住所、過去に提出された本人確認書類の審査結果の記録（画像は含みません）。なお、本人確認書類の画像の受付は2026年11月に終了し、お預かりしていた画像はすべて消去しました（システムのバックアップに残る分も、保存期間の経過後に消去されます）。出品中の案件は、退会の時点で取り下げます。ログインせずに送られたお問い合わせは、ご本人であることを確認したうえで、個別に削除します。
        </p>
        <h3>退会されたときの扱い（登録業者）</h3>
        <p>
          進行中の取引がある間は、退会の手続きができません。退会の時点で、まだ選ばれていない入札は取り下げます。退会されると、次の情報を消去します。
        </p>
        <ul>
          <li>古物商許可証の画像、古物商許可番号、会社名・屋号（「退会済み業者」の表示に置き換えます）</li>
          <li>招待コードを使って登録した場合は、業者申込の代表者名・所在地・担当者名・メールアドレス・電話番号・振込先口座・インボイス制度登録番号・取扱カテゴリ・対応エリア・ご質問・備考</li>
          <li>業者プロフィールの内容（対応エリア・取扱カテゴリ・得意カテゴリ・スタッフ数・営業時間・紹介文。プロフィールは非公開にします）</li>
          <li>メールアドレス（復元できない内部用の値に置き換えます）、パスワード、LINE連携</li>
        </ul>
        <p>
          招待コードを使わずに登録した場合、事前にお送りいただいた業者申込の情報は、ご本人のものと確認できないため、退会しても自動では消えません。削除をご希望の場合は、
          <Link href="/contact" className="contact-link">
            お問い合わせページ
          </Link>
          からご連絡ください。
        </p>
        <p>
          成約した取引（完了・取りやめを含みます）、入札、チャット、口コミの記録は、取引の相手方であるユーザーの記録でもあるため、取引の整合と紛争への対応のために残します。
        </p>
        <p>
          退会によらない削除のお申し出は、上記の窓口で承ります。
        </p>

        <RevealLines as="h2" id="pp-9" lines={["第9条　プライバシーポリシーの変更"]} />
        <p>
          本ポリシーは、法令の改正やサービス変更に伴い改定することがあります。重要な変更については、ウェブサイト上でお知らせします。
        </p>

        <RevealLines as="h2" id="pp-10" lines={["第10条　お問い合わせ"]} />
        <p>
          本ポリシーに関するお問い合わせは、
          <Link href="/contact" className="contact-link">
            お問い合わせページ
          </Link>
          よりご連絡ください。
        </p>
        <p className="footer-note">
          カタヅケ運営事務局
          <br />
          神奈川県横浜市（詳細な住所は、請求があれば遅滞なく開示します）
        </p>

        <div className="legal-foot">
          <Link href="/" className="back-link">
            ← トップへ戻る
          </Link>
        </div>
      </div>
    </main>
  );
}

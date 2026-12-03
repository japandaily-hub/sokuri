"use client";

/** お問い合わせ（フォーム）。デザイン handoff: docs/design_handoff_katazuke/contact.html を忠実移植。
 *  ヘッダー/フッターは共通 SiteChrome が付与するため、ここでは <main id="main"> の中身のみ描画する。
 *  POST /contact（katadzuke-api.ts submitContactMessage）へ配線済み。422/429/5xx は日本語の
 *  案内に変換して表示し、失敗時に偽の完了表示は出さない（運営導線監査 r3-operator.md H1 是正）。 */

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { KdzApiError, submitContactMessage, toDisplayMessage } from "@/lib/katadzuke-api";
import { parseReviewReportSubject, withReviewReportPrefix } from "@/lib/review-report";
import "./contact.css";

type FieldId = "name" | "email" | "category" | "message";

const REQUIRED: FieldId[] = ["name", "email", "category", "message"];

const SUBMIT_FAILED_MESSAGE = "送信できませんでした。しばらくしてからもう一度お試しください。";

/** 「事業者情報の開示請求」（特商法11条）の option 値。backend の ContactCategory は
 *  Literal 8値に固定されており、このスラッグをそのまま送ると 422 になる。 */
const DISCLOSURE_CATEGORY = "disclosure";
/** ?category= で事前選択してよい種別（開示請求・業者の料金や契約条件の相談）。 */
const PRESETTABLE_CATEGORIES: ReadonlySet<string> = new Set([DISCLOSURE_CATEGORY, "partner"]);
/** 開示請求を送るときに本文の先頭へ前置する種別名（運営通知メールで判別するため）。 */
const DISCLOSURE_PREFIX = "【事業者情報の開示請求】";

/**
 * 送信ペイロードの種別・本文を組み立てる。
 * 開示請求は backend に専用スラッグが無いため category は既存の "other" に畳み、
 * 本文の先頭に種別を前置して「その他」と区別できるようにする暫定策（QA H1）。
 * backend（schemas_katadzuke.ContactCategory と services/notify._CONTACT_CATEGORY_LABELS）に
 * disclosure が追加されたら、この関数ごと外して value をそのまま送る。
 * （page.tsx は Next の page エントリなので named export を増やさない。検証は実 POST の傍受で行う）
 */
function buildContactPayload(selectedCategory: string, message: string, reportedReviewId: string | null) {
  const withReviewPrefix = reportedReviewId ? withReviewReportPrefix(reportedReviewId, message) : message;
  if (selectedCategory !== DISCLOSURE_CATEGORY) {
    return { category: selectedCategory, message: withReviewPrefix };
  }
  return { category: "other", message: `${DISCLOSURE_PREFIX}\n${withReviewPrefix}` };
}

function ContactPageContent() {
  /* ログイン中なら送信に backend のアクセストークンを添える（backend が依頼者アカウントに
     問い合わせを紐付け、退会時の匿名化を本人の送信分だけに限定するため）。未ログイン・
     セッション読込中（status === "loading" で data が未確定）は session が無く、従来どおり
     トークン無しの匿名送信になる。画面の文言・入力・バリデーションには使わない。 */
  const { data: session } = useSession();
  /* vendors/[id] の「この口コミを報告する」リンクから来た場合、subject（厳密一致のときだけ）
     から口コミ ID を読み取る。無関係な subject（開示請求等）は無視する。 */
  const searchParams = useSearchParams();
  const reportedReviewId = parseReviewReportSubject(searchParams.get("subject"));
  /* 会社概要・特商法表記の「開示請求はこちら」から来た場合だけ、種別を開示請求で選んだ状態にする。
     値は DISCLOSURE_CATEGORY との完全一致のみ受け付け、それ以外のクエリ値は無視する。 */
  /* ペルソナ第7周: 業者向けページの「料金・契約条件を先に問い合わせる」から来た場合は「業者登録・提携について」を
     選んだ状態にする。受け付ける値はこの許可リストとの完全一致だけで、それ以外のクエリ値は無視する。 */
  const categoryParam = searchParams.get("category") ?? "";
  const presetCategory = PRESETTABLE_CATEGORIES.has(categoryParam) ? categoryParam : "";
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /* M-8: 送信をもって同意とみなす書き方をやめ、チェックで明示的に同意を得る。 */
  const [privacyAgreed, setPrivacyAgreed] = useState(false);
  const [privacyAgreeError, setPrivacyAgreeError] = useState("");
  /* インラインエラー文言。空文字列 = エラー無し（mypage/profile の seiErr 等と同じ運用）。 */
  const [errors, setErrors] = useState<Record<FieldId, string>>({
    name: "",
    email: "",
    category: "",
    message: "",
  });

  /** 送信完了パネルの見出し。フォームが消えてパネルに差し替わるため、
   *  フォーカスが body に落ちないよう見出しへ移す（スクリーンリーダーは完了文を読み上げる）。 */
  const thanksHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (sent) thanksHeadingRef.current?.focus();
  }, [sent]);

  function clearError(id: FieldId) {
    setErrors((prev) => (prev[id] ? { ...prev, [id]: "" } : prev));
  }

  /** 必須項目ごとの文言。フィールド名を主語にして「何を・どう直せばよいか」まで書く。 */
  const REQUIRED_MESSAGE: Record<FieldId, string> = {
    name: "お名前を入力してください",
    email: "メールアドレスを入力してください",
    category: "お問い合わせ種別を選択してください",
    message: "お問い合わせ内容を入力してください",
  };

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending) return; // 二重送信防止
    const form = e.currentTarget;
    const next: Record<FieldId, string> = {
      name: "",
      email: "",
      category: "",
      message: "",
    };
    let ok = true;
    for (const id of REQUIRED) {
      const el = form.elements.namedItem(id) as
        | HTMLInputElement
        | HTMLSelectElement
        | HTMLTextAreaElement
        | null;
      if (!el || !el.value.trim()) {
        next[id] = REQUIRED_MESSAGE[id];
        ok = false;
      } else if (id === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(el.value.trim())) {
        // メール形式の検証（noValidate のためネイティブ検証は効かない）
        next[id] = "メールアドレスの形式が正しくありません";
        ok = false;
      }
    }
    if (!privacyAgreed) {
      setPrivacyAgreeError("プライバシーポリシーへの同意にチェックを入れてください");
      ok = false;
    } else {
      setPrivacyAgreeError("");
    }
    setErrors(next);
    if (!ok) return;

    const name = (form.elements.namedItem("name") as HTMLInputElement).value.trim();
    const email = (form.elements.namedItem("email") as HTMLInputElement).value.trim();
    const selectedCategory = (form.elements.namedItem("category") as HTMLSelectElement).value;
    const { category, message } = buildContactPayload(
      selectedCategory,
      (form.elements.namedItem("message") as HTMLTextAreaElement).value.trim(),
      reportedReviewId,
    );

    setSending(true);
    setSubmitError(null);
    try {
      await submitContactMessage({ name, email, category, message }, session?.accessToken);
      setSent(true);
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    } catch (err) {
      if (err instanceof KdzApiError && err.status === 422) {
        setSubmitError("入力内容をご確認のうえ、もう一度お試しください。");
      } else if (err instanceof KdzApiError && err.status === 429) {
        setSubmitError("送信が集中しています。しばらく時間をおいて再度お試しください。");
      } else if (err instanceof KdzApiError && err.status === 503) {
        // r8-fix-frontend2 M7 是正: toDisplayMessage は 5xx を一律汎用文言に潰すため、
        // backend が「今は混んでいる（後で通る）」意図で返す 503 detail（Retry-After 付き）
        // が届かなかった。他の 5xx（壊れている）とは区別し detail をそのまま出す。
        setSubmitError(err.message.trim() || "ただいま混み合っています。数分後に再度お送りください。");
      } else {
        setSubmitError(toDisplayMessage(err, SUBMIT_FAILED_MESSAGE));
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <main id="main">

      <section className="ct-head">
        <div className="ct-head__box">
          <h1>お問い合わせ</h1>
          {/* ペルソナ第8周: 冒頭は1〜2行に縮め、スマホの1画面目にフォームの最初の欄が入るようにする。
              「出品は、ログインしてから…」の案内はフォームの後ろ（.ct-line-note）へ移した。 */}
          {/* ペルソナ第10周: スマホで「下のフォー／ムへ」と1字落ちした。「下のフォームへ」を折り返し禁止にする。
              ペルソナ第11周: 「ご返信はメールでお送りし／ます。」と末尾だけ落ちたため、2文に分けて短くした。 */}
          <p>
            ご質問・ご要望は、<span className="nw">下のフォームへどうぞ。</span>
            <span className="nw">返信はメールでお送りします。</span>
          </p>
          <p className="ct-head__faq">
            <Link href="/faq">よくある質問で解決するかもしれません</Link>
          </p>
        </div>
      </section>

      {/* ============ フォーム ============ */}
      <div className="section tight">
        <div className="contact-wrap container">
          {/* ラウンド5 指摘（18・業者視点）: 先頭が依頼者向けの案内だけで、業者は
              種別プルダウンを開くまで自分が対象か分からなかった。フォームの手前に1行だけ
              置く（ボタンは増やさない）。 */}
          {/* ペルソナ第14周: この業者向けの1行は、冒頭の「下のフォームへどうぞ」とフォームの間に挟まって
              問い合わせの流れを分断し、太字リンクが2行に割れていた（美咲⑥・和子②）。フォームカードの後ろへ移した。
              冒頭は利用者向けの案内だけになる。 */}

          {/* フォームカード */}
          <div className="form-card" id="form">
            {!sent ? (
              <div id="form-body">
                <p className="form-section-label">お問い合わせフォーム</p>
                <p className="form-owner">
                  担当：カタヅケ運営事務局（メールでの対応を原則としています）
                </p>

                {reportedReviewId ? (
                  <p className="field-hint" style={{ marginBottom: 20 }}>
                    報告する口コミ: {reportedReviewId}
                  </p>
                ) : null}

                {submitError && (
                  <div className="auth-error" role="alert" style={{ marginBottom: 16 }}>
                    <svg
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                      style={{
                        width: 16,
                        height: 16,
                        fill: "none",
                        stroke: "var(--danger)",
                        strokeWidth: 2,
                        strokeLinecap: "round",
                        flexShrink: 0,
                      }}
                    >
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 8v4M12 16h.01" />
                    </svg>
                    {submitError}
                  </div>
                )}

                {/* M-3: 送信していないフリガナ・電話番号の入力欄は削除した。POST /contact が受け取るのは
                    お名前・メールアドレス・種別・内容だけ（submitContactMessage）で、/privacy 第2条の
                    「お問い合わせ情報」もこの4項目だけを書いている。欄を足すときは送信と両方を直すこと。 */}
                <form onSubmit={onSubmit} noValidate>
                  <div className="field">
                    <label htmlFor="name">
                      お名前<span className="req">必須</span>
                    </label>
                    {/* ラウンド4 指摘（Med）: 和文のプレースホルダは同じ色（4 欄とも
                        --body-soft の1値）でも欧文より濃く見え、「すでに入力済みの値」と
                        誤読される。入力値ではないことが文字で分かるよう「例）」を前置する。 */}
                    <input
                      type="text"
                      id="name"
                      name="name"
                      placeholder="例）山田 花子"
                      autoComplete="name"
                      className={errors.name ? "has-error" : undefined}
                      onInput={() => clearError("name")}
                    />
                    {errors.name ? <p className="field-error">{errors.name}</p> : null}
                  </div>

                  <div className="field">
                    <label htmlFor="email">
                      メールアドレス<span className="req">必須</span>
                    </label>
                    <input
                      type="email"
                      id="email"
                      name="email"
                      placeholder="例）example@email.com"
                      autoComplete="email"
                      inputMode="email"
                      className={errors.email ? "has-error" : undefined}
                      onInput={() => clearError("email")}
                    />
                    {errors.email ? <p className="field-error">{errors.email}</p> : null}
                  </div>

                  <div className="field">
                    <label htmlFor="category">
                      お問い合わせ種別<span className="req">必須</span>
                    </label>
                    <div className="select-wrap">
                      <select
                        id="category"
                        name="category"
                        defaultValue={reportedReviewId ? "other" : presetCategory}
                        aria-describedby="category-hint"
                        className={errors.category ? "has-error" : undefined}
                        onChange={() => clearError("category")}
                      >
                        <option value="" disabled>
                          選択してください
                        </option>
                        <option value="service">サービスについて</option>
                        <option value="pricing">料金・費用について</option>
                        <option value="area">対応エリアについて</option>
                        <option value="privacy">個人情報の取り扱いについて</option>
                        {/* 特商法に基づく事業者情報（代表者名・詳細住所・電話番号）の開示請求。
                            QA H1 是正: 「その他」と同じ value="other" を2つ並べると選択が区別
                            できず（controlled 化した瞬間に表示も壊れる）、運営通知メールで開示
                            請求が一般問い合わせに埋もれた。option は専用の value にし、送信時に
                            buildContactPayload が category を既存の "other" へ畳んだうえで本文
                            先頭に種別を前置する（backend の ContactCategory は Literal 8値固定で、
                            新しいスラッグをそのまま送ると 422 になるため）。 */}
                        <option value={DISCLOSURE_CATEGORY}>事業者情報の開示請求</option>
                        <option value="trouble">トラブル・クレーム</option>
                        <option value="partner">業者登録・提携について</option>
                        <option value="press">取材・メディア掲載</option>
                        <option value="other">その他</option>
                      </select>
                    </div>
                    {/* 種別は開くまで分からないため、主な種別を先に示す（返信目安は決まっていないので書かない）。 */}
                    <p className="field-hint" id="category-hint">
                      {/* ペルソナ第15周（AD⑤）: 「取引中の／トラブル」と語の途中で折れた。短いまとまりだけ折り返し禁止にする */}
                      サービス・料金・エリア・個人情報・トラブル・業者登録など。<span className="nw">取引中のトラブル</span>は<span className="nw">「トラブル・クレーム」</span>をお選びください。
                    </p>
                    {errors.category ? <p className="field-error">{errors.category}</p> : null}
                  </div>

                  <div className="field">
                    <label htmlFor="message">
                      お問い合わせ内容<span className="req">必須</span>
                    </label>
                    <textarea
                      id="message"
                      name="message"
                      placeholder="ご質問・ご要望をできるだけ詳しくご記入ください。"
                      className={errors.message ? "has-error" : undefined}
                      onInput={() => clearError("message")}
                    />
                    {errors.message ? <p className="field-error">{errors.message}</p> : null}
                  </div>

                  <div className="field">
                    <label
                      htmlFor="privacy-agree"
                      style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, cursor: "pointer" }}
                    >
                      <input
                        type="checkbox"
                        id="privacy-agree"
                        name="privacy-agree"
                        checked={privacyAgreed}
                        onChange={(e) => {
                          setPrivacyAgreed(e.target.checked);
                          if (e.target.checked) setPrivacyAgreeError("");
                        }}
                        aria-invalid={privacyAgreeError ? true : undefined}
                        aria-describedby={privacyAgreeError ? "privacy-agree-error" : undefined}
                        style={{ width: 20, height: 20, flexShrink: 0, margin: 0 }}
                      />
                      {/* ペルソナ第8周: 「必須」の札を文の後ろに回した（先頭だと「同意し／ます」と折れた。他フォームの .req と同じ置き方）。
                          「に同意します」は途中で折れないよう nowrap のまとまりにする。 */}
                      <span>
                        <Link href="/privacy" target="_blank" rel="noopener noreferrer">
                          プライバシーポリシー
                        </Link>
                        <span className="nowrap">に同意します</span>
                        <span className="req">必須</span>
                      </span>
                    </label>
                    {privacyAgreeError ? (
                      <p className="field-error" id="privacy-agree-error">
                        {privacyAgreeError}
                      </p>
                    ) : null}
                  </div>

                  <div className="submit-area">
                    <button type="submit" className="btn-submit" disabled={sending}>
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        style={{
                          width: 20,
                          height: 20,
                          fill: "none",
                          stroke: "#fff",
                          strokeWidth: 1.9,
                          strokeLinecap: "round",
                          strokeLinejoin: "round",
                          flexShrink: 0,
                        }}
                      >
                        <path d="M22 2L11 13" />
                        <path d="M22 2L15 22l-4-9-9-4 20-7z" />
                      </svg>
                      {sending ? "送信中…" : "送信する"}
                    </button>
                    <p className="note">
                      {/* ペルソナ第15周（美咲③）: 送信後に実際に起きることをボタンの直下に書く。根拠（実装で確認）:
                          backend/app/api/v1/endpoints/contact.py は DB 保存＋運営（ADMIN_EMAILS）宛の通知メール
                          notify.send_contact_received だけで、送信者への自動の受付メールは送らない。成功時は下の
                          「送信を受け付けました」の画面（thanks）に切り替わる。返信日数は /legal・/faq・thanks と同じ「通常3営業日以内」。 */}
                      {/* nowrap は短いまとまりだけ（長い文に掛けるとスマホで枠を超える） */}
                      {/* ペルソナ第16周: 1文ずつ改行（旧: 文の間の改行が空白になり「届きません。 返信は」と途切れて見えた） */}
                      送信すると<span className="nw">「送信を受け付けました」</span>と表示されます。<br />
                      自動の受付確認メールは届きません。<br />
                      返信は、入力したメールアドレス宛に運営からお送りします<span className="nw">（通常3営業日以内）</span>。
                      <br />
                      お送りいただいた個人情報は、
                      <Link href="/privacy">プライバシーポリシー</Link>
                      に従い、お問い合わせへの回答のために利用します。
                    </p>
                  </div>
                </form>

                {/* ペルソナ第8周: 冒頭から移した出品のログイン案内。問い合わせに来た人の邪魔にならないよう、
                    フォームの後ろに文字リンクだけで置く。 */}
                <p className="ct-line-note">
                  出品は、ログインしてからはじめられます。
                  <Link href="/login?callbackUrl=%2Fmypage">LINEでログイン</Link>
                  も、
                  <Link href="/signup">メールアドレスでの新規登録</Link>
                  もお選びいただけます。
                </p>
              </div>
            ) : (
              /* 送信完了 */
              <div className="thanks" id="thanks">
                <div className="thanks-ic">
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    style={{
                      width: 32,
                      height: 32,
                      fill: "none",
                      stroke: "var(--blue)",
                      strokeWidth: 2,
                      strokeLinecap: "round",
                      strokeLinejoin: "round",
                    }}
                  >
                    <circle cx="12" cy="12" r="9" />
                    <path d="M8 12l2.5 2.5L16 9" />
                  </svg>
                </div>
                <h2 ref={thanksHeadingRef} tabIndex={-1}>
                  送信を受け付けました
                </h2>
                <p>
                  お問い合わせありがとうございます。
                  <br />
                  ご入力いただいたメールアドレス宛に、3営業日以内にご連絡します。自動の受付確認メールはお送りしていません。
                </p>
                <Link href="/" className="btn btn-ghost btn-lg">
                  トップページへ戻る
                </Link>
              </div>
            )}
          </div>

          {/* ラウンド5 指摘（18・業者視点）の業者向けの案内。ペルソナ第14周: フォームの下へ移動し、リンクは折り返さない（.ct-biz-note a） */}
          <p className="ct-biz-note">
            業者登録をご希望の方は
            <Link href="/business">業者登録のお申し込み</Link>
            へ。審査や料金のご質問は、このフォーム（種別「業者登録・提携について」）でも承ります。
          </p>
        </div>
      </div>
    </main>
  );
}

/** useSearchParams（?subject=）を使うため Suspense 境界で包む（本番ビルドの静的プリレンダー要件。他ページと同型）。 */
export default function ContactPage() {
  return (
    <Suspense fallback={null}>
      <ContactPageContent />
    </Suspense>
  );
}

"use client";

/**
 * 業者: 取引管理（/operator/transactions/[id]）。
 *
 * デザインレビュー対応:
 *  - B-1: 旧 Tailwind/slate 実装を廃し、katazuke トークン・部品
 *    （listing-card/decided-card/reduction 表示/review-card 等、operator-shared.css に定義）に統一。
 *    OperatorHeader を追加しナビ不能だった問題も解消。
 *  - B-2: 減額申請・キャンセルの確認を window.confirm/prompt からブランドモーダルへ置換
 *    （operator-shared.css の .modal-overlay/.modal-card を使用）。
 * 機能ロジック（createReduction・cancelTransaction・createReview）は保持。
 */

import { MessageLengthCounter } from "@/components/kdz/MessageLengthCounter";
import { messageLengthState } from "@/lib/message-length";
import "../../operator-shared.css";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { Spinner } from "@/components/Icon";
import { OperatorHeader } from "@/components/kdz/OperatorHeader";
import { useToken } from "@/components/kdz/Ui";
import { formatJstDateTime, parseApiDateTime } from "@/lib/datetime";
import { formatPurposeLabel } from "@/lib/case-labels";
import { formatVisitSchedule } from "@/lib/categories";
import { DisclosureNotice } from "@/components/kdz/DisclosureNotice";
import {
  CANCELLED_BY_LABEL,
  REDUCTION_CHIP_CLASS,
  REDUCTION_STATUS_LABEL,
  TXN_STATUS_LABEL,
  cancelTransaction,
  createReduction,
  createReview,
  formatYen,
  getReductionQuota,
  getTransaction,
  photoSrc,
  requestCompletion,
  toDisplayMessage,
  type TransactionDetail,
} from "@/lib/katadzuke-api";
import { toIsoDateString } from "@/lib/visit-slots";
import { meaningfulCaseSummary } from "@/lib/case-detail-view";
import { ReviewComposer } from "@/components/kdz/ReviewComposer";
import { validateReductionInput } from "@/lib/reduction-input";
import { REVIEW_VERDICT_LABEL } from "@/lib/review-verdict";

type ModalState = { kind: "reduction"; amount: number; reason: string } | { kind: "cancel" } | null;

/** "YYYY-MM-DD" から "M月D日" を作る（訪問日が未到来のときの注記表示用）。 */
function formatMonthDay(isoDate: string): string {
  const [, month, day] = isoDate.split("-").map(Number);
  return `${month}月${day}日`;
}

export default function OperatorTransactionPage() {
  const params = useParams<{ id: string }>();
  const txnId = params.id;
  const { token, loading } = useToken();

  const [txn, setTxn] = useState<TransactionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestedAmount, setRequestedAmount] = useState("");
  const [reason, setReason] = useState("");
  const [modal, setModal] = useState<ModalState>(null);
  const [cancelReason, setCancelReason] = useState("");
  // 失敗は「押した場所のそば」に出す。ページ最上部の error はモーダルの裏に隠れて見えないため分ける。
  const [modalError, setModalError] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [amountError, setAmountError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const cancelReasonLength = messageLengthState(cancelReason);
  // 2026-09-26 ボタン化: 完了確定の依頼に成功したことをこの画面滞在中だけ示す（再読込・別取引への
  // 遷移でリセットされる。サーバー側の永続状態は completion_request_count 等で判定する）。
  const [completionRequested, setCompletionRequested] = useState(false);
  // 完了確定の依頼で 409/429 が出た場合、ページ最上部の error とは別に、ボタン直下にも出す
  // （どのボタンの失敗か分かるように専用の state にする）。
  const [completionError, setCompletionError] = useState<string | null>(null);

  // モーダルを開いたトリガー要素を保持し、閉じた際にフォーカスを戻す（アクセシビリティ対応）。
  const modalTriggerRef = useRef<HTMLButtonElement | null>(null);
  // 減額申請フォームの送信ボタン（モーダルを開くトリガー）。
  const reductionSubmitRef = useRef<HTMLButtonElement | null>(null);
  // 各モーダル内で最初にフォーカスすべき操作可能要素。
  const reductionModalFirstFieldRef = useRef<HTMLButtonElement | null>(null);
  const cancelModalFirstFieldRef = useRef<HTMLTextAreaElement | null>(null);

  function closeModal() {
    setModal(null);
    modalTriggerRef.current?.focus();
  }

  // モーダルopen時にモーダル内の最初の操作可能要素へフォーカスを移す。
  useEffect(() => {
    if (modal?.kind === "reduction") {
      reductionModalFirstFieldRef.current?.focus();
    } else if (modal?.kind === "cancel") {
      cancelModalFirstFieldRef.current?.focus();
    }
  }, [modal?.kind]);

  // Escapeキー押下でモーダルを閉じる（送信中は閉じない。閉じると失敗の表示先が無くなる）。
  useEffect(() => {
    if (!modal) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) {
        closeModal();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [modal, busy]);

  const reload = useCallback(async () => {
    if (!token) return;
    try {
      setTxn(await getTransaction(txnId, token));
    } catch (e) {
      setError(toDisplayMessage(e, "取得に失敗しました"));
    }
  }, [txnId, token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function act(fn: () => Promise<unknown>, showFailure: (message: string | null) => void) {
    if (busy) return;
    setBusy(true);
    setError(null);
    showFailure(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      showFailure(toDisplayMessage(e, "操作に失敗しました"));
    } finally {
      setBusy(false);
    }
  }

  /**
   * 完了確定の依頼専用のハンドラ。act() と違い、失敗時（409/429）も reload() を呼んで
   * 件数・クールダウン時刻をサーバーの最新値に取り直す（失敗直後にもう一度押せる条件を
   * 正しく反映するため）。エラーはページ最上部の error ではなくボタン直下の
   * completionError に出す。
   */
  async function handleRequestCompletion(transactionId: string) {
    if (busy || !token) return;
    setBusy(true);
    setCompletionError(null);
    try {
      await requestCompletion(transactionId, token);
      setCompletionRequested(true);
    } catch (e) {
      setCompletionError(toDisplayMessage(e, "完了確定の依頼に失敗しました"));
    }
    await reload();
    setBusy(false);
  }

  if (loading || (!txn && !error)) {
    return (
      <div className="case-detail-page">
        <OperatorHeader active="transactions" />
        <div style={{ display: "flex", minHeight: "50vh", alignItems: "center", justifyContent: "center" }}>
          <Spinner className="h-6 w-6 text-brand-600" />
        </div>
      </div>
    );
  }

  if (!txn) {
    return (
      <div className="case-detail-page">
        <OperatorHeader active="transactions" />
        <div className="op-wrap narrow">
          <div className="op-alert error" role="alert">{error ?? "取引情報が見つかりません。"}</div>
          {/* V-07: 他社の取引・権限のない取引を開いた場合も、操作部品は出さず戻る導線だけを示す。 */}
          <p style={{ fontSize: 15, color: "var(--body-soft)", lineHeight: 1.8, marginTop: 12 }}>
            お探しの取引が開けませんでした。ご自身の取引は、取引一覧から開いてください。
          </p>
          <Link
            href="/operator/transactions"
            className="btn btn-primary"
            style={{ marginTop: 8, display: "inline-flex" }}
          >
            取引一覧へ戻る
          </Link>
        </div>
      </div>
    );
  }

  const currentAmount = txn.final_amount ?? txn.initial_amount;
  const pendingReduction = txn.reduction_requests.find((r) => r.status === "pending");
  const myReview = txn.reviews.find((r) => r.reviewer_type === "operator");
  const active = txn.status === "pending" || txn.status === "visiting";
  const disclosed = Boolean(txn.address) && !txn.awaiting_approval;
  // r10 H1 是正: 確定した訪問日程が業者UIではチャットのスクロールバックにしか無く、
  // 取引詳細・一覧から追えなかった。依頼者側（cases/[id]）と同じ formatVisitSchedule で出す。
  const visitSchedule = formatVisitSchedule(txn.visit_date, txn.visit_time_slot);
  // r10 M4 是正: 減額申請の残り回数（backend の上限に達すると 409 になるため事前に示す）。
  // r10 H2 是正: count/limit が未定義（backend 未反映）だと Math.max(0, NaN) となり
  // フォームごと消えていたため、getReductionQuota() で既定上限・残り不明フォールバックする。
  const { limit: reductionLimit, remaining: reductionRemaining } = getReductionQuota(txn);
  // 2026-09-26 ボタン化: 完了確定の依頼（業者→ユーザー）が押せない条件と、その注記。
  // 優先順（恒久的な条件を先、一時的な制限を後）:
  // 訪問日程の確定前 → 訪問日が未到来 → 依頼者の利用停止 → 減額回答待ち → 回数上限 → クールダウン。
  // backend も同じ優先順で 409 を返す想定（visiting かつ visit_date <= 今日 でなければ拒否）。
  // 追加フィールドを返さない旧APIには count/limit/available_at が undefined のまま届き、
  // その場合は下記の判定をすべてスキップしてボタンを押せる状態のままにする
  // （409/429 は completionError に出す）。
  const todayIso = toIsoDateString(new Date());
  const visitNotYetArrived = txn.status === "visiting" && txn.visit_date != null && txn.visit_date > todayIso;
  // 減額申請は訪問日を迎えてから（利用規約 第5条。backend の 409 と同じ条件）。
  const reductionNotYetNote = txn.status === "pending" ? "減額申請は、訪問日程が確定し、訪問日を迎えてから行えます。" : visitNotYetArrived ? `減額申請は訪問日（${formatMonthDay(txn.visit_date!)}）以降に行えます。` : null;
  const completionCount = txn.completion_request_count;
  const completionLimit = txn.completion_request_limit;
  const completionAvailableAt = txn.completion_request_available_at;
  const completionLimitReached =
    completionCount != null && completionLimit != null && completionCount >= completionLimit;
  const completionCooldownUntil =
    completionAvailableAt != null && (parseApiDateTime(completionAvailableAt)?.getTime() ?? 0) > Date.now()
      ? completionAvailableAt
      : null;
  const completionBlockedNote =
    txn.status !== "visiting"
      ? "訪問日程の確定後に依頼できます。"
      : visitNotYetArrived
        ? `訪問日（${formatMonthDay(txn.visit_date!)}）以降に依頼できます。`
        : txn.user_suspended
          ? "ユーザーが利用停止中のため依頼できません。運営へお問い合わせください。"
          : pendingReduction
            ? "減額申請への回答後に依頼できます。"
            : completionLimitReached
              ? `依頼できる回数（${completionLimit}回）に達しました。運営へお問い合わせください。`
              : completionCooldownUntil
                ? `依頼済みです。次に依頼できるのは${formatJstDateTime(completionCooldownUntil)}以降です。`
                : null;
  const completionDisabled =
    busy ||
    txn.status !== "visiting" ||
    visitNotYetArrived ||
    txn.user_suspended ||
    Boolean(pendingReduction) ||
    completionLimitReached ||
    completionCooldownUntil !== null;

  function openReductionModal(e: React.FormEvent) {
    e.preventDefault();
    const { value, amountError, reasonError } = validateReductionInput(requestedAmount, reason, currentAmount);
    setAmountError(amountError);
    setReasonError(reasonError);
    if (amountError || reasonError) return;
    setError(null);
    setModalError(null);
    modalTriggerRef.current = reductionSubmitRef.current;
    setModal({ kind: "reduction", amount: value, reason: reason.trim() });
  }

  return (
    <div className="case-detail-page">
      <OperatorHeader active="transactions" hasAttention={Boolean(pendingReduction)} />
      <main id="main">
        <div className="op-wrap narrow">
          {error ? <div className="op-alert error" role="alert">{error}</div> : null}

          {/* ===== 概要 ===== */}
          <div className="listing-card">
            <div className="listing-info">
              <div className="listing-title">{formatPurposeLabel(txn.case?.purpose, "片付け案件")}</div>
              <div className="listing-meta">
                成約金額 {formatYen(txn.initial_amount)}
                {txn.final_amount != null && txn.final_amount !== txn.initial_amount
                  ? ` → 確定額 ${formatYen(txn.final_amount)}`
                  : ""}
              </div>
              {/* 日程提案を勧めるのは進行中の取引だけ。終了済みではサーバーが提案を 409 で拒否し、
                  業者チャットでも提案できないため「未確定」だけにする（2026-09-25 モバイル監査）。 */}
              <div className="listing-meta">
                訪問日時 {visitSchedule ? visitSchedule : active ? "未確定（チャットで日程を提案してください）" : "未確定"}
              </div>
            </div>
            <div className={`listing-status-badge ${txn.status === "completed" ? "badge-active" : txn.status === "cancelled" ? "badge-done" : "badge-waiting"}`}>
              {TXN_STATUS_LABEL[txn.status]}
            </div>
          </div>

          <div className="op-card">
            <DisclosureNotice viewer="operator" disclosed={disclosed} awaitingApproval={txn.awaiting_approval} />
          </div>

          {/* r10 H2・H3 是正: 業者側には支払いの案内も完了確定の主体もどこにも書かれていなかった。
              代金の流れ（当事者間か・カタヅケ経由か）は決済方針の確定（法務確認後）まで断定しない。
              成約直後に必ず目に入る位置（開示カード直下）へ置く。キャンセル済みでは出さない。 */}
          {txn.status !== "cancelled" ? (
            <div className="op-card">
              <h2>成約後の進め方</h2>
              <p style={{ fontSize: 15, color: "var(--body)", lineHeight: 1.85, marginTop: 8 }}>
                {/* 運営から支払い方法を案内する機能は無いため約束しない。終了した取引ではチャットで送れない。 */}
                {active ? (
                  <>
                    <strong style={{ color: "var(--navy)" }}>お支払いの方法と時期は、取引画面のチャットでユーザーとご確認ください。</strong>
                    ご不明な点は運営へお問い合わせください。
                  </>
                ) : (
                  "お支払いの方法と時期でご不明な点は、運営へお問い合わせください。"
                )}
              </p>
              {/* 2026-09-26 ボタン化: 2段落目を状態で分ける。completed では依頼ボタンごと引く。 */}
              {active ? (
                <>
                  <p style={{ fontSize: 15, color: "var(--body)", lineHeight: 1.85, marginTop: 8 }}>
                    <strong style={{ color: "var(--navy)" }}>作業完了はユーザーが確定します。</strong>
                    訪問・引き取りが済んだら、下のボタンでユーザーに完了確定を依頼してください（LINEまたはメールでお知らせします）。
                  </p>
                  {/* 2026-09-26 ボタン化: 押せない条件（busy は注記なし・disabled のみ）は completionBlockedNote で示す。
                      確認モーダルは付けない（24時間のクールダウンで連発されないため）。 */}
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ marginTop: 10 }}
                    disabled={completionDisabled}
                    onClick={() => void handleRequestCompletion(txn.id)}
                  >
                    完了確定を依頼する
                  </button>
                  {completionBlockedNote ? (
                    <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 6 }}>{completionBlockedNote}</p>
                  ) : null}
                  {completionError ? (
                    <div className="op-alert error" role="alert" style={{ marginTop: 6 }}>{completionError}</div>
                  ) : null}
                  {completionRequested ? (
                    <p role="status" style={{ fontSize: 15, color: "var(--green)", marginTop: 6 }}>
                      ユーザーに完了確定を依頼しました。
                    </p>
                  ) : null}
                </>
              ) : txn.status === "completed" ? (
                <p style={{ fontSize: 15, color: "var(--body)", lineHeight: 1.85, marginTop: 8 }}>
                  <strong style={{ color: "var(--navy)" }}>作業完了はユーザーが確定済みです。</strong>
                </p>
              ) : null}
            </div>
          ) : null}

          {/* r8-fix-frontend2 H2 是正: キャンセルの理由が相手方に一切届かなかった問題への対応。
              誰が・なぜ・いつキャンセルしたかを表示する。 */}
          {txn.cancellation ? (
            <div className="op-card">
              <p style={{ fontFamily: "var(--head)", fontWeight: 600, color: "var(--navy)" }}>
                キャンセル: {CANCELLED_BY_LABEL[txn.cancellation.cancelled_by]}による
              </p>
              <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 4 }}>
                {formatJstDateTime(txn.cancellation.cancelled_at)}
              </p>
              <p style={{ marginTop: 6, wordBreak: "break-word", overflowWrap: "anywhere" }}>
                {txn.cancellation.reason ? `理由: ${txn.cancellation.reason}` : "理由の記載なし"}
              </p>
            </div>
          ) : null}

          {/* r8-fix-frontend2 M4 是正: 依頼者が運営により利用停止中の場合、業者側には
              従来まったく表示されず（相手が応答しない理由が分からないまま）取引が pending
              で固定されていた。理由を明示する。 */}
          {txn.user_suspended ? (
            <div className="op-alert warn">
              このユーザーは現在利用停止中です。運営にお問い合わせください。返信が来ない場合があります。
            </div>
          ) : null}

          {/* ユーザーとのやり取り導線（チャット・日程調整はチャット画面から行う）。
              「日程調整」を添えるのは pending（訪問日程が未確定）のときだけ。visiting では
              業者チャット側が「訪問日程は確定済みです。変更が必要な場合はメッセージでご相談ください。」
              と出し新しい候補日も提示できないため、日程調整を促す文言は矛盾する。完了済みも同様に
              過去のやり取りを見返す入口として「ユーザーとチャット」だけにする。 */}
          {txn.status !== "cancelled" ? (
            <Link
              href={`/operator/chat/${txn.id}`}
              className="btn btn-primary op-chat-link"
              style={{ display: "inline-flex" }}
            >
              {txn.status === "pending" ? "ユーザーとチャット（日程調整）" : "ユーザーとチャット"}
            </Link>
          ) : null}

          {txn.address ? (
            <div className="decided-card">
              <div className="decided-label">✓ 住所開示済み</div>
              <div style={{ fontFamily: "var(--head)", fontWeight: 600, fontSize: 17, color: "var(--navy)" }}>
                {txn.address.prefecture} {txn.address.city} {txn.address.address_detail ?? ""}
              </div>
              {txn.contact_email ? <p className="listing-meta" style={{ marginTop: 6 }}>ユーザー連絡先: {txn.contact_email}</p> : null}
            </div>
          ) : txn.awaiting_approval ? null : (
            <div className="op-alert warn">住所詳細は表示できません（キャンセル済みの可能性）。</div>
          )}

          {txn.case?.photos?.length ? (
            <div className="op-card">
              <h2>写真</h2>
              <div className="op-photo-grid">
                {txn.case.photos.map((p) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={photoSrc(p.url)} alt="" key={p.id} />
                ))}
              </div>
            </div>
          ) : null}

          {meaningfulCaseSummary(txn.case?.ai_summary) ? (
            <div className="op-card">
              <p className="op-ai-summary">AI要約</p>
              <p>{meaningfulCaseSummary(txn.case?.ai_summary)}</p>
            </div>
          ) : null}

          {/* ===== 減額申請 ===== */}
          <div className="op-card">
            <h2>減額申請</h2>
            {txn.reduction_requests.length > 0 && (
              <ul style={{ listStyle: "none", display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}>
                {txn.reduction_requests.map((r) => (
                  <li key={r.id} style={{ border: "1px solid var(--line)", borderRadius: "var(--radius-s)", padding: "12px 14px" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontFamily: "var(--head)", fontWeight: 600, color: "var(--navy)" }}>
                        {formatYen(r.original_amount)} → {formatYen(r.requested_amount)}
                      </span>
                      <span className={`status-chip ${REDUCTION_CHIP_CLASS[r.status]}`}>{REDUCTION_STATUS_LABEL[r.status]}</span>
                    </div>
                    <p style={{ fontSize: 15, color: "var(--body)", lineHeight: 1.75, marginTop: 6 }}>{r.reason}</p>
                  </li>
                ))}
              </ul>
            )}

            {active && !pendingReduction && reductionNotYetNote ? <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 8, lineHeight: 1.8 }}>{reductionNotYetNote}</p> : null}
            {active && !pendingReduction && !reductionNotYetNote && reductionRemaining !== 0 ? (
              <form onSubmit={openReductionModal} style={{ marginTop: txn.reduction_requests.length > 0 ? 18 : 4 }}>
                <p style={{ fontSize: 15, color: "var(--body-soft)", marginBottom: 14, lineHeight: 1.8 }}>
                  現地確認の結果、物量・状態が想定と異なる場合のみ申請してください。現在の金額:{" "}
                  <strong style={{ color: "var(--navy)" }}>{formatYen(currentAmount)}</strong>
                  <br />
                  {/* r10 M4 是正: 上限に達してから 409 で弾かれるのではなく、事前に残数を示す。
                      r10 H2 是正: count/limit 未取得時は「不明」と表示し、フォームは消さない。 */}
                  申請できる残り回数:{" "}
                  <strong style={{ color: "var(--navy)" }}>
                    {reductionRemaining === null ? "不明" : `${reductionRemaining}回`}
                  </strong>
                  （上限{reductionLimit}回）
                </p>
                <div className="field">
                  <label htmlFor="reductionAmount">
                    減額後の提示額（円） <span className="req">必須</span>
                  </label>
                  <div className="yen-input-wrap">
                    <span className="yen-prefix">¥</span>
                    <input
                      id="reductionAmount"
                      type="number"
                      required
                      min={Math.min(100, Math.max(1, currentAmount - 1))}
                      max={currentAmount - 1}
                      value={requestedAmount}
                      onChange={(e) => {
                        setRequestedAmount(e.target.value);
                        setAmountError(null);
                      }}
                      aria-invalid={amountError ? true : undefined}
                      aria-describedby={amountError ? "reductionAmountError" : undefined}
                    />
                  </div>
                  {amountError ? <p className="field-error" id="reductionAmountError" role="alert">{amountError}</p> : null}
                </div>
                <div className="field">
                  <label htmlFor="reductionReason">
                    理由 <span className="req">必須・10文字以上</span>
                  </label>
                  <textarea
                    id="reductionReason"
                    required
                    minLength={10}
                    rows={3}
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                      setReasonError(null);
                    }}
                    aria-invalid={reasonError ? true : undefined}
                    aria-describedby={reasonError ? "reductionReasonError" : undefined}
                    placeholder="現地確認の結果、想定より家電の破損が多く再販価値が下がるため"
                  />
                  <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 5 }}>ユーザーに表示されます。</p>
                  {reasonError ? <p className="field-error" id="reductionReasonError" role="alert">{reasonError}</p> : null}
                </div>
                <button type="submit" ref={reductionSubmitRef} disabled={busy} className="btn btn-primary">
                  減額を申請する
                </button>
              </form>
            ) : null}
            {pendingReduction ? <div className="op-alert warn" style={{ marginTop: 14, marginBottom: 0 }}>ユーザーの回答待ちの申請があります。</div> : null}
            {/* r10 M4 是正: 上限到達時はフォームを出さず、出せない理由を明示する。 */}
            {active && !pendingReduction && reductionRemaining === 0 ? (
              <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 8, lineHeight: 1.8 }}>
                減額申請は1取引につき{reductionLimit}回までです。上限に達しているため、これ以上申請できません。
                金額の相談が必要な場合はチャットでユーザーとお話しください。
              </p>
            ) : null}
            {!active ? <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 8 }}>この取引では申請できません。</p> : null}
          </div>

          {/* ===== キャンセル ===== */}
          {active && (
            <div className="op-card">
              <h2>キャンセル</h2>
              <p style={{ fontSize: 15, color: "var(--body-soft)", marginTop: 4, marginBottom: 14 }}>
                キャンセルは記録され、運営が確認します。
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={(e) => {
                  modalTriggerRef.current = e.currentTarget;
                  setCancelReason("");
                  setModalError(null);
                  setModal({ kind: "cancel" });
                }}
                className="btn btn-danger-ghost"
              >
                この取引をキャンセルする
              </button>
            </div>
          )}

          {/* ===== レビュー ===== */}
          {txn.status === "completed" && (
            <div className="review-card">
              <h4>ユーザーを評価する</h4>
              {myReview ? (
                <p style={{ marginTop: 10 }}>評価投稿済み（{REVIEW_VERDICT_LABEL[myReview.verdict]}）ありがとうございました。</p>
              ) : (
                <div style={{ marginTop: 10 }}>
                  <ReviewComposer
                    direction="to_user"
                    submitLabel="レビューを投稿"
                    busy={busy}
                    onSubmit={(value) =>
                      act(
                        () =>
                          createReview(
                            { transaction_id: txn.id, verdict: value.verdict, comment: value.comment },
                            token!,
                          ),
                        setReviewError,
                      )
                    }
                  />
                  {reviewError ? (
                    <div className="op-alert error" role="alert" style={{ marginTop: 10 }}>{reviewError}</div>
                  ) : null}
                </div>
              )}
            </div>
          )}

          <Link href="/operator/transactions" style={{ display: "inline-block", marginTop: 8, fontSize: 15, fontWeight: 600, color: "var(--blue)" }}>
            ← 取引一覧へ
          </Link>
        </div>
      </main>

      {/* ===== 減額申請 確認モーダル（B-2: window.confirm を置換） ===== */}
      <div className={`modal-overlay${modal?.kind === "reduction" ? " show" : ""}`}>
        {modal?.kind === "reduction" && (
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="reductionModalTitle">
            <h2 className="modal-title" id="reductionModalTitle">減額を申請しますか？</h2>
            <p className="modal-sub">ユーザーの承認後に金額が確定します。承認されるまでは現在の金額のままです。</p>
            <div className="modal-biz">
              <div>
                <div className="modal-biz-name">{formatYen(currentAmount)} → {formatYen(modal.amount)}</div>
                <div className="modal-biz-amount" style={{ fontSize: 15, fontWeight: 600, color: "var(--body-soft)" }}>{modal.reason}</div>
              </div>
            </div>
            {modalError ? <div className="op-alert error" role="alert">{modalError}</div> : null}
            <div className="modal-actions">
              <button type="button" ref={reductionModalFirstFieldRef} className="btn-modal-cancel" onClick={closeModal} disabled={busy}>
                戻る
              </button>
              <button
                type="button"
                className="btn-modal-confirm"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    await createReduction(txn.id, { requested_amount: modal.amount, reason: modal.reason }, token!);
                    closeModal();
                    setRequestedAmount("");
                    setReason("");
                  }, setModalError)
                }
              >
                申請する
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ===== キャンセル確認モーダル（B-2: window.prompt を置換） ===== */}
      <div className={`modal-overlay${modal?.kind === "cancel" ? " show" : ""}`}>
        {modal?.kind === "cancel" && (
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="cancelModalTitle">
            <h2 className="modal-title" id="cancelModalTitle">本当にキャンセルしますか？</h2>
            <p className="modal-sub">
              <strong>この操作は取り消せません。キャンセル後は同じ取引を再開できません。</strong>
              <br />
              <strong>キャンセルは記録され、運営が確認します。入力した理由はそのままユーザーに表示されます。</strong>
              <br />
              理由を入力してください。
            </p>
            <textarea
              ref={cancelModalFirstFieldRef}
              className="modal-textarea"
              placeholder="キャンセル理由（必須）"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              rows={3}
              aria-describedby="cancelReasonCount"
              aria-invalid={cancelReasonLength.over || undefined}
            />
            <p className="modal-textarea-hint">個人情報や誹謗中傷は記載しないでください</p>
            {/* 上限と数え方は char-count（絵文字などを2文字と数えない。backend の max_length と一致） */}
            <MessageLengthCounter id="cancelReasonCount" text={cancelReason} />
            {modalError ? <div className="op-alert error" role="alert" style={{ marginTop: 10 }}>{modalError}</div> : null}
            <div className="modal-actions">
              <button type="button" className="btn-modal-cancel" onClick={closeModal} disabled={busy}>
                戻る
              </button>
              <button
                type="button"
                className="btn-modal-confirm danger"
                disabled={busy || !cancelReason.trim() || cancelReasonLength.over}
                onClick={() =>
                  act(async () => {
                    await cancelTransaction(txn.id, cancelReason.trim(), token!);
                    closeModal();
                    setCancelReason("");
                  }, setModalError)
                }
              >
                キャンセルする
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

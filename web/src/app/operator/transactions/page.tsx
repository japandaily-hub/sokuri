"use client";

/**
 * 業者: 成約案件の一覧（取引管理の入口）（/operator/transactions）。
 *
 * デザインレビュー B-1 対応: 旧 Tailwind/slate 実装（PageShell/Card/StatusBadge）を廃し、
 * katazuke トークンへ統一。OperatorHeader を追加しナビ不能だった問題も解消。
 */

import "../operator-shared.css";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Spinner } from "@/components/Icon";
import { OperatorHeader } from "@/components/kdz/OperatorHeader";
import { Ic } from "@/components/kdz/Icons";
import { useToken } from "@/components/kdz/Ui";
import { formatJstDate } from "@/lib/datetime";
import { formatPurposeLabel } from "@/lib/case-labels";
import { formatVisitSchedule } from "@/lib/categories";
import {
  LIST_DEFAULT_LIMIT,
  TXN_STATUS_LABEL,
  dedupeById,
  formatYen,
  listTransactions,
  toDisplayMessage,
  type TransactionListItem,
} from "@/lib/katadzuke-api";

/** 取引ステータス → チップ表示のマッピング（operator-shared.css の .status-chip を流用）。 */
function txnChipClass(status: TransactionListItem["status"]): string {
  if (status === "completed") return "bidding";
  if (status === "cancelled") return "done";
  return "negotiating"; // pending / visiting
}

export default function OperatorTransactionsPage() {
  const { token, loading } = useToken();
  const [items, setItems] = useState<TransactionListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // ページング（r6 H-1）: backend が既定100件で切り詰めるため、取得件数が limit と
  // 一致する間は「さらに読み込む」余地があると判断する（総件数は応答に含まれない）。
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 追加読み込みの失敗は、押したボタンのそばに出す。
  const [moreError, setMoreError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    listTransactions(token, { limit: LIST_DEFAULT_LIMIT, offset: 0 })
      .then((res) => {
        setItems(res);
        setHasMore(res.length === LIST_DEFAULT_LIMIT);
      })
      .catch((e) => setError(toDisplayMessage(e, "取得に失敗しました")));
  }, [token]);

  async function loadMore() {
    if (!token || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const res = await listTransactions(token, { limit: LIST_DEFAULT_LIMIT, offset: items?.length ?? 0 });
      setItems((prev) => dedupeById([...(prev ?? []), ...res]));
      setHasMore(res.length === LIST_DEFAULT_LIMIT);
    } catch (e) {
      setMoreError(toDisplayMessage(e, "追加の読み込みに失敗しました"));
    } finally {
      setLoadingMore(false);
    }
  }

  const attentionCount = items?.filter((t) => t.has_pending_reduction).length ?? 0;

  return (
    <div className="cases-page">
      <OperatorHeader active="transactions" hasAttention={attentionCount > 0} />
      <main id="main">
        <div className="op-wrap">
          <div className="op-head">
            <div>
              <h1>取引一覧</h1>
              <p>成約した取引の進行状況です。</p>
            </div>
            <Link href="/operator/cases" className="btn btn-ghost">
              案件一覧へ
              <Ic name="arrow" />
            </Link>
          </div>

          {error ? <div className="op-alert error" role="alert">{error}</div> : null}

          {loading || (!items && !error) ? (
            <div style={{ display: "flex", justifyContent: "center", padding: "60px 0" }}>
              <Spinner className="h-6 w-6 text-brand-600" />
            </div>
          ) : items && items.length === 0 ? (
            <div className="empty-state">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 7h16M4 12h16M4 17h10" />
              </svg>
              <h3>成約した取引はまだありません</h3>
              <p>案件一覧から入札すると、成約後にここへ表示されます。</p>
            </div>
          ) : (
            <div className="txn-list">
              {items?.map((t) => (
                <Link href={`/operator/transactions/${t.id}`} className="txn-row" key={t.id}>
                  <div className="txn-row-info">
                    <div className="txn-row-title">{formatPurposeLabel(t.purpose)}</div>
                    <div className="txn-row-meta">
                      {t.prefecture} {t.city} ・ 成約額 {formatYen(t.initial_amount)}
                      {t.final_amount != null && t.final_amount !== t.initial_amount
                        ? ` → 確定 ${formatYen(t.final_amount)}`
                        : ""}
                      ・ {formatJstDate(t.created_at)}
                    </div>
                    {/* r10 H1 是正: 訪問確定日がチャットのスクロールバックにしか無く一覧から追えなかった。
                        r10 対応: 一覧の TransactionListItem に visit_time_slot が加わったため時間帯も併記する。 */}
                    <div className="txn-row-meta">
                      訪問日 {t.visit_date ? formatVisitSchedule(t.visit_date, t.visit_time_slot) : "未確定"}
                    </div>
                  </div>
                  <div className="txn-row-right">
                    {t.unread_count > 0 ? (
                      <span className="status-chip unread">未読{t.unread_count}</span>
                    ) : null}
                    {t.has_pending_reduction ? <span className="status-chip warn">減額申請中</span> : null}
                    {/* r8-fix-frontend2 M4 是正: 依頼者が利用停止中の取引を一覧からも判別できるようにする。 */}
                    {t.user_suspended ? (
                      <span
                        className="status-chip warn"
                        title="このユーザーは現在利用停止中です"
                        aria-label="このユーザーは現在利用停止中です"
                      >
                        ユーザー停止中
                      </span>
                    ) : null}
                    <span className={`status-chip ${txnChipClass(t.status)}`}>{TXN_STATUS_LABEL[t.status]}</span>
                    <Ic name="arrow" style={{ color: "var(--body-soft)", width: 16, height: 16 }} />
                  </div>
                </Link>
              ))}
            </div>
          )}

          {hasMore ? (
            <div style={{ display: "flex", justifyContent: "center", padding: "16px 0" }}>
              <button type="button" className="btn btn-ghost" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? "読み込み中…" : "さらに読み込む"}
              </button>
            </div>
          ) : null}
          {moreError ? <div className="op-alert error" role="alert">{moreError}</div> : null}
        </div>
      </main>
    </div>
  );
}

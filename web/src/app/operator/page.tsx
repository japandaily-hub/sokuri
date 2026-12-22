"use client";

/**
 * 業者ダッシュボード（/operator）。
 * デザイン正典: docs/design_handoff_katazuke/業者ダッシュボード.html をピクセル忠実に再現。
 * /operator は SiteChrome の BARE_PREFIXES 対象で共通クロムが付かないため、
 * ページ自身が業者向けヘッダー（ロゴ + 業者ナビ + 業者名/通知/ログアウト）と
 * フッターを描く。
 *
 * クライアント化の理由（純表示では不可）:
 *  - タブ切替（案件一覧 / 入札中 / 交渉中 / 成約済み）
 *  - 入札フォーム入力 → 確認モーダル → 確定で API 呼び出し
 *  - 入札成功トースト
 *  - 絞り込みセレクトの状態保持
 *
 * バックエンド配線: 案件一覧は listOpenCases()、成約済み/交渉中は listTransactions()
 * （既存 /operator/cases ・ /operator/transactions と同じ実装済み関数を再利用）。
 * KPI サマリーは上記2つのレスポンスからフロント側で集計する（専用APIは無い）。
 * 「交渉中」= transactions のうち status が pending（訪問日調整中）または
 * visiting（訪問予定）のもの。チャット本文の一覧表示は未実装のため、
 * neg タブでは done タブと同じカード実装を流用して該当取引を一覧表示する
 * （2026-07-03 実カウント化）。
 */

import "./dashboard.css";

import Link from "next/link";
import { useSession } from "next-auth/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ic, type IcName } from "@/components/kdz/Icons";
import { OperatorHeader } from "@/components/kdz/OperatorHeader";
import { ApprovalPendingNotice } from "@/components/kdz/ApprovalPendingNotice";
import { Spinner } from "@/components/Icon";
import { useToken } from "@/components/kdz/Ui";
import {
  KdzApiError,
  LIST_DEFAULT_LIMIT,
  OPERATOR_CASE_VIEW_STATUSES,
  TXN_STATUS_LABEL,
  createBid,
  dedupeById,
  formatYen,
  getOperatorProfile,
  listOpenCases,
  listTransactions,
  photoSrc,
  toDisplayMessage,
  type CaseMasked,
  type TransactionListItem,
} from "@/lib/katadzuke-api";
import { formatJstDate, jstYearMonthKey } from "@/lib/datetime";
import { caseItemsLabel, formatPurposeLabel } from "@/lib/case-labels";
import { BID_MAX, BID_MIN, BID_RANGE_HINT, BID_STEP, formatYenReading, topBidderLabel } from "@/lib/bid-input";
import { resolveListViewState } from "@/lib/list-state";
import { listCountText } from "@/lib/list-count";

/* ============================================================
   表示ユーティリティ
   ============================================================ */

/** カテゴリ名 → スプライトアイコン（写真プレースホルダ用の近似） */
const CAT_ICON: Record<string, IcName> = {
  "家電・PC": "sun",
  "ブランド品": "bag",
  "時計": "clock",
  "カメラ": "camera",
  "家具": "sofa",
  "衣類・靴": "tag",
  "ゲーム": "box",
  "音楽": "spark",
  "スポーツ": "trend",
  "本・メディア": "crop",
};
const catIcon = (name: string): IcName => CAT_ICON[name] ?? "box";

const yen = (n: number) => n.toLocaleString("ja-JP");

/* ============================================================
   状態変化トラッキング（localStorage・サーバー保存なし）
   「何が動いたか分からない」不安の解消のため、案件一覧・入札中・交渉中で
   前回セッション以降に変化した項目を検出して上位表示 + ドット表示する。
   backend に updated_at 等の差分検知用フィールドが無い（案件の入札状況は
   他社の Bid 追加であり Case 行自体は更新されないため case.updated_at でも
   検知できない）ため、フロント側で直近の主要フィールドをスナップショットし
   前回値との差分を「変化あり」とみなす設計にした。
   ============================================================ */
const LOT_SNAPSHOT_KEY = "kdz_operator_lot_snapshot_v1";
const TXN_SNAPSHOT_KEY = "kdz_operator_txn_snapshot_v1";
const DENSITY_STORAGE_KEY = "kdz_operator_lot_density_v1";

/**
 * 状態変化スナップショットのキーはセッションのメールアドレスでスコープする
 * （セキュリティレビュー指摘対応: 共有端末で業者アカウントを切り替えた場合に、
 * 前アカウントの入札状況・取引状況が新しいログインユーザーの画面に残留・
 * 混在するのを防ぐ）。密度切替（表示の好み）は機密情報を含まないため対象外。
 */
function lotSnapshotKey(userKey: string): string {
  return `${LOT_SNAPSHOT_KEY}:${userKey}`;
}
function txnSnapshotKey(userKey: string): string {
  return `${TXN_SNAPSHOT_KEY}:${userKey}`;
}

type LotSnapshot = Record<
  string,
  { bidCount: number; topBidAmount: number | null; status: LotStatus }
>;
type TxnSnapshot = Record<
  string,
  { status: string; unreadCount: number; finalAmount: number | null; visitDate: string | null }
>;

/** localStorage 読み込み（プライベートモード等の例外・SSR を安全に無視する）。 */
function readJson<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
/** localStorage 書き込み（保存に失敗しても表示自体は継続させる）。 */
function writeJson(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 保存不可（プライベートモード・容量超過等）でも致命的にしない
  }
}

/** 変化があったID を先頭に寄せる安定ソート（それ以外は元の順序を保つ）。 */
function sortByChanged<T extends { id: string }>(items: T[], changed: Set<string>): T[] {
  if (changed.size === 0) return items;
  return [...items].sort((a, b) => Number(changed.has(b.id)) - Number(changed.has(a.id)));
}

type LotDensity = "cozy" | "compact";

/**
 * 自社入札の状態（selected=落札）のみを表示する。他社の最高額との比較（自社が
 * 最高額かどうか）は topBidAmount/isTopBidder（匿名開示・2026-09-07 方針転換）で
 * 別途 LotCard 内に表示する。
 */
type LotStatus = "none" | "bid" | "won";

/** CaseMasked をカード表示用の形にフロント側でマッピングしたもの。 */
type Lot = {
  id: string;
  area: string;
  purpose: string;
  count: number;
  myBid: number | null;
  bidCount: number;
  status: LotStatus;
  photoUrl: string | null;
  /** 品目の要約（例:「ソファ、テーブル ほか1点」）。無ければ案件IDの先頭8桁で代替。 */
  itemsLabel: string;
  /** 他社を含む最高額（匿名開示・2026-09-07 方針転換）。backend 未対応の間は undefined。 */
  topBidAmount?: number | null;
  /** 自社入札があり、それが最高額なら true。backend 未対応の間は undefined。 */
  isTopBidder?: boolean | null;
  isTiedForTop?: boolean | null;
};

function toLot(c: CaseMasked): Lot {
  const myBidAmount = c.my_bid?.amount ?? null;
  const status: LotStatus = c.my_bid?.status === "selected" ? "won" : myBidAmount != null ? "bid" : "none";
  return {
    id: c.id,
    area: `${c.prefecture} ${c.city}`,
    purpose: c.purpose,
    count: c.photos.length,
    myBid: myBidAmount,
    bidCount: c.bid_count,
    status,
    photoUrl: c.photos[0]?.url ?? null,
    itemsLabel: caseItemsLabel(c) ?? c.id.slice(0, 8),
    topBidAmount: c.top_bid_amount,
    isTopBidder: c.is_top_bidder,
    isTiedForTop: c.is_tied_for_top,
  };
}

type TabKey = "lots" | "bids" | "neg" | "done";

/* ============================================================
   案件カード
   ============================================================ */

function LotCard({
  lot,
  busy,
  canBid,
  statusLoading,
  changed,
  onBid,
}: {
  lot: Lot;
  busy: boolean;
  /** 業者の承認状態（vendor_status === "active"）。false の間は入札フォームを出さない。 */
  canBid: boolean;
  /** vendor_status 取得中（フォームのチラつき防止）。 */
  statusLoading: boolean;
  /** 前回セッション以降に入札状況・落札状態が変化したか（交渉中・入札中タブの上位表示と対にした軽量インジケータ）。 */
  changed: boolean;
  onBid: (lotId: string, value: number) => void;
}) {
  const [draft, setDraft] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  // 承認前の業者は案件写真が403になりうる（決定1）。壊れた画像アイコンを出さず空表示にする。
  const [photoErr, setPhotoErr] = useState(false);

  const statusTag = lot.status === "won" ? <span className="lot-tag green">成約</span> : null;

  return (
    <div className={`lot-card${lot.status === "won" ? " winning" : ""}`}>
      <div className="lot-card-inner">
        {/* 写真グリッド（実アセット未投入 or 1枚のみの場合はカテゴリアイコンでフォールバック） */}
        <div className="lot-photos">
          {lot.photoUrl && !photoErr ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={photoSrc(lot.photoUrl)}
              alt=""
              className="lot-photo"
              style={{ gridRow: "1 / 3", objectFit: "cover", width: "100%", height: "100%" }}
              onError={() => setPhotoErr(true)}
            />
          ) : (
            <div className="lot-photo" style={{ gridRow: "1 / 3" }}>
              <div className="imgph">
                <Ic name={catIcon(lot.purpose)} />
                <small>{formatPurposeLabel(lot.purpose)}</small>
              </div>
            </div>
          )}
          <div className="lot-photo lot-photo-more">
            <span>{lot.count}</span>
            <small>枚</small>
          </div>
        </div>

        {/* 案件情報 */}
        <div className="lot-info">
          <div className="lot-info-top">
            {changed ? (
              <span className="lot-changed-indicator" title="状態が更新されました">
                <span className="live-dot" aria-hidden="true" />
                <span className="sr-only">状態が更新されました</span>
              </span>
            ) : null}
            <span className="lot-id lot-items" title={`案件ID ${lot.id.slice(0, 8)}`}>{lot.itemsLabel}</span>
            {statusTag}
          </div>
          <div className="lot-items-row">
            <span className="lot-item-chip">{formatPurposeLabel(lot.purpose)}</span>
          </div>
          <div className="lot-meta">
            <span className="lot-meta-item">
              <Ic name="pin" />
              {lot.area}
            </span>
            <span className="lot-meta-item">
              <strong>{lot.bidCount}</strong>社が入札中
            </span>
          </div>
          {lot.topBidAmount != null ? (
            <div className="lot-meta" style={{ marginTop: 4 }}>
              <span className={`status-chip ${lot.isTopBidder ? "live" : "negotiating"}`}>
                最高額 ¥{yen(lot.topBidAmount)}
                {lot.myBid && topBidderLabel(lot.isTopBidder, lot.bidCount, lot.isTiedForTop) ? `・${topBidderLabel(lot.isTopBidder, lot.bidCount, lot.isTiedForTop)}` : ""}
              </span>
            </div>
          ) : lot.topBidAmount === null && lot.bidCount === 0 ? (
            <div className="lot-meta" style={{ marginTop: 4 }}>
              <span className="status-chip done">入札なし</span>
            </div>
          ) : null}
        </div>

        {/* 入札エリア（他社の入札額は匿名で開示。社名・コメントは非開示） */}
        <div className="lot-bid-area">
          {lot.myBid ? (
            <div className="my-bid-row">
              自社入札 <strong>¥{yen(lot.myBid)}</strong>
            </div>
          ) : null}
          {lot.myBid ? (
            // 金額の引き上げは案件詳細の専用フォームでのみ行う（一覧では現在額の案内とリンクのみ）。
            <div className="bid-form">
              <p className="bid-hint">
                入札済み（¥{yen(lot.myBid)}）。案件詳細から金額を引き上げられます
              </p>
              <Link href={`/operator/cases/${lot.id}`} className="btn btn-ghost btn-block" style={{ marginTop: 8 }}>
                案件詳細へ
              </Link>
            </div>
          ) : statusLoading ? null : !canBid ? (
            <div className="bid-form">
              <p className="bid-hint">審査完了後に入札できます。</p>
            </div>
          ) : (
            <div className="bid-form">
              <div className="yen-input-wrap">
                <span className="yen-prefix">¥</span>
                <input
                  type="number"
                  placeholder="金額を入力"
                  min={BID_MIN}
                  max={BID_MAX}
                  step={BID_STEP}
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                  aria-label={`${lot.itemsLabel} の入札金額`}
                />
              </div>
              <button
                type="button"
                className="bid-submit"
                disabled={busy}
                onClick={() => {
                  const val = parseInt(draft, 10);
                  if (!draft || Number.isNaN(val) || val < BID_MIN || val > BID_MAX || val % BID_STEP !== 0) {
                    setValidationError(BID_RANGE_HINT);
                    return;
                  }
                  setValidationError(null);
                  onBid(lot.id, val);
                }}
              >
                {busy ? "送信中…" : "入札する"}
              </button>
              <p className="bid-hint" style={validationError ? { color: "var(--danger)" } : undefined}>
                {validationError ?? (
                  <>
                    他社の入札額は匿名で表示されます（社名・コメントは非開示）
                    <br />
                    <span style={{ fontSize: "15px" }}>{BID_RANGE_HINT}</span>
                  </>
                )}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ============================================================
   案件カード（簡易表示・密度切替）
   多件表示時のスキャナビリティ向上のため、写真グリッド・入札フォームを含む
   フルカード（LotCard）の代わりに、最高額・自社の入札状況を1行で視認できる
   簡易行として表示する。入札そのものは案件詳細ページに委ねる。
   ============================================================ */
function LotCompactRow({ lot, changed }: { lot: Lot; changed: boolean }) {
  const [photoErr, setPhotoErr] = useState(false);
  return (
    <Link
      href={`/operator/cases/${lot.id}`}
      className={`lot-compact-row${lot.status === "won" ? " winning" : ""}`}
    >
      <div className="lot-compact-thumb">
        {lot.photoUrl && !photoErr ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={photoSrc(lot.photoUrl)} alt="" onError={() => setPhotoErr(true)} />
        ) : (
          <Ic name={catIcon(lot.purpose)} />
        )}
      </div>
      <div className="lot-compact-main">
        <div className="lot-compact-title">
          {changed ? (
            <span className="lot-changed-indicator" title="状態が更新されました">
              <span className="live-dot" aria-hidden="true" />
              <span className="sr-only">状態が更新されました</span>
            </span>
          ) : null}
          <span className="lot-compact-items">{lot.itemsLabel}</span>
          {lot.status === "won" ? <span className="lot-tag green">成約</span> : null}
        </div>
        <div className="lot-compact-meta">
          <span>
            <Ic name="pin" />
            {lot.area}
          </span>
          <span>{formatPurposeLabel(lot.purpose)}</span>
          <span>
            <strong>{lot.bidCount}</strong>社が入札中
          </span>
        </div>
      </div>
      <div className="lot-compact-figures">
        {lot.topBidAmount != null ? (
          <span className={`status-chip ${lot.isTopBidder ? "live" : "negotiating"}`}>
            最高額 ¥{yen(lot.topBidAmount)}
          </span>
        ) : lot.topBidAmount === null && lot.bidCount === 0 ? (
          <span className="status-chip done">入札なし</span>
        ) : null}
        {lot.myBid ? (
          <span className="lot-compact-mybid">
            自社 <strong>¥{yen(lot.myBid)}</strong>
            {topBidderLabel(lot.isTopBidder, lot.bidCount, lot.isTiedForTop) ? `・${topBidderLabel(lot.isTopBidder, lot.bidCount, lot.isTiedForTop)}` : ""}
          </span>
        ) : null}
      </div>
    </Link>
  );
}

/** カード表示 / 簡易表示の切替（localStorage に好みを保存するのみ・サーバー保存なし）。 */
function DensityToggle({
  density,
  onChange,
}: {
  density: LotDensity;
  onChange: (next: LotDensity) => void;
}) {
  return (
    <div className="density-toggle" role="group" aria-label="案件の表示形式">
      <button
        type="button"
        className={`density-btn${density === "cozy" ? " active" : ""}`}
        aria-pressed={density === "cozy"}
        onClick={() => onChange("cozy")}
      >
        カード表示
      </button>
      <button
        type="button"
        className={`density-btn${density === "compact" ? " active" : ""}`}
        aria-pressed={density === "compact"}
        onClick={() => onChange("compact")}
      >
        簡易表示
      </button>
    </div>
  );
}

/** 一覧を読み込めなかったときの表示。「0件」とは言わず、再読み込みを出す。 */
function LoadFailed({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      <p>通信の状態をご確認のうえ、もう一度お試しください。</p>
      <button type="button" className="btn btn-ghost" onClick={onRetry}>
        再読み込み
      </button>
    </div>
  );
}

/** 一覧を読み込み中の表示。 */
function TabLoading() {
  return (
    <div className="flex justify-center py-10" role="status" aria-label="読み込み中">
      <Spinner className="h-6 w-6 text-brand-600" />
    </div>
  );
}

/* ============================================================
   ページ本体
   ============================================================ */

export default function OperatorDashboardPage() {
  const { token, loading } = useToken();
  const { data: session } = useSession();
  const companyName = session?.user?.name ?? "";
  // セッションのメールアドレスが解決するまでは null（初回クライアント描画では
  // SessionProvider がまだ /api/auth/session を取得中で undefined になり得るため、
  // 下記スナップショット初期化はこれが解決してから行う＝早すぎる初期化で
  // 別アカウント用のキーに固定されてしまう事故を避ける）。
  const userKey = session?.user?.email ?? null;
  const [activeTab, setActiveTab] = useState<TabKey>("lots");

  const [cases, setCases] = useState<CaseMasked[] | null>(null);
  const [transactions, setTransactions] = useState<TransactionListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 取得の失敗は「0件」と区別する。追加読み込みの失敗は押したボタンのそばに出す。
  const [casesFailed, setCasesFailed] = useState(false);
  const [txnsFailed, setTxnsFailed] = useState(false);
  const [moreError, setMoreError] = useState<{ kind: "cases" | "neg" | "done"; message: string } | null>(null);
  const [vendorStatus, setVendorStatus] = useState<string | null>(null);
  const [hasLicense, setHasLicense] = useState<boolean | null>(null);
  // 403 approval_required を受けたら、profile 取得の成否に関わらず案内を出す（r12 M-3）。
  const [approvalRequired, setApprovalRequired] = useState(false);
  // ページング（r6 H-1）: backend が既定100件で切り詰めるため、取得件数が limit と
  // 一致する間は「さらに読み込む」余地があると判断する（総件数は応答に含まれない）。
  const [hasMoreCases, setHasMoreCases] = useState(false);
  // 取引データの生プールに、まだ取得していない件数が残っているかどうか（交渉中・成約済み
  // 両タブに共通の下限。個々のタブの表示件数が増えるとは限らない＝下記 loadMoreTxns 参照）。
  const [hasMoreTxns, setHasMoreTxns] = useState(false);
  const [loadingMoreCases, setLoadingMoreCases] = useState(false);
  // 「交渉中」「成約済み」タブは同じ transactions 配列をフィルタして表示しているため、
  // 追加取得したページが相手ステータスの取引ばかりだと片方のタブだけ「押しても増えない」
  // ように見えていた（r6-verify N2）。ローディング状態はタブごとに分離し、loadMoreTxns 側で
  // 押したタブに該当する取引が最低1件増えるか生データが尽きるまで自動で追いページする。
  const [loadingMoreNegTxns, setLoadingMoreNegTxns] = useState(false);
  const [loadingMoreDoneTxns, setLoadingMoreDoneTxns] = useState(false);

  // 入札確認モーダル
  const [modalLotId, setModalLotId] = useState<string | null>(null);
  const [modalAmount, setModalAmount] = useState<number>(0);
  const [bidBusy, setBidBusy] = useState(false);
  const [bidError, setBidError] = useState<string | null>(null);
  // R3-05: 入札確認モーダルを Esc で閉じる（案件詳細の引き上げモーダルと挙動をそろえる）。
  // 送信中は閉じない（閉じると失敗の表示先が無くなる）。
  useEffect(() => {
    if (!modalLotId) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !bidBusy) setModalLotId(null);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [modalLotId, bidBusy]);

  // トースト
  const [toast, setToast] = useState<string | null>(null);

  function showToast(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast(null), 3000);
  }

  // ---------------------------------------------------------------------
  // 密度切替（案件カード / 簡易表示）。好みは localStorage にのみ保存する。
  // ---------------------------------------------------------------------
  const [density, setDensity] = useState<LotDensity>("cozy");
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(DENSITY_STORAGE_KEY);
      if (saved === "compact" || saved === "cozy") setDensity(saved);
    } catch {
      // プライベートモード等で読めなくても既定表示のまま続行する
    }
  }, []);
  function updateDensity(next: LotDensity) {
    setDensity(next);
    try {
      window.localStorage.setItem(DENSITY_STORAGE_KEY, next);
    } catch {
      // 保存できなくても表示切替自体は継続する
    }
  }

  // ---------------------------------------------------------------------
  // 状態変化トラッキング（「何が動いたか分からない」不安の解消）。
  // 前回セッション終了時点のスナップショット（localStorage）を固定の基準値として
  // 保持し、現在値との差分を「変化あり」とみなす。基準値自体は今回セッション中
  // 書き換えない（同一セッション内での自分の操作による再取得のたびに変化判定が
  // 変わってしまうのを防ぐため）。
  // ---------------------------------------------------------------------
  const lotBaselineRef = useRef<LotSnapshot | null>(null);
  if (lotBaselineRef.current === null && userKey) {
    lotBaselineRef.current = readJson<LotSnapshot>(lotSnapshotKey(userKey)) ?? {};
  }
  const txnBaselineRef = useRef<TxnSnapshot | null>(null);
  if (txnBaselineRef.current === null && userKey) {
    txnBaselineRef.current = readJson<TxnSnapshot>(txnSnapshotKey(userKey)) ?? {};
  }
  const [changedLotIds, setChangedLotIds] = useState<Set<string>>(new Set());
  const [changedTxnIds, setChangedTxnIds] = useState<Set<string>>(new Set());

  const reload = useCallback(async () => {
    if (!token) return;
    setError(null);
    setMoreError(null);
    setCasesFailed(false);
    setTxnsFailed(false);
    try {
      const res = await listOpenCases(token, { limit: LIST_DEFAULT_LIMIT, offset: 0 });
      setCases(res);
      setHasMoreCases(res.length === LIST_DEFAULT_LIMIT);
    } catch (e) {
      // 審査中（pending/rejected）業者への 403 は ApprovalPendingNotice（vendorStatus 由来）が
      // 既に案内しているため、重複する赤いエラー文言は出さない。「空の一覧」として扱い、
      // isLoading（!cases && !error で判定）が無限スピナーのまま止まらない事態を避ける。
      if (e instanceof KdzApiError && e.code === "approval_required") {
        setCases([]);
        setApprovalRequired(true);
      } else {
        setCasesFailed(true);
        setError(toDisplayMessage(e, "案件の取得に失敗しました"));
      }
    }
    try {
      const res = await listTransactions(token, { limit: LIST_DEFAULT_LIMIT, offset: 0 });
      setTransactions(res);
      setHasMoreTxns(res.length === LIST_DEFAULT_LIMIT);
    } catch (e) {
      setTxnsFailed(true);
      setError((prev) => prev ?? toDisplayMessage(e, "取引の取得に失敗しました"));
    }
  }, [token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function loadMoreCases() {
    if (!token || loadingMoreCases) return;
    setLoadingMoreCases(true);
    setMoreError(null);
    try {
      const res = await listOpenCases(token, { limit: LIST_DEFAULT_LIMIT, offset: cases?.length ?? 0 });
      setCases((prev) => dedupeById([...(prev ?? []), ...res]));
      setHasMoreCases(res.length === LIST_DEFAULT_LIMIT);
    } catch (e) {
      setMoreError({ kind: "cases", message: toDisplayMessage(e, "追加の読み込みに失敗しました") });
    } finally {
      setLoadingMoreCases(false);
    }
  }

  /** 「交渉中」「成約済み」タブ用の判定（負荷上限つきの自動追いページで使う）。 */
  const TXN_KIND_MATCH: Record<"neg" | "done", (t: TransactionListItem) => boolean> = {
    neg: (t) => t.status === "pending" || t.status === "visiting",
    done: (t) => t.status === "completed",
  };
  /** 1回の「さらに読み込む」操作で追いページする上限（生データ500件相当・r6-verify N2）。 */
  const MAX_AUTO_PAGES = 5;

  async function loadMoreTxns(kind: "neg" | "done") {
    const isBusy = kind === "neg" ? loadingMoreNegTxns : loadingMoreDoneTxns;
    if (!token || isBusy) return;
    const setBusy = kind === "neg" ? setLoadingMoreNegTxns : setLoadingMoreDoneTxns;
    const matches = TXN_KIND_MATCH[kind];
    setBusy(true);
    setMoreError(null);
    try {
      let offset = transactions?.length ?? 0;
      let gotMatch = false;
      let more = true;
      // 押したタブに該当する取引が1件も増えないまま「増えない」ように見えるのを防ぐため、
      // 該当タブに一致する取引が増えるか生データが尽きるまで自動で追いページする。
      for (let i = 0; i < MAX_AUTO_PAGES && more && !gotMatch; i++) {
        const res = await listTransactions(token, { limit: LIST_DEFAULT_LIMIT, offset });
        offset += res.length;
        if (res.some(matches)) gotMatch = true;
        setTransactions((prev) => dedupeById([...(prev ?? []), ...res]));
        more = res.length === LIST_DEFAULT_LIMIT;
      }
      setHasMoreTxns(more);
    } catch (e) {
      setMoreError({ kind, message: toDisplayMessage(e, "追加の読み込みに失敗しました") });
    } finally {
      setBusy(false);
    }
  }

  // 承認状態（vendor_status）を取得して審査中バナー・入札フォームの出し分けに使う。
  // listOpenCases は審査待ちの業者にも200を返すため、403検知では判定できない
  // （/operator/cases/[id] と同じパターンに統一）。
  useEffect(() => {
    if (!token) return;
    getOperatorProfile(token)
      .then((p) => {
        setVendorStatus(p.vendor_status);
        setHasLicense(p.license_image_uploaded_at != null);
      })
      .catch(() => setVendorStatus("unknown"));
  }, [token]);

  const statusLoading = vendorStatus === null;
  // limited は閲覧可（backend OPERATOR_CASE_VIEW_STATUSES と対称、r12 M-1）。
  // 403 approval_required を受けている場合は profile 取得の成否に関わらず案内を出す（r12 M-3）。
  const awaitingApproval =
    approvalRequired ||
    (!statusLoading && vendorStatus !== "unknown" && !OPERATOR_CASE_VIEW_STATUSES.includes(vendorStatus));
  const canBid = !statusLoading && (vendorStatus === "active" || vendorStatus === "unknown");

  const lots = useMemo(() => (cases ?? []).map(toLot), [cases]);
  const biddingLots = lots.filter((l) => l.myBid != null);
  const doneTxns = useMemo(
    () => (transactions ?? []).filter((t) => t.status === "completed"),
    [transactions],
  );
  /** 「交渉中」= 訪問日調整中（pending）または訪問予定（visiting）の取引。 */
  const negotiatingTxns = useMemo(
    () => (transactions ?? []).filter((t) => t.status === "pending" || t.status === "visiting"),
    [transactions],
  );

  // 入札状況（入札件数・最高額・落札状態）が前回セッション以降に変化した案件を検出する。
  // Case 行自体は他社の入札追加では更新されない（Bid は別テーブル）ため、案件一覧・
  // 入札中タブに限らずフロント側スナップショットで判定する。
  useEffect(() => {
    if (!cases || !userKey) return;
    const baseline = lotBaselineRef.current ?? {};
    const next: LotSnapshot = { ...baseline };
    const changed = new Set<string>();
    for (const lot of lots) {
      const before = baseline[lot.id];
      if (
        before &&
        (before.bidCount !== lot.bidCount ||
          before.topBidAmount !== (lot.topBidAmount ?? null) ||
          before.status !== lot.status)
      ) {
        changed.add(lot.id);
      }
      next[lot.id] = { bidCount: lot.bidCount, topBidAmount: lot.topBidAmount ?? null, status: lot.status };
    }
    writeJson(lotSnapshotKey(userKey), next);
    setChangedLotIds(changed);
  }, [cases, lots, userKey]);

  // 交渉中の取引について、ステータス・未読メッセージ数・確定額・訪問日のいずれかが
  // 前回セッション以降に変化していれば「新着」とみなす（依頼者からの新着メッセージ・
  // 訪問日確定・減額対応後の確定額変更などを包括的に検知する）。
  useEffect(() => {
    if (!transactions || !userKey) return;
    const baseline = txnBaselineRef.current ?? {};
    const next: TxnSnapshot = { ...baseline };
    const changed = new Set<string>();
    for (const t of transactions) {
      const before = baseline[t.id];
      const sig = {
        status: t.status,
        unreadCount: t.unread_count,
        finalAmount: t.final_amount,
        visitDate: t.visit_date,
      };
      const isDifferent =
        !!before &&
        (before.status !== sig.status ||
          before.unreadCount !== sig.unreadCount ||
          before.finalAmount !== sig.finalAmount ||
          before.visitDate !== sig.visitDate);
      // 未読メッセージがある場合は、前回スナップショットが無い（初回訪問）場合でも
      // 「新着」として案内してよい（unread_count 自体が既に「未読」という事実のため）。
      if (isDifferent || (!before && sig.unreadCount > 0)) {
        changed.add(t.id);
      }
      next[t.id] = sig;
    }
    writeJson(txnSnapshotKey(userKey), next);
    setChangedTxnIds(changed);
  }, [transactions, userKey]);

  /** 「入札中」タブ: 変化があった案件をリスト上位に寄せる。 */
  const sortedBiddingLots = sortByChanged(biddingLots, changedLotIds);
  /** 「交渉中」タブ: 同上。 */
  const sortedNegotiatingTxns = sortByChanged(negotiatingTxns, changedTxnIds);

  const now = new Date();
  /**
   * 今月の落札件数 = 今月成約した取引のうちキャンセル以外（pending/visiting/completed）。
   * r10 M2 是正: 旧実装は pending（訪問日調整中）を除外していたため、落札直後の取引が
   * すべて pending である新規業者に「0件」と表示され、同じ取引を数えている「交渉中」カードと
   * 同一画面内で矛盾していた。金額は completed のみ合計する（確定額が出るのは完了時のため）。
   */
  const thisMonthActive = useMemo(
    () =>
      (transactions ?? []).filter((t) => {
        if (t.status === "cancelled") return false;
        // 「今月」は日本時間の月境界で数える（端末の時刻帯に依らない。QA L2）。
        return jstYearMonthKey(t.created_at) === jstYearMonthKey(now);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [transactions],
  );
  const thisMonthDoneCount = useMemo(
    () => thisMonthActive.filter((t) => t.status === "completed").length,
    [thisMonthActive],
  );
  const thisMonthAmount = useMemo(
    () =>
      thisMonthActive
        .filter((t) => t.status === "completed")
        .reduce((sum, t) => sum + (t.final_amount ?? t.initial_amount), 0),
    [thisMonthActive],
  );

  function requestBid(lotId: string, value: number) {
    if (Number.isNaN(value)) {
      showToast("入札金額を入力してください（1,000円以上）");
      return;
    }
    setBidError(null);
    setModalLotId(lotId);
    setModalAmount(value);
  }

  async function confirmBid() {
    const lotId = modalLotId;
    const val = modalAmount;
    if (!lotId || !val || !token || bidBusy) return;
    setBidBusy(true);
    setBidError(null);
    try {
      await createBid(lotId, { amount: val }, token);
      setModalLotId(null);
      await reload();
      showToast(`¥${yen(val)} で入札しました`);
    } catch (e) {
      // モーダルは閉じず、中にエラーを出す（成功と同じトーストだと失敗に気づけない）。
      setBidError(toDisplayMessage(e, "入札に失敗しました"));
      // 409（他社落札・依頼者の出品取り下げ等）の場合、一覧に古い案件状態が残ったままだと
      // 同じ入力での再送信を誘発する。案件・取引一覧を再取得し、状態（成約済み/取り下げ済み/
      // 自分の入札有無）を最新化してカードの表示を更新する。
      if (e instanceof KdzApiError && e.status === 409) {
        await reload();
      }
    } finally {
      setBidBusy(false);
    }
  }

  // 一度でも取れた一覧は、再取得に失敗しても表示し続ける（失敗は上部の文言で知らせる）。
  const casesState = resolveListViewState({ failed: casesFailed && cases === null, items: cases });
  const txnsState = resolveListViewState({ failed: txnsFailed && transactions === null, items: transactions });
  const txnsReady = txnsState === "empty" || txnsState === "list";
  const retry = () => void reload();

  const TABS: { key: TabKey; icon: IcName; label: string; badge: string; gray?: boolean }[] = [
    { key: "lots", icon: "menu", label: "案件一覧", badge: listCountText(casesState, lots.length) },
    { key: "bids", icon: "trend", label: "入札中", badge: listCountText(casesState, biddingLots.length) },
    { key: "neg", icon: "chat", label: "交渉中", badge: listCountText(txnsState, negotiatingTxns.length) },
    { key: "done", icon: "check", label: "成約済み", badge: listCountText(txnsState, doneTxns.length), gray: true },
  ];

    const isLoading = loading || (!cases && !error);

  return (
    <div className="op-dash">
      {/* ---------- ヘッダー（業者共通・OperatorHeader） ----------
          デザインレビュー B-4/B-5 対応: 通知ベルが /notifications（ユーザー専用）に
          リンクされ middleware に弾かれていた問題と、プロフィール画面と別実装だった
          ヘッダーを、共通コンポーネントへの統合で解消。 */}
      <OperatorHeader active="dashboard" companyName={companyName} hasAttention={negotiatingTxns.length > 0} />

      {isLoading ? (
        <div className="flex min-h-[50vh] items-center justify-center">
          <Spinner className="h-6 w-6 text-brand-600" />
        </div>
      ) : (
        <div className="dash-wrap">
          {error ? (
            <div role="alert" className="op-alert error" style={{ marginBottom: 20 }}>
              {error}
            </div>
          ) : null}
          {awaitingApproval ? (
            <ApprovalPendingNotice hasLicenseImage={hasLicense} vendorStatus={vendorStatus} />
          ) : null}

          {/* ---------- サマリー帯（KPI） ---------- */}
          <div className="summary-bar">
            <div className="sum-card highlight">
              <div className="sum-label">入札中の案件</div>
              <div className="sum-val">
                {listCountText(casesState, biddingLots.length)}
                <span>件</span>
              </div>
            </div>
            <div className="sum-card">
              <div className="sum-label">交渉中</div>
              <div className="sum-val">
                {listCountText(txnsState, negotiatingTxns.length)}
                <span>件</span>
              </div>
              <div className="sum-sub">訪問日調整中・訪問予定</div>
            </div>
            <div className="sum-card">
              {/* r10 M2 是正: 「今月の成約」は隣の「交渉中」と母集団が重なり読み手を混乱させたため、
                  成約が成立した時点を数える指標であることを見出しで明示する。
                  r10-review M3 是正: 用語を「成約」に統一したため、
                  集計基準（成約日基準・キャンセル除く）を見出しに明記する。 */}
              <div className="sum-label">今月の成約</div>
              <div className="sum-val">
                {listCountText(txnsState, thisMonthActive.length)}
                <span>件</span>
              </div>
              <div className="sum-sub">
                {txnsReady
                  ? `成約日基準・キャンセル除く・うち完了${thisMonthDoneCount}件・成約額は完了後に確定（現時点 ¥${yen(thisMonthAmount)}）`
                  : "成約日基準・キャンセル除く"}
              </div>
            </div>
            <div className="sum-card">
              <div className="sum-label">案件一覧</div>
              <div className="sum-val">
                {listCountText(casesState, lots.length)}
                <span>件</span>
              </div>
              <div className="sum-sub">公開中（入札済みを含む）</div>
            </div>
          </div>

          {/* ---------- タブ ---------- */}
          <div className="dash-tabs" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={activeTab === t.key}
                className={`dash-tab${activeTab === t.key ? " active" : ""}`}
                onClick={() => setActiveTab(t.key)}
              >
                <Ic name={t.icon} />
                {t.label}
                <span className={`tab-badge${t.gray ? " gray" : ""}`}>{t.badge}</span>
              </button>
            ))}
          </div>

          {/* ---------- 案件一覧タブ ---------- */}
          <div className={`tab-content${activeTab === "lots" ? " active" : ""}`}>
            <div className="filter-row">
              <span className="filter-count">{listCountText(casesState, lots.length)}件</span>
              <DensityToggle density={density} onChange={updateDensity} />
            </div>

            {awaitingApproval ? null : casesState === "failed" ? (
              <LoadFailed title="案件を読み込めませんでした" onRetry={retry} />
            ) : casesState === "loading" ? (
              <TabLoading />
            ) : lots.length === 0 ? (
              <div className="empty-state">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h16M4 12h16M4 17h10" />
                </svg>
                <h3>現在、入札可能な案件はありません</h3>
                <p>新しい案件が出品されると、ここに表示されます。</p>
              </div>
            ) : density === "compact" ? (
              <div className="lot-compact-list">
                {lots.map((lot) => (
                  <LotCompactRow key={lot.id} lot={lot} changed={changedLotIds.has(lot.id)} />
                ))}
              </div>
            ) : (
              <div className="lot-grid">
                {lots.map((lot) => (
                  <LotCard
                    key={lot.id}
                    lot={lot}
                    busy={bidBusy}
                    canBid={canBid}
                    statusLoading={statusLoading}
                    changed={changedLotIds.has(lot.id)}
                    onBid={requestBid}
                  />
                ))}
              </div>
            )}
            {hasMoreCases ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "16px 0" }}>
                <button type="button" className="btn btn-ghost" onClick={loadMoreCases} disabled={loadingMoreCases}>
                  {loadingMoreCases ? "読み込み中…" : "さらに読み込む"}
                </button>
              </div>
            ) : null}
            {moreError?.kind === "cases" ? <div className="op-alert error" role="alert">{moreError.message}</div> : null}
          </div>

          {/* ---------- 入札中タブ ---------- */}
          <div className={`tab-content${activeTab === "bids" ? " active" : ""}`}>
            {casesState === "failed" ? (
              <LoadFailed title="入札中の案件を読み込めませんでした" onRetry={retry} />
            ) : casesState === "loading" ? (
              <TabLoading />
            ) : sortedBiddingLots.length ? (
              <>
                <div className="filter-row">
                  <span className="filter-count">{sortedBiddingLots.length}件</span>
                  <DensityToggle density={density} onChange={updateDensity} />
                </div>
                {density === "compact" ? (
                  <div className="lot-compact-list">
                    {sortedBiddingLots.map((lot) => (
                      <LotCompactRow key={lot.id} lot={lot} changed={changedLotIds.has(lot.id)} />
                    ))}
                  </div>
                ) : (
                  <div className="lot-grid">
                    {sortedBiddingLots.map((lot) => (
                      <LotCard
                        key={lot.id}
                        lot={lot}
                        busy={bidBusy}
                        canBid={canBid}
                        statusLoading={statusLoading}
                        changed={changedLotIds.has(lot.id)}
                        onBid={requestBid}
                      />
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="empty-state">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h16M4 12h16M4 17h10" />
                </svg>
                <h3>現在入札中の案件はありません</h3>
                <p>「案件一覧」から入札してみましょう。</p>
              </div>
            )}
          </div>

          {/* ---------- 交渉中タブ ---------- */}
          <div className={`tab-content${activeTab === "neg" ? " active" : ""}`}>
            {txnsState === "failed" ? (
              <LoadFailed title="交渉中の取引を読み込めませんでした" onRetry={retry} />
            ) : !txnsReady ? (
              <TabLoading />
            ) : sortedNegotiatingTxns.length === 0 ? (
              <div className="empty-state">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h16M4 12h16M4 17h10" />
                </svg>
                <h3>現在交渉中の取引はありません</h3>
                <p>成約した取引は「取引」ページからご確認いただけます。</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {sortedNegotiatingTxns.map((t) => (
                  <Link
                    href={`/operator/transactions/${t.id}`}
                    className="negotiation-card"
                    key={t.id}
                  >
                    <div className="neg-user-ic" aria-hidden="true">
                      <Ic name="chat" />
                    </div>
                    <div className="neg-info">
                      <div className="neg-lot">
                        {changedTxnIds.has(t.id) ? (
                          <span className="lot-changed-indicator" title="更新があります">
                            <span className="live-dot" aria-hidden="true" />
                            <span className="sr-only">更新があります</span>
                          </span>
                        ) : null}
                        {formatPurposeLabel(t.purpose)}
                      </div>
                      <div className="neg-preview">
                        {t.prefecture} {t.city}　{TXN_STATUS_LABEL[t.status]}
                      </div>
                    </div>
                    <div className="neg-right">
                      <div className="neg-amount">
                        {formatYen(t.final_amount ?? t.initial_amount)}
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            )}
            {hasMoreTxns ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "16px 0" }}>
                <button type="button" className="btn btn-ghost" onClick={() => loadMoreTxns("neg")} disabled={loadingMoreNegTxns}>
                  {loadingMoreNegTxns ? "読み込み中…" : "さらに読み込む"}
                </button>
              </div>
            ) : null}
            {moreError?.kind === "neg" ? <div className="op-alert error" role="alert">{moreError.message}</div> : null}
          </div>

          {/* ---------- 成約済みタブ ---------- */}
          <div className={`tab-content${activeTab === "done" ? " active" : ""}`}>
            {txnsState === "failed" ? (
              <LoadFailed title="成約済みの取引を読み込めませんでした" onRetry={retry} />
            ) : !txnsReady ? (
              <TabLoading />
            ) : doneTxns.length === 0 ? (
              <div className="empty-state">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h16M4 12h16M4 17h10" />
                </svg>
                <h3>成約済みの取引はまだありません</h3>
                <p>成約すると、ここに表示されます。</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {doneTxns.map((t) => (
                  <Link
                    href={`/operator/transactions/${t.id}`}
                    className="negotiation-card"
                    key={t.id}
                  >
                    <div className="neg-user-ic done" aria-hidden="true">
                      <Ic name="check" />
                    </div>
                    <div className="neg-info">
                      <div className="neg-lot">{formatPurposeLabel(t.purpose)}</div>
                      <div className="neg-preview">
                        {t.prefecture} {t.city}　成約日：
                        {formatJstDate(t.created_at)}
                      </div>
                    </div>
                    <div className="neg-right">
                      <div className="neg-amount">
                        {formatYen(t.final_amount ?? t.initial_amount)}
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            )}
            {hasMoreTxns ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "16px 0" }}>
                <button type="button" className="btn btn-ghost" onClick={() => loadMoreTxns("done")} disabled={loadingMoreDoneTxns}>
                  {loadingMoreDoneTxns ? "読み込み中…" : "さらに読み込む"}
                </button>
              </div>
            ) : null}
            {moreError?.kind === "done" ? <div className="op-alert error" role="alert">{moreError.message}</div> : null}
          </div>
        </div>
      )}

      {/* ---------- フッター ---------- */}
      <footer className="biz-footer">
        <span>© 2026 カタヅケ</span>
        <Link href="/legal">プライバシーポリシー</Link>
        <Link href="/legal">利用規約・業者利用規約</Link>
        <Link href="/contact">お問い合わせ</Link>
        <Link href="/">トップページ</Link>
      </footer>

      {/* ---------- 入札確認モーダル ---------- */}
      <div
        className={`modal-overlay${modalLotId ? " show" : ""}`}
        onClick={(e) => {
          if (e.target === e.currentTarget && !bidBusy) setModalLotId(null);
        }}
      >
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="入札の確認">
          <h3 className="modal-title">入札を確定しますか？</h3>
          <p className="modal-sub">以下の金額でこの案件に入札します。ユーザーに選ばれると成約・取引に進めます。入札後は取り消せません（金額の引き上げのみ可能です）。</p>
          <div className="modal-amount">
            ¥{modalAmount ? yen(modalAmount) : "—"}
          </div>
          {modalAmount && formatYenReading(modalAmount) ? (
            <p className="modal-sub" data-testid="bid-modal-reading">
              （{formatYenReading(modalAmount)}）
            </p>
          ) : null}
          {bidError ? <div className="op-alert error" role="alert">{bidError}</div> : null}
          <div className="modal-actions">
            <button type="button" className="btn-modal-cancel" onClick={() => setModalLotId(null)} disabled={bidBusy}>
              キャンセル
            </button>
            <button type="button" className="btn-modal-confirm" disabled={bidBusy} onClick={confirmBid}>
              {bidBusy ? "送信中…" : "入札する"}
            </button>
          </div>
        </div>
      </div>

      {/* ---------- トースト ---------- */}
      <div className={`toast${toast ? " show" : ""}`} role="status" aria-live="polite">
        <Ic name="check" />
        <span>{toast ?? ""}</span>
      </div>
    </div>
  );
}

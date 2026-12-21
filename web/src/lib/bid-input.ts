/**
 * 業者の入札入力まわりの純関数（案件詳細・ダッシュボードのカード入札で共有）。
 * 文字数の数え方と上限（backend の message は Pydantic max_length=2000・コードポイント数）は
 * char-count.ts が唯一の定義。入札メッセージは生の値をそのまま送るので trim せずに数える。
 */

import { MESSAGE_MAX_CHARS, countChars } from "./char-count.ts";

/** 入札額の許容範囲・刻み（backend は le=100_000_000）。案件詳細とダッシュボードで共有する。 */
export const BID_MIN = 1000;
export const BID_MAX = 100_000_000;
export const BID_STEP = 1000;
export const BID_RANGE_HINT = "入札額は1,000円〜1億円の範囲で1,000円単位で入力してください";

/**
 * 入札フォームの入力検査。欄ごとの誤りを返す（null は問題なし）。
 * currentAmount を渡すと引き上げとして扱い、現在額以下を誤りにする。
 */
export function validateBidInput(
  rawAmount: string,
  message: string,
  currentAmount?: number,
): { value: number; amountError: string | null; messageError: string | null } {
  const value = Number(rawAmount);
  let amountError: string | null = null;
  if (!Number.isInteger(value) || value < BID_MIN || value > BID_MAX || value % BID_STEP !== 0) {
    amountError = BID_RANGE_HINT;
  } else if (currentAmount !== undefined && value <= currentAmount) {
    amountError = "新しい金額は現在の入札額より高い金額にしてください（下げることはできません）";
  }
  const messageError = isBidMessageWithinLimit(message)
    ? null
    : `メッセージは${MESSAGE_MAX_CHARS.toLocaleString("ja-JP")}文字以内で入力してください`;
  return { value, amountError, messageError };
}

/** 入札メッセージが上限を超えていないか。 */
export function isBidMessageWithinLimit(value: string): boolean {
  return countChars(value) <= MESSAGE_MAX_CHARS;
}

/**
 * 金額を「¥50,000（5万円）」形式にする。桁の打ち間違い（50,000 と 500,000 など）に
 * 気づけるよう、千円区切りに加えて万・億単位の読みを併記する。1万円未満は読みを併記しない。
 */
export function formatBidAmountWithUnit(amount: number): string {
  const grouped = `¥${amount.toLocaleString("ja-JP")}`;
  const reading = formatYenReading(amount);
  return reading ? `${grouped}（${reading}）` : grouped;
}

/** 1万円以上の金額の万・億単位の読み（例: 123000 → "12万3,000円"）。1万円未満・不正値は空文字。 */
export function formatYenReading(amount: number): string {
  if (!Number.isFinite(amount) || amount < 10_000) return "";
  const oku = Math.floor(amount / 100_000_000);
  const man = Math.floor((amount % 100_000_000) / 10_000);
  const rest = amount % 10_000;
  let reading = "";
  if (oku > 0) reading += `${oku}億`;
  if (man > 0) reading += `${man}万`;
  if (rest > 0) reading += rest.toLocaleString("ja-JP");
  return `${reading}円`;
}

/**
 * 自社入札と首位額の関係。同額（他社と並んでいる）を「首位」と区別するための判定。
 * - "top": 自社が単独の最高額
 * - "tied": 他社と同額で並んでいる
 * - "behind": 他社が上回っている
 * - null: 判定材料なし
 * topAmount は最高額、otherAmounts は他社の入札額の一覧（匿名開示された分）。
 * 他社額が取得できない場合（一覧が空）は同額かどうか断定できないため "top" とする
 * （他社分は open/bidding の間だけ backend が返す。受付中の通常経路では一覧が使える）。
 */
export function classifyBidPosition(
  myAmount: number,
  topAmount: number | null,
  otherAmounts: readonly number[],
): "top" | "tied" | "behind" | null {
  if (topAmount == null) return null;
  if (myAmount < topAmount) return "behind";
  if (otherAmounts.some((a) => a === myAmount)) return "tied";
  return "top";
}

/**
 * 案件一覧のカード用に、自社の首位状況を短い文言にする。
 * 一覧には他社の個別金額が無く、同額で並んでいるかを断定できない。2社以上が入札していて
 * 自社が首位のときは「同額の可能性あり」と添え、「勝っている」と読み違えないようにする（V-03）。
 */
export function topBidderLabel(
  isTopBidder: boolean | null | undefined,
  bidCount: number,
  isTiedForTop?: boolean | null,
): string | null {
  if (isTopBidder == null) return null;
  if (!isTopBidder) return "他社が上回り中";
  // backend が同額かどうかを返す場合はそれに従う（同額なら並びを、単独なら最高額を断定してよい）。
  if (isTiedForTop === true) return "自社が最高額（他社と同額で並んでいます）";
  if (isTiedForTop === false) return "自社が単独の最高額";
  // 同額かどうか分からない（旧応答）ときだけ「可能性あり」と添える。
  return bidCount >= 2 ? "自社が最高額（同額の可能性あり）" : "自社が最高額";
}

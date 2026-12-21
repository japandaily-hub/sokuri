/** 業者の減額申請フォームの入力検査（React 非依存）。 */

/** 理由の下限文字数。 */
export const REDUCTION_REASON_MIN_LENGTH = 10;

/** 欄ごとの誤りを返す（null は問題なし）。下限は原則100円で、成約額が小さいときは入力できる範囲まで下げる。 */
export function validateReductionInput(
  rawAmount: string,
  reason: string,
  currentAmount: number,
): { value: number; amountError: string | null; reasonError: string | null } {
  const value = Number(rawAmount);
  const min = Math.min(100, Math.max(1, currentAmount - 1));
  const amountError =
    !Number.isFinite(value) || value < min || value >= currentAmount
      ? `減額後の金額は ${min}〜${currentAmount - 1} 円で入力してください。`
      : null;
  const reasonError =
    reason.trim().length < REDUCTION_REASON_MIN_LENGTH
      ? `減額理由は${REDUCTION_REASON_MIN_LENGTH}文字以上で具体的に記入してください（必須）。`
      : null;
  return { value, amountError, reasonError };
}

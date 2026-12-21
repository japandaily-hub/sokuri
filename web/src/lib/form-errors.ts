/** 送信時に誤りがあるフォームの案内（React 非依存）。 */

/** 画面の並び順で最初に誤りがある欄のキー。無ければ null。 */
export function firstErrorKey<K extends string>(order: readonly K[], errors: Partial<Record<string, string>>): K | null {
  return order.find((key) => Boolean(errors[key])) ?? null;
}

/** 送信ボタンのそばに出すまとめの文言。誤りが無ければ null。 */
export function formErrorSummary(errors: Partial<Record<string, string>>): string | null {
  const count = Object.values(errors).filter(Boolean).length;
  return count === 0 ? null : `未入力・誤りが ${count} 件あります`;
}

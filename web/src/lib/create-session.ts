/**
 * /create のログイン状態の扱い（React 非依存）。
 * 写真は端末のメモリにしか無いため、入力がある間はログインが切れても画面を移さず、
 * 画面内で再ログインを案内する。
 */

export type CreateAuthAction = "wait" | "ok" | "redirect" | "relogin";

export interface CreateAuthInput {
  /** 初回のセッション確認が済んだか。 */
  resolved: boolean;
  token: string | null;
  accountType: string | null | undefined;
  /** backend が 401/403 で拒否したトークン（同じ値のままなら使えない）。 */
  rejectedToken: string | null;
  /** 写真・入力・送信中など、画面を移すと失われるものがあるか。 */
  hasWork: boolean;
}

/**
 * - 確認中 → "wait"
 * - 依頼者のトークンがある（拒否されていない） → "ok"
 * - 使えないが失うものがある → "relogin"（画面に留めて案内）
 * - 使えず失うものも無い → "redirect"（ログイン画面へ）
 */
export function resolveCreateAuthAction({
  resolved,
  token,
  accountType,
  rejectedToken,
  hasWork,
}: CreateAuthInput): CreateAuthAction {
  if (!resolved) return "wait";
  if (token && accountType === "user" && token !== rejectedToken) return "ok";
  return hasWork ? "relogin" : "redirect";
}

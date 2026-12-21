/** 一覧の件数表示。取得できていないのに「0件」と断定しないための判定（React 非依存）。 */
import type { ListViewState } from "./list-state.ts";

/** 読み込み中は「…」、取得に失敗したら「—」、取得できたときだけ件数を返す。 */
export function listCountText(state: ListViewState, count: number): string {
  if (state === "loading") return "…";
  if (state === "failed") return "—";
  return String(count);
}

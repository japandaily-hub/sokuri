/**
 * サインアウトの唯一の入口。端末に残した下書き・既読・撮った写真を消してから、セッションを終える。
 * next-auth の signOut を直接呼ぶと消し忘れるため、ほかのファイルからは呼ばない（sign-out.test.mts が検査する）。
 */
import { signOut } from "next-auth/react";

import { clearAllUserLocalState } from "@/lib/user-local-state";

/** 消去を待つ上限。端末の都合でサインアウトを止めない（消し残しは次に開いたときに消す）。 */
const CLEAR_WAIT_MS = 2_000;

interface SignOutOptions {
  /** サインアウト後に開くページ。省略すると画面を移さない。 */
  callbackUrl?: string;
  /** 出品の途中の写真を残す（clearAllUserLocalState を参照）。 */
  keepPhotoDrafts?: boolean;
}

export async function signOutAndClear({ callbackUrl, keepPhotoDrafts }: SignOutOptions = {}): Promise<void> {
  await Promise.race([
    clearAllUserLocalState({ keepPhotoDrafts }),
    new Promise<void>((resolve) => setTimeout(resolve, CLEAR_WAIT_MS)),
  ]);
  if (callbackUrl === undefined) await signOut({ redirect: false });
  else await signOut({ callbackUrl });
}

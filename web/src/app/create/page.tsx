"use client";

/**
 * 案件作成フロー（4 STEP・新デザイン）。
 * STEP1 写真 → STEP2 利用目的 → STEP3 住居情報 → STEP4 確認送信。
 * STEP1 は「部屋を選ぶ→品物ごとに撮影→次の品物」を繰り返し、一軒分を1つのアルバムにする albums フローと、
 * 従来通りの「まとめて撮る」フラット撮影（loose）の 2 系統を list/shoot のモード遷移で提供する。
 * バックエンド契約: POST /cases に items（品物アルバム, 任意）と photos（フラット, 必須）を両方送る。
 * 既存の配線を完全維持: useToken / uploadCasePhoto ループ / createCase → /cases/{id}?created=1。
 */

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { getSession, useSession } from "next-auth/react";
import Link from "next/link";
import { Ic, type IcName } from "@/components/kdz/Icons";
import { KdzLogo } from "@/components/kdz/Logo";
import { useToken } from "@/components/kdz/Ui";
import { createCase, uploadCasePhoto, toDisplayMessage, createTimeoutSignal, KdzApiError, KdzNetworkError, MAX_PHOTO_UPLOAD_BYTES } from "@/lib/katadzuke-api";
import {
  CASE_PHOTO_LIMIT,
  ITEM_LIMIT,
  ITEM_PHOTO_LIMIT,
  ROOMS,
  groupByRoom,
  itemNumbers,
  roomsNotShot,
  type Room,
} from "@/lib/rooms";
import { CASE_PURPOSES } from "@/lib/case-labels";
import { signOutAndClear } from "@/lib/sign-out";
import { randomUuid } from "@/lib/random-uuid";
import { shortSha256, userScopedStorageKey } from "@/lib/user-local-state";
import {
  PHOTO_DRAFT_TTL_DAYS,
  PhotoDraftSaver,
  type LoadedPhotoDraft,
  type PhotoDraftSnapshot,
  type PhotoDraftStatus,
  type UnresolvedSubmission,
} from "@/lib/create-photo-draft";
import { photoDraftIdb, purgeExpiredPhotoDrafts } from "@/lib/create-photo-idb";
import { resolveCreateAuthAction } from "@/lib/create-session";
import { describeSkippedPhotos, downscaleImage, photoRejectReason, photoSourceKey, planPhotoAdds } from "@/lib/photo-add";
import { maskEmail } from "@/lib/mask-email";
import {
  CREATE_DRAFT_STORAGE_KEY,
  isDefaultDraft,
  parseCreateDraft,
  serializeCreateDraft,
  type CreateDraft,
} from "@/lib/create-draft";
import "./create.css";

const STEPS = ["写真", "利用目的", "住居情報", "確認"] as const;
// 選択肢は lib/case-labels.ts の CASE_PURPOSES を正とする（表示側の未知値フォールバックと一元化）。
const PURPOSES = CASE_PURPOSES;
const PREFECTURES = ["東京都", "神奈川県", "埼玉県", "千葉県"] as const;
const HOUSING_TYPES = ["一戸建て", "マンション", "アパート", "その他"] as const;
const FLOOR_PLANS = ["1R/1K", "1DK/1LDK", "2K/2DK", "2LDK", "3LDK", "4LDK以上"] as const;

/** 撮影のコツ（表示のみ）。 */
const HINT_ITEMS: { key: string; icon: IcName; label: string }[] = [
  { key: "angles", icon: "scan", label: "全方位（正面・背面・側面・底面など）から撮る" },
  { key: "damage", icon: "zoom", label: "傷・汚れ・色あせ・凹みも隠さずアップで撮る" },
  { key: "tag", icon: "tag", label: "メーカーロゴ・型番シール・タグもアップで撮る" },
];

/** 下書き復元の許可リスト（保存値の照合用）と、何も入力していない状態の既定値。 */
const DRAFT_CHOICES = {
  purposes: PURPOSES,
  prefectures: PREFECTURES,
  housingTypes: HOUSING_TYPES,
  floorPlans: FLOOR_PLANS,
} as const;
const DRAFT_DEFAULTS: CreateDraft = {
  purpose: PURPOSES[0],
  prefecture: PREFECTURES[0],
  city: "",
  housingType: HOUSING_TYPES[1],
  floorPlan: FLOOR_PLANS[3],
  floorNumber: "",
  hasElevator: false,
};

type DraftPhoto = { id: string; file: File; sourceKey: string; previewUrl: string; uploadedKey?: string };

type DraftItem = { id: string; name: string; room: Room; photos: DraftPhoto[] };
type Step1Mode = { kind: "list" } | { kind: "shoot"; itemId: string };

/** 案件作成フロー内でのみ使う軽量な一意ID（サーバーには送らない）。 */
function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

/** 端末への保存を待つ上限。保存が遅くても、出品そのものは止めない。 */
const PHOTO_SAVE_WAIT_MS = 3_000;
function waitForSave(saving: Promise<unknown>): Promise<unknown> {
  return Promise.race([saving, new Promise<void>((resolve) => setTimeout(resolve, PHOTO_SAVE_WAIT_MS))]);
}

export default function CreateCasePage() {
  const router = useRouter();
  const { token, loading } = useToken();

  const [step, setStep] = useState(0);

  // STEP1: 品物ごとのアルバム（items）+ まとめ撮影（loose）
  const [mode, setMode] = useState<Step1Mode>({ kind: "list" });
  const [items, setItems] = useState<DraftItem[]>([]);
  const [loosePhotos, setLoosePhotos] = useState<DraftPhoto[]>([]);
  const [showLooseSection] = useState(false);
  /** 続けて撮るときに引き継ぐ部屋（最後に選んだ部屋）。 */
  const [currentRoom, setCurrentRoom] = useState<Room>(ROOMS[0]);
  /** 確認画面の「まるごと登録した」のチェック。品物や写真を足したら、確かめ直してもらう。 */
  const [wholeHouseConfirmed, setWholeHouseConfirmed] = useState(false);
  const looseInputRef = useRef<HTMLInputElement>(null);
  const itemInputRef = useRef<HTMLInputElement>(null);

  const [purpose, setPurpose] = useState<string>(PURPOSES[0]);
  const [prefecture, setPrefecture] = useState<string>(PREFECTURES[0]);
  const [city, setCity] = useState("");
  const [addressDetail, setAddressDetail] = useState("");
  const [housingType, setHousingType] = useState<string>(HOUSING_TYPES[1]);
  const [floorPlan, setFloorPlan] = useState<string>(FLOOR_PLANS[3]);
  const [floorNumber, setFloorNumber] = useState<string>("");
  const [hasElevator, setHasElevator] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // M-8: 入力の下書きを sessionStorage に保存・復元する（テキスト入力だけ。番地・連絡先・同意は対象外）。
  // 撮った写真と品物は IndexedDB に途中保存する（lib/create-photo-draft.ts）。
  // 復元は初回表示後に1度だけ行い（SSR との不一致を避ける）、復元が済むまでは保存しない
  // （既定値で下書きを上書きしないため）。storage が使えない環境（プライベートモード等）では黙って無効。
  // キーには利用者のハッシュを含める（共用端末で別の人の下書きを出さない。ログアウト時に消す。security L-5・L-6）。
  const { data: sessionData, status: sessionStatus, update: updateSession } = useSession();
  const draftIdentifier = sessionData?.user?.email ?? null;
  // キーは、それを作った利用者と組で持つ（キーの計算は非同期で、切り替わりの途中は別の人のキーが残る）。
  const [draftSlot, setDraftSlot] = useState<{ email: string | null; key: string } | null>(null);
  const [draftReady, setDraftReady] = useState(false);
  const [draftRestored, setDraftRestored] = useState(false);
  // 復元は最初の1回だけ。再ログインで画面の入力を保存済みの下書きに巻き戻さない。
  const draftRestoredOnceRef = useRef(false);
  /** 撮影の途中保存。状態は画面の案内に使う。 */
  const [photoSaveStatus, setPhotoSaveStatus] = useState<PhotoDraftStatus>("idle");
  const [photoSaver] = useState(() => new PhotoDraftSaver(photoDraftIdb, setPhotoSaveStatus));
  /** 復元した撮影内容の案内（null は復元していない）。 */
  const [restoredPhotos, setRestoredPhotos] = useState<{ items: number; photos: number; missing: number; unresolved: boolean } | null>(null);
  const [confirmingRestart, setConfirmingRestart] = useState(false);
  /** 途中保存を読み終えたか（保存できない環境では、読まずに true）。読む前の空の内容で上書きしない。 */
  const [photosReady, setPhotosReady] = useState(false);
  /**
   * 送信を始めて、結果がまだわからない出品。結果がはっきりするまで同じキーで送り直し、
   * 画面を閉じて続きから始めたときも含めて、同じ出品が二重にできないようにする。
   */
  const unresolvedRef = useRef<UnresolvedSubmission | null>(null);
  /** 前回の送信で出品できていたが、いまの内容と違う（または取り下げ済み）。どうするかを選んでもらう。 */
  const [earlierCase, setEarlierCase] = useState<{ id: string; cancelled: boolean } | null>(null);
  /** この画面にだけある写真の枚数（別のタブの内容に切り替えると消える）。 */
  const [confirmingReloadLoss, setConfirmingReloadLoss] = useState(0);
  /** ログアウト・別アカウントを挟んだか（端末の写真が消えていることがあるため、戻ったら書き直す）。 */
  const resumeNeededRef = useRef(false);
  /** ほかのタブで出品の画面を開いた・出品が終わったため、この画面では続けられない。 */
  const movedToOtherTab = photoSaveStatus === "lost";
  /** 別のタブでログアウトの操作があり、端末の写真が消去された。続ける操作があるまで止める。 */
  const releasedByLogout = photoSaveStatus === "released";
  const autosaveFailed = photoSaveStatus === "failed" || photoSaveStatus === "unavailable";
  useEffect(() => {
    function recheck() {
      if (document.visibilityState === "visible") void photoSaver.verify();
    }
    document.addEventListener("visibilitychange", recheck);
    return () => document.removeEventListener("visibilitychange", recheck);
  }, [photoSaver]);
  useEffect(() => purgeExpiredPhotoDrafts(), []);
  // この画面の入力の持ち主（最初にログインを確認できたアカウント）。別のアカウントに切り替わっている間は、
  // 前の人の写真・住所を見せず、出品もさせない（共用端末）。描画のたびに判定し、一瞬も表示しない。
  const [ownerEmail, setOwnerEmail] = useState<string | null>(null);
  const ownerEmailRef = useRef(ownerEmail);
  useEffect(() => {
    ownerEmailRef.current = ownerEmail;
  }, [ownerEmail]);
  const accountChanged = ownerEmail !== null && draftIdentifier !== null && ownerEmail !== draftIdentifier;
  // 下書きを読み書きしてよいのは、入力の持ち主本人のキーだけ（別の人の下書きに住居情報を残さない）。
  const draftKey =
    draftSlot !== null && ownerEmail !== null && draftIdentifier === ownerEmail && draftSlot.email === ownerEmail
      ? draftSlot.key
      : null;
  const isUserAccount = sessionData?.accountType === "user";
  useEffect(() => {
    if (sessionStatus === "loading") return;
    let cancelled = false;
    const currentOwner = ownerEmailRef.current;
    if (currentOwner !== null && currentOwner !== draftIdentifier) resumeNeededRef.current = true;
    userScopedStorageKey(CREATE_DRAFT_STORAGE_KEY, draftIdentifier)
      .then(async (key) => {
        if (cancelled) return;
        setDraftSlot(key === null ? null : { email: draftIdentifier, key });
        const isOwner = ownerEmailRef.current === null || ownerEmailRef.current === draftIdentifier;
        if (draftRestoredOnceRef.current || key === null || !isOwner || !isUserAccount) {
          if (key !== null && isOwner && resumeNeededRef.current) {
            resumeNeededRef.current = false;
            await photoSaver.resume(key);
            if (cancelled) return;
          }
          if (key === null && isUserAccount) {
            setPhotoSaveStatus("unavailable");
            setPhotosReady(true);
          }
          setDraftReady(true);
          return;
        }
        const loaded = await photoSaver.start(key);
        // 読んでいる間に切り替わったら、次の回で読み直す（ここで済みにしない）。
        if (cancelled) return;
        draftRestoredOnceRef.current = true;
        if (loaded) restorePhotos(loaded);
        setPhotosReady(true);
        restoreDraft(key, loaded?.text);
      })
      .catch((hashError) => {
        if (cancelled) return;
        console.warn("[create] 下書きのキーを作れませんでした", hashError);
        setDraftSlot(null);
        setPhotoSaveStatus("unavailable");
        setPhotosReady(true);
        setDraftReady(true);
      });
    return () => {
      cancelled = true;
    };
    // restoreDraft・restorePhotos は set* だけを使う（依存に含めると毎回再実行される）。
  }, [sessionStatus, draftIdentifier, isUserAccount, photoSaver]);
  function restorePhotos(loaded: LoadedPhotoDraft) {
    const photos = loaded.items.reduce((sum, it) => sum + it.photos.length, 0);
    setRestoredPhotos({ items: loaded.items.length, photos, missing: loaded.missing, unresolved: loaded.unresolved !== null });
    unresolvedRef.current = loaded.unresolved;
    setCurrentRoom(loaded.currentRoom);
    setItems(
      loaded.items.map((it) => ({
        ...it,
        photos: it.photos.map((p) => ({ ...p, previewUrl: URL.createObjectURL(p.file) })),
      })),
    );
  }
  /** @param savedText 写真と一緒に保存した下書き。タブを閉じて sessionStorage が消えたときに使う。 */
  function restoreDraft(key: string, savedText?: string) {
    try {
      const restored = parseCreateDraft(window.sessionStorage.getItem(key) ?? savedText, DRAFT_CHOICES);
      if (restored && !isDefaultDraft(restored, DRAFT_DEFAULTS)) {
        setPurpose(restored.purpose);
        setPrefecture(restored.prefecture);
        setCity(restored.city);
        setHousingType(restored.housingType);
        setFloorPlan(restored.floorPlan);
        setFloorNumber(restored.floorNumber);
        setHasElevator(restored.hasElevator);
        setDraftRestored(true);
      }
    } catch (storageError) {
      console.warn("[create] 下書きを読み込めませんでした", storageError);
    }
    setDraftReady(true);
  }
  useEffect(() => {
    if (!draftReady || draftKey === null) return;
    try {
      const draft: CreateDraft = { purpose, prefecture, city, housingType, floorPlan, floorNumber, hasElevator };
      if (isDefaultDraft(draft, DRAFT_DEFAULTS)) {
        window.sessionStorage.removeItem(draftKey);
      } else {
        window.sessionStorage.setItem(draftKey, serializeCreateDraft(draft));
      }
    } catch (storageError) {
      console.warn("[create] 下書きを保存できませんでした", storageError);
    }
  }, [draftReady, draftKey, purpose, prefecture, city, housingType, floorPlan, floorNumber, hasElevator]);

  function photoSnapshot(): PhotoDraftSnapshot {
    return {
      items,
      currentRoom,
      text: serializeCreateDraft({ purpose, prefecture, city, housingType, floorPlan, floorNumber, hasElevator }),
      unresolved: unresolvedRef.current,
    };
  }
  useEffect(() => {
    if (!draftReady || !photosReady || draftKey === null) return;
    void photoSaver.save(draftKey, photoSnapshot());
    // photoSnapshot は下の依存から組み立てる（関数自体は毎回変わる）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftReady, photosReady, draftKey, photoSaver, items, currentRoom, purpose, prefecture, city, housingType, floorPlan, floorNumber, hasElevator]);

  /**
   * 別のタブのログアウトで端末の写真が消去された後、続ける操作をしたとき。同じ人のログインを確かめてから書き直す。
   * 自動では行わない（ログアウト処理の途中はまだログイン中に見えるため、消した写真を書き戻してしまう）。
   */
  async function resumeAfterRelease() {
    try {
      const fresh = await getSession({ broadcast: false });
      if (draftKey !== null && fresh?.accountType === "user" && fresh.user?.email === ownerEmail) {
        await photoSaver.resume(draftKey);
        return;
      }
      await updateSession();
    } catch (sessionError) {
      console.warn("[create] ログインの状態を確かめられませんでした", sessionError);
    }
    setSessionChecked(true);
  }

  /** 前の送信を引きずらず、次は新しい出品として送る。 */
  function forgetSubmission() {
    unresolvedRef.current = null;
    idempotencyKeyRef.current = null;
    lastSubmitSignatureRef.current = null;
  }
  /** 前回の出品とは別に、いまの内容を新しく出品する。送信済みの写真は前回の出品のものなので、送り直す。 */
  function continueAsNewListing() {
    forgetSubmission();
    setItems((prev) => prev.map((it) => ({ ...it, photos: it.photos.map((p) => ({ ...p, uploadedKey: undefined })) })));
    setLoosePhotos((prev) => prev.map((p) => ({ ...p, uploadedKey: undefined })));
    setEarlierCase(null);
    setRestoredPhotos((prev) => (prev === null ? null : { ...prev, unresolved: false }));
  }
  /** 別のタブに移った出品を、この画面で続ける（端末に保存した内容を読み直す）。 */
  async function continueInThisTab() {
    const unsaved = draftKey === null ? totalPhotoCount : await photoSaver.unsavedCount(draftKey, photoSnapshot());
    if (unsaved > 0 && confirmingReloadLoss !== unsaved) {
      setConfirmingReloadLoss(unsaved);
      return;
    }
    allowLeaveRef.current = true;
    window.location.reload();
  }

  /** 復元した撮影内容を捨てて、最初から撮り直す。 */
  async function restartFromScratch() {
    if (draftKey !== null) {
      if (!(await photoSaver.discard(draftKey, { reopen: true }))) {
        setConfirmingRestart(false);
        setError("前回の写真を消せませんでした。もう一度お試しください。");
        return;
      }
    }
    items.forEach((it) => it.photos.forEach((p) => URL.revokeObjectURL(p.previewUrl)));
    forgetSubmission();
    setItems([]);
    setMode({ kind: "list" });
    setStep(0);
    setWholeHouseConfirmed(false);
    setRestoredPhotos(null);
    setEarlierCase(null);
    setConfirmingRestart(false);
  }

  // r10-review M5 是正: 403 を一律セッション切れ扱いすると account_suspended（利用停止）の
  // ケースが誤案内になるため、専用フラグで案内文を出し分ける。
  const [accountSuspended, setAccountSuspended] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState("");
  /**
   * 冪等キー（crypto.randomUUID()）。AI 解析は backend 側で背景実行されるため
   * POST /cases 自体は即応答するが、通信断・二重タップでの再送信時に同一案件を
   * 二重作成させないよう発行する。送信内容（lastSubmitSignatureRef と比較）が
   * 前回送信時から変わっていない場合のみ使い回し、変わっていれば再発行する
   * （r7監査 H1是正: 「戻る」で編集してから再送信すると、backend の冪等一致判定
   * （同一キー10分以内は新規作成せず既存案件をそのまま200で返す）により編集前の
   * 古い内容の案件が無言で返り続ける事故を防ぐ）。
   */
  const idempotencyKeyRef = useRef<string | null>(null);
  /** 直前に送信した案件内容の JSON 文字列（idempotencyKeyRef を再発行すべきかの判定に使用）。 */
  const lastSubmitSignatureRef = useRef<string | null>(null);

  /** 写真の準備（縮小）の進み具合。準備中は移動・追加の操作を止める。 */
  const [preparing, setPreparing] = useState<{ done: number; total: number } | null>(null);
  const preparingRef = useRef(false);
  const isPreparing = preparing !== null;

  // ---- H3対策: 撮影済みの写真がある状態での離脱を防ぐ ----
  /** 離脱確認モーダル（ブラウザバック検知時）の開閉。 */
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  /** true の間はブラウザバックのガードを素通しする（確認モーダルで「離れる」を選んだ直後）。 */
  const allowLeaveRef = useRef(false);
  /** アプリ内リンクのクリックで離脱確認を開いた場合の遷移先（無ければマイページ）。 */
  const pendingLeaveHrefRef = useRef<string | null>(null);
  /** 履歴に番兵エントリを積んだかどうか（写真が0→1枚になった最初の1回だけ積む）。 */
  const guardArmedRef = useRef(false);

  // Blob URL のメモリリーク防止: 個別削除時に都度 revoke、それ以外はアンマウント時にまとめて revoke する。
  // items/loosePhotos は ref に都度同期し、アンマウント時のクリーンアップはこの ref から読む
  // （commit のたびに revoke される既存バグ = previews を useMemo(files) で再生成する実装を避ける）。
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const loosePhotosRef = useRef(loosePhotos);
  useEffect(() => {
    loosePhotosRef.current = loosePhotos;
  }, [loosePhotos]);
  useEffect(() => {
    return () => {
      itemsRef.current.forEach((it) => it.photos.forEach((p) => URL.revokeObjectURL(p.previewUrl)));
      loosePhotosRef.current.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    };
  }, []);

  const totalPhotoCount =
    items.reduce((sum, it) => sum + it.photos.length, 0) + loosePhotos.length;
  const totalItemCount = items.length;

  // H3対策 1/2: リロード・タブを閉じる離脱に標準の確認ダイアログを出す。
  // ブラウザは returnValue の文言を無視し固定の汎用テキストを表示する仕様のため、
  // ここでは preventDefault + returnValue セットのみ行う（カスタム文言は表示できない）。
  useEffect(() => {
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      if (allowLeaveRef.current) return;
      if (totalPhotoCount === 0 && !isPreparing) return;
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [totalPhotoCount, isPreparing]);

  // H3対策 2/2: ブラウザバックに確認モーダルを挟む。
  // 履歴に番兵エントリを1つ積み、popstate（=バック操作）を検知したら即座に
  // 履歴を押し戻して離脱を一旦キャンセルし、代わりに確認モーダルを出す
  // （SPAで一般的な「二重pushで戻るを横取りする」パターン）。
  useEffect(() => {
    function currentPhotoCount() {
      return (
        itemsRef.current.reduce((sum, it) => sum + it.photos.length, 0) +
        loosePhotosRef.current.length
      );
    }
    function handlePopState() {
      if (allowLeaveRef.current) return;
      if (currentPhotoCount() === 0 && !preparingRef.current) return;
      window.history.pushState({ kdzCreateGuard: true }, "", window.location.href);
      setLeaveConfirmOpen(true);
    }
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  useEffect(() => {
    if ((totalPhotoCount > 0 || isPreparing) && !guardArmedRef.current) {
      guardArmedRef.current = true;
      window.history.pushState({ kdzCreateGuard: true }, "", window.location.href);
    }
  }, [totalPhotoCount, isPreparing]);

  // アプリ内リンク（ロゴ・フッター等）での離脱は beforeunload/popstate では捕捉できず、
  // 撮影済みの写真と入力が黙って消えるため、リンククリックを捕捉して同じ確認モーダルを挟む。
  useEffect(() => {
    function handleLinkClick(e: MouseEvent) {
      if (allowLeaveRef.current || e.defaultPrevented) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const currentPhotoCount =
        itemsRef.current.reduce((sum, it) => sum + it.photos.length, 0) + loosePhotosRef.current.length;
      if (currentPhotoCount === 0 && !preparingRef.current) return;
      const anchor = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return;
      const url = new URL(anchor.href, window.location.href);
      // 同一オリジンかつ別ページ（ハッシュのみの移動は対象外）のときだけ確認する。
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      pendingLeaveHrefRef.current = `${url.pathname}${url.search}${url.hash}`;
      setLeaveConfirmOpen(true);
    }
    document.addEventListener("click", handleLinkClick, true);
    return () => document.removeEventListener("click", handleLinkClick, true);
  }, []);

  /** 離脱確認モーダル「入力を続ける」（安全側のデフォルト）。 */
  function cancelLeave() {
    pendingLeaveHrefRef.current = null;
    setLeaveConfirmOpen(false);
  }

  /**
   * 離脱確認モーダル「ページを離れる」。
   * QAレビュー H1 是正: window.history.go(-2) は履歴段数のハードコードで、
   * /create が新規タブ・直接アクセス等で履歴の先頭にある場合 no-op になり
   * 永久に離脱できなくなる。履歴段数に依存せず、ブラウザバック検知（popstate）
   * 経路も含めて router.push("/mypage") に出口を統一する
   * （/create は入口が複数あるため戻り先はマイページ固定が安全）。
   * allowLeaveRef を先に立てるため、遷移後に popstate ガードが誤って
   * 再度モーダルを開くことはない。
   */
  function confirmLeave() {
    allowLeaveRef.current = true;
    setLeaveConfirmOpen(false);
    const destination = pendingLeaveHrefRef.current ?? "/mypage";
    pendingLeaveHrefRef.current = null;
    router.push(destination);
  }

  const currentItemIndex = mode.kind === "shoot" ? items.findIndex((it) => it.id === mode.itemId) : -1;
  const currentItem = currentItemIndex >= 0 ? items[currentItemIndex] : undefined;

  function addNewItem(room: Room) {
    if (items.length >= ITEM_LIMIT || totalPhotoCount >= CASE_PHOTO_LIMIT) return;
    const id = makeId();
    setItems((prev) => [...prev, { id, name: "", room, photos: [] }]);
    setMode({ kind: "shoot", itemId: id });
    setWholeHouseConfirmed(false);
  }

  /** いまの品物を仕上げて、同じ部屋の次の品物へ進む。 */
  function shootNextItem(room: Room) {
    setCurrentRoom(room);
    addNewItem(room);
    window.scrollTo({ top: 0 });
  }

  function changeRoom(itemId: string, room: Room) {
    setCurrentRoom(room);
    setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, room } : it)));
  }

  function editItem(itemId: string) {
    setMode({ kind: "shoot", itemId });
  }

  function deleteItem(itemId: string) {
    setWholeHouseConfirmed(false);
    setItems((prev) => {
      const target = prev.find((it) => it.id === itemId);
      target?.photos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
      return prev.filter((it) => it.id !== itemId);
    });
  }

  function renameItem(itemId: string, name: string) {
    setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, name } : it)));
  }

  /** shoot モードを離れる（一覧へ戻る/完了どちらも同じ後始末）。写真0枚のまま離脱した品物は自動で消す。 */
  function exitShoot() {
    if (mode.kind === "shoot") {
      const id = mode.itemId;
      setItems((prev) => prev.filter((it) => it.id !== id || it.photos.length > 0));
    }
    setMode({ kind: "list" });
  }

  /** shoot モード内の「この品物を削除」（写真の有無に関わらず品物ごと削除）。 */
  function deleteCurrentItem() {
    if (mode.kind !== "shoot") return;
    deleteItem(mode.itemId);
    setMode({ kind: "list" });
  }

  function removePhotoFromItem(itemId: string, photoId: string) {
    setWholeHouseConfirmed(false);
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== itemId) return it;
        const target = it.photos.find((p) => p.id === photoId);
        if (target) URL.revokeObjectURL(target.previewUrl);
        return { ...it, photos: it.photos.filter((p) => p.id !== photoId) };
      }),
    );
  }

  /**
   * 写真を追加する。残り枚数で先に切ってから 1 枚ずつ縮小し、できた順に画面へ足す。
   * @param itemId 品物のアルバム。null はまとめ撮影
   */
  async function addPhotos(itemId: string | null, selected: File[]) {
    if (selected.length === 0 || preparingRef.current) return;
    const current =
      itemId === null ? loosePhotos : (items.find((it) => it.id === itemId)?.photos ?? []);
    const caseRemaining = CASE_PHOTO_LIMIT - totalPhotoCount;
    const { accepted, overLimit } = planPhotoAdds(
      selected,
      new Set(current.map((p) => p.sourceKey)),
      itemId === null ? caseRemaining : Math.min(ITEM_PHOTO_LIMIT - current.length, caseRemaining),
    );
    const rejected: { name: string; reason: string }[] = [];
    preparingRef.current = true;
    setWholeHouseConfirmed(false);
    setError(null);
    setPreparing({ done: 0, total: accepted.length });
    try {
      for (let i = 0; i < accepted.length; i++) {
        const prepared = await downscaleImage(accepted[i]);
        const reason = photoRejectReason(prepared, MAX_PHOTO_UPLOAD_BYTES);
        if (reason) {
          rejected.push({ name: accepted[i].name, reason });
        } else {
          const photo: DraftPhoto = {
            id: makeId(),
            file: prepared,
            sourceKey: photoSourceKey(accepted[i]),
            previewUrl: URL.createObjectURL(prepared),
          };
          if (itemId === null) setLoosePhotos((prev) => [...prev, photo]);
          else
            setItems((prev) =>
              prev.map((it) => (it.id === itemId ? { ...it, photos: [...it.photos, photo] } : it)),
            );
        }
        setPreparing({ done: i + 1, total: accepted.length });
      }
    } finally {
      preparingRef.current = false;
      setPreparing(null);
    }
    setError(
      describeSkippedPhotos(
        rejected,
        overLimit,
        itemId === null ? `案件合計${CASE_PHOTO_LIMIT}枚` : `品物${ITEM_PHOTO_LIMIT}枚・案件合計${CASE_PHOTO_LIMIT}枚`,
      ),
    );
  }

  function handleItemFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.target.files ?? []);
    if (itemInputRef.current) itemInputRef.current.value = "";
    if (mode.kind !== "shoot") return;
    void addPhotos(mode.itemId, selected);
  }

  function handleLooseFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.target.files ?? []);
    if (looseInputRef.current) looseInputRef.current.value = "";
    void addPhotos(null, selected);
  }

  function removeLoosePhoto(photoId: string) {
    setLoosePhotos((prev) => {
      const target = prev.find((p) => p.id === photoId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((p) => p.id !== photoId);
    });
  }

  function canNext(): boolean {
    if (step === 0) return totalPhotoCount > 0 && !isPreparing;
    if (step === 2) return city.trim().length > 0;
    return true;
  }

  // ---- ログインが切れても写真を失わない ----
  // 写真はメモリにしか無いため、入力がある間は画面を移さず、別のタブでのログインを案内する。
  const [sessionResolved, setSessionResolved] = useState(false);
  useEffect(() => {
    if (!loading) setSessionResolved(true);
  }, [loading]);
  /** backend に拒否されたトークン。ログインし直して値が変わるまで送信させない。 */
  const [rejectedToken, setRejectedToken] = useState<string | null>(null);
  const [sessionChecked, setSessionChecked] = useState(false);
  const hasWork =
    totalPhotoCount > 0 ||
    items.length > 0 ||
    isPreparing ||
    submitting ||
    step > 0 ||
    addressDetail !== "" ||
    !isDefaultDraft(
      { purpose, prefecture, city, housingType, floorPlan, floorNumber, hasElevator },
      DRAFT_DEFAULTS,
    );
  const authAction = resolveCreateAuthAction({
    resolved: sessionResolved,
    token,
    accountType: sessionData?.accountType,
    rejectedToken,
    hasWork,
  });
  // 一度案内を出した後は、写真を全部消してもそのまま留める（急に画面が移らないように）。
  const [keepOnPage, setKeepOnPage] = useState(false);
  const needsRelogin = authAction === "relogin" || (authAction === "redirect" && keepOnPage);
  // 案内はページの上部にある。下の送信ボタンを見ていても気付けるようにする。
  // 持ち主か確かめられるまで、入力部分を画面から外す（入力自体は state に残る）。
  const contentHidden = needsRelogin || accountChanged || movedToOtherTab || releasedByLogout;
  const contentHiddenRef = useRef(contentHidden);
  useEffect(() => {
    contentHiddenRef.current = contentHidden;
    if (contentHidden) window.scrollTo({ top: 0 });
  }, [contentHidden]);
  useEffect(() => {
    if (authAction === "relogin") setKeepOnPage(true);
    if (authAction === "ok") {
      setKeepOnPage(false);
      setSessionChecked(false);
    }
  }, [authAction]);
  // 導線: 未ログインで撮影を始めさせない（送信時に初めてログインを求めると撮影が無駄になる）。
  useEffect(() => {
    if (authAction === "redirect" && !keepOnPage) router.replace("/login?callbackUrl=%2Fcreate");
  }, [authAction, keepOnPage, router]);

  // 別タブでログインし直して戻ったときに取り直す（通信失敗で null になった後は自動では再取得されない）。
  const updateSessionRef = useRef(updateSession);
  useEffect(() => {
    updateSessionRef.current = updateSession;
  }, [updateSession]);
  useEffect(() => {
    if (!needsRelogin) return;
    function recheck() {
      if (document.visibilityState === "visible") void updateSessionRef.current();
    }
    window.addEventListener("focus", recheck);
    window.addEventListener("online", recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      window.removeEventListener("online", recheck);
    };
  }, [needsRelogin]);

  useEffect(() => {
    if (authAction === "ok" && draftIdentifier) setOwnerEmail((current) => current ?? draftIdentifier);
  }, [authAction, draftIdentifier]);
  // ログインし直したら古い案内を消す。
  useEffect(() => {
    if (rejectedToken !== null && token && token !== rejectedToken) {
      setRejectedToken(null);
      setError(null);
    }
  }, [token, rejectedToken]);

  /** いまのアカウントからログアウトし、元のアカウントでのログインを案内する。 */
  async function switchBackToOwner() {
    // 元のアカウントの途中保存は続きに使う。
    await signOutAndClear({ keepPhotoDrafts: true });
  }
  /** 前のアカウントの入力を捨てて離れる（端末の途中保存も消す）。 */
  async function discardPreviousInput() {
    allowLeaveRef.current = true;
    try {
      const previousKey = await userScopedStorageKey(CREATE_DRAFT_STORAGE_KEY, ownerEmail);
      if (previousKey !== null) {
        await waitForSave(photoSaver.discard(previousKey, { force: true }));
        window.sessionStorage.removeItem(previousKey);
      }
    } catch (storageError) {
      console.warn("[create] 前のアカウントの下書きを消せませんでした", storageError);
    }
    router.push("/mypage");
  }

  /**
   * backend が 401 を返したときの後始末。失効したセッションを画面を移さずに終了する
   * （残すと、別タブの /login がログイン済み扱いで通り抜けてしまう）。
   * 別の操作でトークンが更新済みなら終了せず、そのまま再送信させる。
   */
  async function endRejectedSession(usedToken: string) {
    try {
      const fresh = await getSession({ broadcast: false });
      if (fresh?.accessToken && fresh.accessToken !== usedToken) {
        await updateSession();
        return;
      }
      // 期限が切れただけなので、撮影の途中保存は残す（同じアカウントで入り直した本人だけが使える）。
      await signOutAndClear({ keepPhotoDrafts: true });
    } catch (sessionError) {
      console.warn("[create] 失効したセッションを終了できませんでした", sessionError);
    }
  }

  /** 送信の途中でログインが切れた・切り替わったら止める（始めた時のトークンで送り続けない）。 */
  function stopIfHidden(): boolean {
    if (!contentHiddenRef.current) return false;
    setSubmitting(false);
    setProgress("");
    return true;
  }

  async function submit() {
    if (!token || contentHidden || !wholeHouseConfirmed) return;
    setSubmitting(true);
    setError(null);
    setAccountSuspended(false);
    // S-1: 失敗した段階（写真の送信 or 出品内容の送信）を文言に反映するための印。
    let submitPhase: "upload" | "submit" = "upload";
    // 前の送信の結果がわからないままか。わからないうちは、今回断られても同じキーを使い続ける。
    const earlier = unresolvedRef.current;
    try {
      const itemPayloads: { name?: string; room: Room; sort_order: number; photos: { storage_key: string; sort_order: number }[] }[] = [];

      // 業者が部屋ごとに見られるよう、部屋の順に並べて送る。
      const orderedItems = groupByRoom(items).flatMap((group) => group.items);
      for (let i = 0; i < orderedItems.length; i++) {
        const item = orderedItems[i];
        if (item.photos.length === 0) continue;
        const photoPayloads: { storage_key: string; sort_order: number }[] = [];
        for (let j = 0; j < item.photos.length; j++) {
          const photo = item.photos[j];
          setProgress(`品物 ${i + 1}/${orderedItems.length} の写真をアップロード中… (${j + 1}/${item.photos.length})`);
          let key = photo.uploadedKey;
          if (stopIfHidden()) return;
          if (!key) {
            // r10 M9: 401/403 で signOut・画面遷移されると撮影済み写真・入力内容が失われるため、
            // ここでは自動後始末を止め、下の catch で画面内メッセージのみ表示する。
            const presign = await uploadCasePhoto(photo.file, token, { skipAuthRedirect: true });
            key = presign.storage_key;
            setItems((prev) =>
              prev.map((it) =>
                it.id === item.id
                  ? { ...it, photos: it.photos.map((p) => (p.id === photo.id ? { ...p, uploadedKey: key } : p)) }
                  : it,
              ),
            );
          }
          photoPayloads.push({ storage_key: key, sort_order: j });
        }
        itemPayloads.push({ name: item.name.trim() || undefined, room: item.room, sort_order: i, photos: photoPayloads });
      }

      const loosePayloads: { storage_key: string; sort_order: number }[] = [];
      for (let i = 0; i < loosePhotos.length; i++) {
        const photo = loosePhotos[i];
        setProgress(`まとめ撮影の写真をアップロード中… (${i + 1}/${loosePhotos.length})`);
        let key = photo.uploadedKey;
        if (stopIfHidden()) return;
        if (!key) {
          const presign = await uploadCasePhoto(photo.file, token, { skipAuthRedirect: true });
          key = presign.storage_key;
          setLoosePhotos((prev) => prev.map((p) => (p.id === photo.id ? { ...p, uploadedKey: key } : p)));
        }
        loosePayloads.push({ storage_key: key, sort_order: i });
      }

      if (stopIfHidden()) return;
      submitPhase = "submit";
      setProgress("送信しています…");
      const casePayload = {
        purpose,
        prefecture,
        city: city.trim(),
        address_detail: addressDetail.trim() || null,
        housing_type: housingType,
        floor_plan: floorPlan,
        floor_number: floorNumber === "" ? null : Number(floorNumber),
        // 未チェックは「なし」ではなく未回答として送る（業者が見積もりの前提を誤らないよう断定しない）。
        has_elevator: hasElevator ? true : null,
        items: itemPayloads.length > 0 ? itemPayloads : undefined,
        photos: loosePayloads,
      };
      // r7監査 H1是正: 送信内容（写真キー・品目・住所・目的・備考）の安定な JSON 文字列を
      // 前回送信時のものと比較し、変わっていれば冪等キーを再発行する（同一内容の再試行では
      // 同じキーを使い回し、通信断等による二重作成は引き続き防ぐ）。
      const submitSignature = JSON.stringify(casePayload);
      // ただし、前の送信の結果がわからない間は、内容を直していても同じキーを使う（二重の出品を防ぐ。
      // すでに出品できていた場合は 200 が返る）。
      if (earlier !== null) {
        idempotencyKeyRef.current = earlier.key;
      } else if (idempotencyKeyRef.current === null || lastSubmitSignatureRef.current !== submitSignature) {
        idempotencyKeyRef.current = randomUuid();
      }
      lastSubmitSignatureRef.current = submitSignature;
      // r7監査 M1是正: POST /cases は AI 解析の完了を待たずに応答する（背景実行・r6 H-1）ため
      // 通常は即応答だが、backend側の一時的な遅延・DBプール枯渇・回線不調でリクエストそのものが
      // 返らない場合に備え、60秒でタイムアウトさせる（疎通異常の検知が目的でAI待ちではない）。
      // 写真のキーは送り直すと変わるため、内容の比較には端末側の写真の id を使う。
      const { items: snapshotItems, text } = photoSnapshot();
      const fingerprint = await shortSha256(
        JSON.stringify([snapshotItems.map((it) => [it.name.trim(), it.room, it.photos.map((p) => p.id)]), text]),
      );
      const fingerprints = [...new Set([...(earlier?.fingerprints ?? []), fingerprint])];
      unresolvedRef.current = { key: idempotencyKeyRef.current, fingerprints };
      if (draftKey !== null) await waitForSave(photoSaver.save(draftKey, photoSnapshot()));
      // 待っている間に、ほかのタブで開かれた・出品が済んだなら送らない。
      if (!(await photoSaver.verify()) || stopIfHidden()) {
        setSubmitting(false);
        setProgress("");
        setError("ログインの状態が変わったため、送信を止めました。出品はまだ完了していません。もう一度お試しください。");
        return;
      }
      let alreadyExisted = false;
      const created = await createCase(
        { ...casePayload, idempotency_key: idempotencyKeyRef.current ?? undefined },
        token,
        createTimeoutSignal(60_000),
        { skipAuthRedirect: true, onStatus: (status) => (alreadyExisted = status === 200) },
      );
      // 送信中にログインが切り替わっていたら移動しない（冪等キーは残し、戻って送り直しても重複させない）。
      if (stopIfHidden()) return;
      // 違う内容を同じキーで送っていたら、どちらが出品になったかはわからない。番地は返ってきた案件と比べる。
      const mayDiffer =
        fingerprints.length > 1 ||
        (typeof created.address_detail === "string" && created.address_detail !== addressDetail.trim());
      if (alreadyExisted && (mayDiffer || created.status === "cancelled")) {
        // 前回の送信で出品できていた。直した内容や撮り足した写真を黙って捨てず、どうするかを選んでもらう。
        setEarlierCase({ id: created.id, cancelled: created.status === "cancelled" });
        setSubmitting(false);
        setProgress("");
        window.scrollTo({ top: 0 });
        return;
      }
      // 送信成功後は次回の送信（別案件の新規作成）に備えてキーを破棄する。
      forgetSubmission();
      allowLeaveRef.current = true;
      // 送信が済んだ入力は下書きとして残さない（次の新規出品に前回の内容を出さない）。
      try {
        if (draftKey !== null) window.sessionStorage.removeItem(draftKey);
      } catch {
        /* storage 不可でも遷移は続ける */
      }
      if (draftKey !== null) await waitForSave(photoSaver.discard(draftKey));
      router.push(`/cases/${created.id}?created=${alreadyExisted ? "existing" : "1"}`);
    } catch (err) {
      const isTimeout =
        err instanceof KdzNetworkError &&
        (err.cause as { name?: string } | null | undefined)?.name === "TimeoutError";
      // r10 M9: uploadCasePhoto/createCase に skipAuthRedirect を渡しているため、
      // 401/403 でも signOut・画面遷移は発生しない。ここで検知し、撮影済み写真・
      // 入力内容を保持したまま再送信を促す専用メッセージへ差し替える。
      // r10-review M5 是正: 403 のうち detail.code === "account_suspended"（利用停止）は
      // セッション切れではないため専用の停止案内に振り分ける。
      const isSuspended =
        err instanceof KdzApiError && err.status === 403 && err.code === "account_suspended";
      const isSessionExpired =
        !isSuspended && err instanceof KdzApiError && (err.status === 401 || err.status === 403);
      // 混雑・送信の時間切れは写真の形式の問題ではないため、サーバーの案内をそのまま出す。
      const isUploadBusy = err instanceof KdzApiError && [408, 429, 503].includes(err.status);
      // サーバーが今回の出品を断ったときだけ、キーを手放す。通信断・時間切れ・5xx は結果が不明なので残す。
      const wasRefused =
        submitPhase === "submit" && err instanceof KdzApiError && err.status < 500 && err.status !== 408;
      if (wasRefused && earlier === null) {
        unresolvedRef.current = null;
        if (draftKey !== null) void photoSaver.save(draftKey, photoSnapshot());
      }
      setAccountSuspended(isSuspended);
      // 401 だけを「ログインし直しが必要」にする（403 は送り直せる状態のままにする）。
      if (err instanceof KdzApiError && err.status === 401) {
        setRejectedToken(token);
        await endRejectedSession(token);
      }
      setError(
        isSuspended
          ? null
          : isTimeout
            ? "送信に時間がかかっています。しばらくしてからマイページをご確認ください。同じ内容で再送信しても重複登録されません"
            : isSessionExpired
              ? "ログインの有効期限が切れたため、送信できませんでした。出品はまだ完了していません。"
              : submitPhase === "upload" && isUploadBusy
                ? `${err.message} 入力内容と選んだ写真はこの画面に残っています。出品はまだ完了していません。`
              : submitPhase === "upload"
                ? "写真の送信に失敗しました。入力内容と選んだ写真はこの画面に残っています。通信状況をご確認のうえ、もう一度お試しください。繰り返し失敗する場合は、写真が JPEG・PNG・WebP 形式か、1枚のサイズが大きすぎないかをご確認ください。出品はまだ完了していません。"
                : toDisplayMessage(err, "送信に失敗しました。通信状況をご確認のうえ、もう一度お試しください。"),
      );
      setSubmitting(false);
      setProgress("");
    }
  }

  // 途中保存を読み終わるまで、撮影を始めさせない（読んだ内容と混ざらないように）。
  if (!sessionResolved || (authAction === "ok" && !accountChanged && !(draftReady && photosReady))) {
    return (
      <div className="create-page flow-bg">
        <div className="form-loading">
          <span className="spinning" role="status" aria-label="読み込んでいます">↻</span>
        </div>
      </div>
    );
  }

  const isEmptyStep1 = items.length === 0 && loosePhotos.length === 0;
  const unshotRooms = roomsNotShot(items);
  const numbers = itemNumbers(items);
  const looseVisible = showLooseSection || loosePhotos.length > 0;

  return (
    <div className="create-page flow-bg">
      {/* flow-header */}
      <div className="flow-header">
        <div className="flow-header-inner">
          <Link href="/" aria-label="カタヅケ トップへ">
            <KdzLogo size={18} />
          </Link>
          <div className="flow-steps">
            {STEPS.map((label, i) => {
              const cls = i < step ? "done" : i === step ? "active" : "";
              return (
                <div key={label} className={`flow-step ${cls}`.trim()}>
                  <div className="fs-dot">{i < step ? <Ic name="check" style={{ fontSize: 12, strokeWidth: 3 }} /> : i + 1}</div>
                  <div className="fs-label">{label}</div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <main id="main">
        <div className="flow-wrap">
          {accountSuspended && !contentHidden ? (
            <div className="auth-error" role="alert" style={{ marginBottom: 16 }}>
              <svg viewBox="0 0 24 24" style={{ width: 16, height: 16, fill: "none", stroke: "var(--danger)", strokeWidth: 2, strokeLinecap: "round", flexShrink: 0 }}>
                <circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" />
              </svg>
              <span>
                このアカウントは利用停止中のため送信できません。お問い合わせ窓口までご連絡ください。
                <Link href="/contact" style={{ marginLeft: 4, textDecoration: "underline" }}>
                  お問い合わせはこちら
                </Link>
              </span>
            </div>
          ) : null}
          {needsRelogin ? (
            <div id="create-relogin" className="hint-banner relogin-banner" role="alert">
              <Ic name="lock" className="hint-ic" />
              <div>
                <p>
                  <strong>
                    {token && sessionData?.accountType !== "user"
                      ? "業者アカウントに切り替わっています。"
                      : "ログインが切れました。"}
                  </strong>
                  入力内容と写真{totalPhotoCount}枚はこの画面に残っていて、ログインし直すと元どおり表示されます。このタブは閉じないでください。
                </p>
                <ol>
                  <li>「新しいタブでログインする」を押す（業者アカウントの表示が出たら、サインアウトする）</li>
                  <li>ログインできたら、このタブに戻る</li>
                  <li>このまま出品を続ける</li>
                </ol>
                <div className="relogin-actions">
                  <a href="/login" target="_blank" rel="noopener" className="btn btn-primary">
                    新しいタブでログインする
                  </a>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      void updateSession().then(() => setSessionChecked(true));
                    }}
                  >
                    ログインできたか確認する
                  </button>
                </div>
                {sessionChecked ? (
                  <p role="status">まだログインを確認できません。新しいタブでログインを済ませてから、もう一度押してください。</p>
                ) : null}
              </div>
            </div>
          ) : accountChanged ? (
            <div id="create-account-changed" className="hint-banner relogin-banner" role="alert">
              <Ic name="lock" className="hint-ic" />
              <div>
                <p>
                  <strong>最初とは別のアカウント（{maskEmail(draftIdentifier ?? "")}）でログインしています。</strong>
                  この画面には、最初のアカウントで入れた写真と住所が残っているため、表示していません。続けるときは、最初のアカウントでログインし直してください。
                </p>
                <div className="relogin-actions">
                  <button type="button" className="btn btn-primary" onClick={() => void switchBackToOwner()}>
                    最初のアカウントでログインし直す
                  </button>
                  <button type="button" className="btn btn-ghost" onClick={() => void discardPreviousInput()}>
                    写真と入力を破棄する
                  </button>
                </div>
              </div>
            </div>
          ) : releasedByLogout ? (
            <div id="create-released" className="hint-banner relogin-banner" role="alert">
              <Ic name="lock" className="hint-ic" />
              <div>
                <p>
                  <strong>ログアウトの操作があったため、止めています。</strong>
                  端末に保存していた写真は消しましたが、写真{totalPhotoCount}枚と入力内容は、まだこの画面に残っています。続けるときは、下のボタンを押してください。
                </p>
                <div className="relogin-actions">
                  <button type="button" className="btn btn-primary" onClick={() => void resumeAfterRelease()}>この画面で続ける</button>
                  <a href="/login" target="_blank" rel="noopener" className="btn btn-ghost">新しいタブでログインする</a>
                </div>
                {sessionChecked ? (
                  <p role="status">続けられませんでした。通信状況を確かめ、ログインが切れているときは新しいタブでログインしてから、もう一度押してください。</p>
                ) : null}
              </div>
            </div>
          ) : movedToOtherTab ? (
            <div id="create-moved" className="hint-banner relogin-banner" role="alert">
              <Ic name="lock" className="hint-ic" />
              <div>
                <p>
                  <strong>この画面での出品は止めています。</strong>
                  別のタブで出品の画面を開いたか、出品が済んだためです。続きは、別のタブで進めてください。
                </p>
                {confirmingReloadLoss > 0 ? (
                  <p>この画面にだけある写真{confirmingReloadLoss}枚は、続けると消えます。別のタブの内容を読み込みます。</p>
                ) : null}
                <div className="relogin-actions">
                  <button type="button" className="btn btn-primary" onClick={() => void continueInThisTab()}>
                    {confirmingReloadLoss > 0 ? `写真${confirmingReloadLoss}枚を消して続ける` : "この画面で続ける"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          {contentHidden ? null : (<>
          {earlierCase ? (
            <div id="create-earlier-case" className="hint-banner" role="alert">
              <Ic name="check" className="hint-ic" />
              <div>
                <p>
                  <strong>前回の送信で、すでに出品できていました{earlierCase.cancelled ? "（いまは取り下げ済みです）" : ""}。</strong>
                  後から直した内容や撮り足した写真は、前回の出品に入っていないことがあります。
                  {earlierCase.cancelled ? "" : "先に前回の出品をご確認ください（この画面の内容は残ります）。新しい出品として送ると、出品は2件になります。"}
                </p>
                <div className="relogin-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      allowLeaveRef.current = true;
                      router.push(`/cases/${earlierCase.id}?created=existing`);
                    }}
                  >
                    前回の出品を見る
                  </button>
                  <button type="button" className="btn btn-ghost" onClick={continueAsNewListing}>新しい出品として続ける</button>
                </div>
              </div>
            </div>
          ) : null}
          {autosaveFailed ? (
            <div id="create-autosave-failed" className="hint-banner" role="alert">
              <Ic name="camera" className="hint-ic" />
              <div>
                <p>
                  <strong>この端末に写真を保存できていません。</strong>
                  出品が終わるまで、この画面を閉じないでください。
                  {photoSaveStatus === "unavailable"
                    ? "前回の途中の写真がある場合は、読み込み直すと続きから始められることがあります。"
                    : "端末の空き容量が足りないことがあります。"}
                </p>
                {photoSaveStatus === "unavailable" && totalPhotoCount === 0 && !isPreparing ? (
                  <button type="button" className="link-button" onClick={() => window.location.reload()}>もう一度読み込む</button>
                ) : null}
              </div>
            </div>
          ) : null}
          {preparing ? (
            <div className="hint-banner" role="status">
              <span className="spinning" aria-hidden="true">↻</span>
              <span>
                写真を準備しています（{preparing.done}/{preparing.total}枚）。終わるまでこの画面のままお待ちください。
              </span>
            </div>
          ) : null}
          {restoredPhotos && step < 3 ? (
            <div id="create-restored" className="hint-banner" role="status">
              <Ic name="check" className="hint-ic" />
              <div>
                {restoredPhotos.photos > 0 ? (
                  <p>
                    <strong>前回の続きから始められます（品物{restoredPhotos.items}点・写真{restoredPhotos.photos}枚）。</strong>
                    番地・建物名は保存していないので、もう一度入力してください。
                  </p>
                ) : null}
                {restoredPhotos.missing > 0 ? <p>写真{restoredPhotos.missing}枚は読み込めませんでした。お手数ですが、撮り直してください。</p> : null}
                {restoredPhotos.unresolved ? (
                  <p>
                    前回は送信の途中で終わっています。すでに出品できていることがあるので、
                    <Link href="/cases">マイ案件一覧</Link>もご確認ください。このまま送っても、同じ出品が二重になることはありません。
                  </p>
                ) : null}
                {restoredPhotos.photos === 0 ? null : confirmingRestart ? (
                  <div className="relogin-actions">
                    <p>いまある写真{totalPhotoCount}枚を、すべて消します。元に戻せません。</p>
                    <button type="button" className="btn btn-ghost" disabled={isPreparing || submitting} onClick={() => void restartFromScratch()}>写真を消してやり直す</button>
                    <button type="button" className="btn btn-primary" onClick={() => setConfirmingRestart(false)}>続きから進める</button>
                  </div>
                ) : (
                  <button type="button" className="link-button" disabled={isPreparing || submitting} onClick={() => setConfirmingRestart(true)}>最初からやり直す</button>
                )}
              </div>
            </div>
          ) : draftRestored && step < 3 ? (
            <div
              role="status"
              style={{ marginBottom: 16, padding: "10px 14px", border: "1px solid var(--line)", background: "var(--pale-2)", fontSize: 13, lineHeight: 1.7, color: "var(--body)" }}
            >
              <span>
                前回の入力内容（利用目的・エリア・住居情報）を復元しました。番地・建物名は復元していないので、確認画面の前に入力し直してください。
              </span>
            </div>
          ) : null}
          {error && (
            <div className="auth-error" role="alert" style={{ marginBottom: 16 }}>
              <svg viewBox="0 0 24 24" style={{ width: 16, height: 16, fill: "none", stroke: "var(--danger)", strokeWidth: 2, strokeLinecap: "round", flexShrink: 0 }}>
                <circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" />
              </svg>
              {error}
            </div>
          )}

          {/* STEP 1: 写真（list モード） */}
          {step === 0 && mode.kind === "list" && (
            <div>
              <h2 className="step-title">一軒まるごと撮影</h2>
              {autosaveFailed ? null : (
                <p className="autosave-note">
                  撮った写真は、この端末に自動で保存します。途中で閉じても、{PHOTO_DRAFT_TTL_DAYS}日以内なら続きから撮れます（ログアウトすると消えます）。
                </p>
              )}
              <p className="step-desc">
                家の中の手放したい品物を、部屋ごとに1点ずつ撮っていきます。撮った品物は一軒分で1つのアルバムになり、業者はアルバム全体に買取総額で入札します（品物{ITEM_LIMIT}点・写真{CASE_PHOTO_LIMIT}枚まで）。
              </p>
              <div className="hint-banner" role="note">
                <Ic name="pin" className="hint-ic" />
                <span>
                  出品できるのは、{PREFECTURES.join("・")}の{PREFECTURES.length}都県にある品物だけです。ほかの地域では今のところ出品できませんので、写真を撮る前にご確認ください。
                </span>
              </div>

              {isEmptyStep1 ? (
                <>
                  {/* まとめ撮りのイメージ（人物の写らない品物の写真・小さめの横長）。最初の撮影ボタンの直前に置く */}
                  <figure className="kdz-photo kdz-photo--32 create-photo">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src="/img/v2/ex-lot-jikka.webp"
                      width={1536}
                      height={1024}
                      alt="まとめて出す品物を和室に並べた様子（まとめ撮りのイメージ）"
                      loading="lazy"
                      decoding="async"
                    />
                    <figcaption>まとめ撮りのイメージ（写真はイメージです）</figcaption>
                  </figure>
                  <button type="button" className="item-empty-cta" onClick={() => addNewItem(currentRoom)}>
                    <span className="pd-ic"><Ic name="camera" /></span>
                    <span className="pd-title">＋ 最初の品物を撮影する</span>
                  </button>
                </>
              ) : (
                <>
                  {items.length > 0 && (
                    groupByRoom(items).map((group) => (
                    <section key={group.room} aria-label={group.room}>
                    <h3 className="room-title">{group.room}<span>{group.items.length}点</span></h3>
                    <div className="item-list">
                      {group.items.map((it) => (
                        <div className="item-card" key={it.id}>
                          <div className="item-card-thumb">
                            {it.photos[0] ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={it.photos[0].previewUrl} alt="" />
                            ) : (
                              <Ic name="box" />
                            )}
                          </div>
                          <div className="item-card-info">
                            <p className="item-card-name">{it.name.trim() || `品物 ${numbers.get(it.id)}`}</p>
                            <p className="item-card-count">{it.photos.length} 枚</p>
                          </div>
                          <div className="item-card-actions">
                            <button type="button" onClick={() => editItem(it.id)} disabled={isPreparing}>編集</button>
                            <button type="button" onClick={() => deleteItem(it.id)} disabled={isPreparing}>削除</button>
                          </div>
                        </div>
                      ))}
                    </div>
                    </section>
                    ))
                  )}

                  {items.length > 0 && unshotRooms.length > 0 ? (
                    <p className="unshot-rooms" role="note">
                      まだ撮っていない部屋: {unshotRooms.join("、")}（手放す物がなければ、そのまま進めます）
                    </p>
                  ) : null}

                  <div className="item-list-actions">
                    <button
                      type="button"
                      className="btn-add-item"
                      onClick={() => addNewItem(currentRoom)}
                      disabled={isPreparing || items.length >= ITEM_LIMIT || totalPhotoCount >= CASE_PHOTO_LIMIT}
                    >
                      <Ic name="camera" />＋ 品物を追加
                    </button>
                  </div>

                  {looseVisible && (
                    <div className="form-card">
                      <p className="loose-section-title">まとめ撮影（品物を分けない写真）</p>
                      <label className="photo-drop">
                        <span className="pd-ic"><Ic name="camera" /></span>
                        <span className="pd-title">写真を撮影・選択</span>
                        <span className="pd-sub">JPEG / PNG / WebP</span>
                        <input
                          ref={looseInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          multiple
                          className="sr-only"
                          onChange={handleLooseFileChange}
                          disabled={isPreparing}
                        />
                      </label>
                      {loosePhotos.length > 0 && (
                        <div className="photo-grid">
                          {loosePhotos.map((p) => (
                            <div key={p.id} className="photo-thumb">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={p.previewUrl} alt="" />
                              <button type="button" className="photo-remove" onClick={() => removeLoosePhoto(p.id)} aria-label={`${p.file.name} を削除`}>
                                <Ic name="x" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* 撮影の案内と入札のコツ（文言は /photo-guide と同じ根拠に揃える） */}
              <section className="shoot-guide" aria-labelledby="shoot-guide-title">
                <h3 id="shoot-guide-title" className="sg-title">撮影の流れ</h3>
                <ol className="sg-flow">
                  <li><span className="sg-n">1</span><span>「最初の品物を撮影する」を押し、部屋を選んで、1つの品物を数枚撮る（全体 → 気になる部分のアップ → ロゴ・型番）</span></li>
                  <li><span className="sg-n">2</span><span>「次の品物を撮る」で同じ部屋の品物を続けて撮る。終わったら部屋を変えて、家の中をひと回りします</span></li>
                  <li><span className="sg-n">3</span><span>家じゅう撮れたら「次へ」。一軒分が1つのアルバムになり、業者は全体に買取総額で入札します</span></li>
                </ol>
                <h3 className="sg-title">入札額が上がる5つのコツ</h3>
                <ul className="sg-tips">
                  <li><b>明るい場所で撮る</b><span>窓際や照明の下で。フラッシュより自然光のほうがきれいに写り、業者が状態を判断しやすくなります。</span></li>
                  <li><b>全体と細部の両方を</b><span>引きの全体写真＋気になる部分のアップ。この組み合わせが最も評価されます。</span></li>
                  <li><b>ロゴ・型番・タグは接写</b><span>メーカーロゴや型番シールが読めると、業者が価格を調べやすく高い入札につながります。</span></li>
                  <li><b>傷・汚れは隠さず撮る</b><span>状態が正確に伝わるほど業者は安心して入札でき、引き取り時のトラブルも防げます。</span></li>
                  <li><b>付属品・電源ON状態も</b><span>箱・リモコン・充電器・説明書があれば一緒に。家電は電源が入った状態の写真があると買取額が変わります。</span></li>
                </ul>
                <p className="sg-more">
                  カテゴリ別のチェックリストは
                  <a href="/photo-guide" target="_blank" rel="noopener noreferrer">撮影ガイド</a>
                  へ（別タブで開きます。撮影中の内容は消えません）。
                </p>
              </section>
            </div>
          )}

          {/* STEP 1: 写真（shoot モード = 品物ごとの撮影） */}
          {step === 0 && mode.kind === "shoot" && currentItem && (
            <div>
              <button type="button" className="step1-back-link" onClick={exitShoot} disabled={isPreparing}>
                <Ic name="arrow" style={{ transform: "rotate(180deg)" }} />一覧へ戻る
              </button>
              <h2 className="step-title">品物の写真（{currentItemIndex + 1}点目）</h2>
              {/* 続けて撮る2点目からは、説明を省いてすぐ撮れるようにする。 */}
              {currentItemIndex === 0 ? (
                <>
                  <p className="step-desc">全方位・傷や汚れのアップを含めて撮影してください。写真は JPEG・PNG・WebP 形式に対応しています（iPhone で選べない場合は、設定の「カメラ」→「フォーマット」を「互換性優先」にしてください）。</p>
                  <p className="shoot-hint">
                    <b>撮る順番:</b> ①明るい場所で全体 → ②傷・汚れのアップ → ③ロゴ・型番・タグ → ④付属品（箱・リモコン・充電器）。家電は電源が入った状態も1枚。
                  </p>
                </>
              ) : null}
              <div className="form-card">
                <div className="field">
                  <span className="room-label" id="room-label">部屋</span>
                  <div className="room-chips" role="group" aria-labelledby="room-label">
                    {ROOMS.map((room) => (
                      <button
                        key={room}
                        type="button"
                        className={`room-chip${currentItem.room === room ? " selected" : ""}`}
                        aria-pressed={currentItem.room === room}
                        onClick={() => changeRoom(currentItem.id, room)}
                      >
                        {room}
                      </button>
                    ))}
                  </div>
                  <p className="unshot-rooms">いまいる部屋を選んでください。部屋の名前は、入札前の業者にも見えます。</p>
                </div>
                <div className="field">
                  <label htmlFor="itemName">
                    品物名<span className="opt">任意</span>
                  </label>
                  <input
                    id="itemName"
                    type="text"
                    maxLength={40}
                    value={currentItem.name}
                    onChange={(e) => renameItem(currentItem.id, e.target.value)}
                    placeholder="例: 洗濯機 / ソファ / ゴルフクラブ"
                  />
                  <p className="item-name-warn">
                    <Ic name="lock" />個人情報・連絡先は入力しないでください
                  </p>
                </div>

                <label className="photo-drop">
                  <span className="pd-ic"><Ic name="camera" /></span>
                  <span className="pd-title">写真を撮影・選択</span>
                  <span className="pd-sub">JPEG / PNG / WebP・最大{ITEM_PHOTO_LIMIT}枚</span>
                  <input
                    ref={itemInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    multiple
                    className="sr-only"
                    onChange={handleItemFileChange}
                    disabled={isPreparing}
                  />
                </label>

                {currentItem.photos.length > 0 && (
                  <div className="photo-grid">
                    {currentItem.photos.map((p) => (
                      <div key={p.id} className="photo-thumb">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={p.previewUrl} alt="" />
                        <button
                          type="button"
                          className="photo-remove"
                          onClick={() => removePhotoFromItem(currentItem.id, p.id)}
                          aria-label={`${p.file.name} を削除`}
                        >
                          <Ic name="x" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div className="photo-quality-hint">
                  <Ic name="spark" />
                  <div className="pqh-body">
                    <p className="pqh-lead"><strong>高評価のコツ：</strong>この3つを意識すると見積もり精度が上がります。</p>
                    <ul className="pqh-checklist">
                      {HINT_ITEMS.map((h) => (
                        <li key={h.key}>
                          <Ic name={h.icon} />{h.label}
                        </li>
                      ))}
                    </ul>
                    <Link href="/photo-guide" className="pqh-more" target="_blank" rel="noopener noreferrer">
                      撮影のコツを詳しく見る<Ic name="arrow" />
                    </Link>
                  </div>
                </div>

                <button type="button" className="item-delete-link" onClick={deleteCurrentItem} disabled={isPreparing}>
                  この品物を削除
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: 利用目的 */}
          {step === 1 && (
            <div>
              <h2 className="step-title">ご利用目的を選択</h2>
              <p className="step-desc">あてはまるものを選んでください。業者のマッチングに使用します。</p>
              <div className="form-card">
                <div className="purpose-grid" role="group" aria-label="ご利用目的">
                  {PURPOSES.map((p) => (
                    <button key={p} type="button" className={`purpose-card${purpose === p ? " selected" : ""}`} aria-pressed={purpose === p} onClick={() => setPurpose(p)}>
                      {p}
                      {purpose === p ? <Ic name="check" /> : null}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* STEP 3: 住居情報 */}
          {step === 2 && (
            <div>
              <h2 className="step-title">住居情報を入力</h2>
              <p className="step-desc">
                番地・建物名は業者決定まで開示されません（市区町村までを業者に提示します）。
                出品の対応エリアは東京都・神奈川県・埼玉県・千葉県の4都県のみです。
              </p>
              <div className="form-card">
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="create-prefecture">都道府県</label>
                    <div className="select-wrap">
                      <select id="create-prefecture" value={prefecture} onChange={(e) => setPrefecture(e.target.value)}>
                        {PREFECTURES.map((p) => <option key={p} value={p}>{p}</option>)}
                      </select>
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor="create-city">市区町村<span className="req">必須</span></label>
                    <input id="create-city" type="text" required maxLength={64} value={city} onChange={(e) => setCity(e.target.value)} placeholder="世田谷区" />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="create-address">番地・建物名・部屋番号<span className="opt">任意・業者決定後に開示</span></label>
                  <input id="create-address" type="text" maxLength={200} value={addressDetail} onChange={(e) => setAddressDetail(e.target.value)} placeholder="桜丘1-2-3 メゾン桜 101号室" />
                </div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="create-housing-type">住居タイプ</label>
                    <div className="select-wrap">
                      <select id="create-housing-type" value={housingType} onChange={(e) => setHousingType(e.target.value)}>
                        {HOUSING_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor="create-floor-plan">間取り</label>
                    <div className="select-wrap">
                      <select id="create-floor-plan" value={floorPlan} onChange={(e) => setFloorPlan(e.target.value)}>
                        {FLOOR_PLANS.map((f) => <option key={f} value={f}>{f}</option>)}
                      </select>
                    </div>
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="create-floor-number">階数</label>
                    <input id="create-floor-number" type="number" min={0} max={100} value={floorNumber} onChange={(e) => setFloorNumber(e.target.value)} placeholder="3" />
                  </div>
                  <div className="field">
                    <label htmlFor="ev">エレベーター</label>
                    <div className="check-row">
                      <input type="checkbox" id="ev" checked={hasElevator} onChange={(e) => setHasElevator(e.target.checked)} />
                      <label htmlFor="ev">エレベーターあり（なし・わからない場合はチェック不要）</label>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* STEP 4: 確認 */}
          {step === 3 && (
            <div>
              <h2 className="step-title">内容を確認</h2>
              <p className="step-desc">この内容で出品します。送信すると、登録業者へ公開されます。名前を入れていない品物には、写真をもとに名前が自動で付きます。あとから直せます。</p>
              <div className="form-card">
                {[
                  [
                    "品物・写真",
                    totalItemCount > 0 ? `品物 ${totalItemCount} 点 / 写真 ${totalPhotoCount} 枚` : `写真 ${totalPhotoCount} 枚`,
                  ],
                  ["利用目的", purpose],
                  ["エリア", `${prefecture} ${city}`],
                  ["番地・建物名・部屋番号", addressDetail || "（未入力・任意）"],
                  ["住居", `${housingType} / ${floorPlan}`],
                  ["階数", floorNumber ? `${floorNumber}階` : "（未入力）"],
                  ["エレベーター", hasElevator ? "あり" : "（チェックなし）"],
                ].map(([k, v]) => (
                  <div key={k} className="confirm-row"><span className="lbl">{k}</span><span className="val">{v}</span></div>
                ))}
              </div>
              {items.length > 0 && (
                <div className="form-card">
                  <p className="confirm-item-list-title">品物一覧</p>
                  <ul className="confirm-item-list">
                    {groupByRoom(items).flatMap((group) => group.items).map((it) => (
                      <li key={it.id}>
                        <span>{it.room}・{it.name.trim() || `品物 ${numbers.get(it.id)}`}</span>
                        <span className="confirm-item-list-count">{it.photos.length}枚</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="hint-banner">
                <Ic name="lock" className="hint-ic" />
                <span>住所詳細・連絡先は業者決定まで開示されません。業者に見えるのは写真・品目・撮った部屋・利用目的・地域（都道府県・市区町村）・住居情報などの出品内容のみです。</span>
              </div>
              <div className="hint-banner">
                <Ic name="camera" className="hint-ic" />
                <span>
                  名前を入れていない品物の写真は、名前を自動で付けるためにGoogle（米国）のAIサービスへ送られます（位置情報は取り除きます）。人の顔・書類・宛名などが写っていないかご確認ください。詳しくは
                  <a href="/privacy" target="_blank" rel="noopener noreferrer">プライバシーポリシー</a>
                  をご覧ください（別タブで開きます）。
                </span>
              </div>
              <div className="hint-banner">
                <Ic name="clock" className="hint-ic" />
                <span>送信後、写真をもとにした名前づけは案件の画面で進みます（通常1〜2分）。この画面での待ち時間はありません。</span>
              </div>
              <label className="pqh-confirm whole-house-confirm">
                <input
                  type="checkbox"
                  checked={wholeHouseConfirmed}
                  onChange={(e) => setWholeHouseConfirmed(e.target.checked)}
                  disabled={submitting}
                />
                <span>家の中の手放したい品物をまるごと登録し、状態がわかる写真を撮りました。人の顔・書類・宛名は写っていません</span>
              </label>
              {submitting && (
                <div className="hint-banner" role="status">
                  <Ic name="clock" className="hint-ic" />
                  <span>送信しています…この画面を閉じないでください。</span>
                </div>
              )}
            </div>
          )}
          </>)}
        </div>
      </main>

      {/* flow-footer */}
      {contentHidden ? null : (
      <div className="flow-footer">
        <div className="inner">
          {step === 0 && mode.kind === "shoot" ? (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
              <div className="shoot-actions">
                <button
                  type="button"
                  className="btn-flow-back"
                  onClick={exitShoot}
                  disabled={isPreparing || !currentItem || currentItem.photos.length === 0}
                >
                  撮影を終える
                </button>
                <button
                  type="button"
                  className="btn-flow-next"
                  onClick={() => currentItem && shootNextItem(currentItem.room)}
                  disabled={
                    isPreparing ||
                    !currentItem ||
                    currentItem.photos.length === 0 ||
                    items.length >= ITEM_LIMIT ||
                    totalPhotoCount >= CASE_PHOTO_LIMIT
                  }
                >
                  次の品物を撮る<Ic name="arrow" />
                </button>
              </div>
              {currentItem && currentItem.photos.length === 0 ? (
                <p className="field-error" style={{ margin: 0 }} role="status">
                  写真を1枚以上追加してください
                </p>
              ) : items.length >= ITEM_LIMIT || totalPhotoCount >= CASE_PHOTO_LIMIT ? (
                <p className="field-error" style={{ margin: 0 }} role="status">
                  上限（品物{ITEM_LIMIT}点・写真{CASE_PHOTO_LIMIT}枚）に達しました
                </p>
              ) : null}
            </div>
          ) : (
            <>
              {step > 0 && (
                <button type="button" className="btn-flow-back" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={submitting || isPreparing}>
                  戻る
                </button>
              )}
              {step < STEPS.length - 1 ? (
                step === 2 ? (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                    <button type="button" className="btn-flow-next" onClick={() => canNext() && setStep((s) => s + 1)} disabled={!canNext()}>
                      次へ<Ic name="arrow" />
                    </button>
                    {!canNext() && (
                      <p className="field-error" style={{ margin: 0 }} role="status">
                        市区町村を入力してください
                      </p>
                    )}
                  </div>
                ) : (
                  <button type="button" className="btn-flow-next" onClick={() => canNext() && setStep((s) => s + 1)} disabled={!canNext()}>
                    次へ<Ic name="arrow" />
                  </button>
                )
              ) : (
                <button type="button" className="btn-flow-next" onClick={submit} disabled={submitting || !wholeHouseConfirmed}>
                  {submitting ? (
                    <><span className="spinning">↻</span> {progress || "送信中…"}</>
                  ) : (
                    <>この内容で出品する<Ic name="arrow" /></>
                  )}
                </button>
              )}
            </>
          )}
        </div>
      </div>
      )}

      {/* 離脱確認モーダル（ブラウザバック検知時。beforeunload はブラウザ標準ダイアログに委ねる） */}
      {leaveConfirmOpen && (
        <div
          className="leave-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) cancelLeave();
          }}
        >
          <div className="leave-modal" role="dialog" aria-modal="true" aria-label="ページを離れる確認">
            <h3>{photoSaveStatus === "saved" && !isPreparing ? "まだ出品していません" : "入力中の内容が失われます"}</h3>
            <p>
              {photoSaveStatus === "saved" && !isPreparing
                ? `撮影した写真と品物はこの端末に保存しています。${PHOTO_DRAFT_TTL_DAYS}日以内に出品の画面を開くと、続きから始められます。番地・建物名だけは、もう一度入力してください。`
                : "撮影した写真・品物情報はまだ送信されていません。このままページを離れると、入力内容がすべて失われます。"}
            </p>
            <div className="leave-modal-actions">
              <button type="button" className="btn-flow-back" onClick={confirmLeave}>
                ページを離れる
              </button>
              <button type="button" className="btn-flow-next" onClick={cancelLeave}>
                入力を続ける
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

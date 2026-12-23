/** 撮影内容の途中保存（lib/create-photo-draft.ts）の保存先。ブラウザの IndexedDB。 */
import {
  PHOTO_DRAFT_TTL_MS,
  PhotoDraftClaimLostError,
  parseManifest,
  type ClaimHolder,
  type PhotoDraftManifest,
  type PhotoDraftStore,
} from "./create-photo-draft.ts";

const DB_NAME = "kdz-create-draft";
const DB_VERSION = 1;
const MANIFESTS = "manifests";
const PHOTOS = "photos";
/** どのタブが書いてよいか（{ owner, session, at }）。 */
const CLAIMS = "claims";
/** 返事が来ないブラウザで、画面を止めないための上限。 */
const OPEN_TIMEOUT_MS = 3_000;
const TX_TIMEOUT_MS = 10_000;
/** 消去が終わらないまま画面が移ったときの印。次に開いたときに消し直す。 */
const WIPE_PENDING_KEY = "kdz:photo-wipe-pending";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB が使えません"));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error("IndexedDB を開けませんでした（時間切れ）"));
    }, OPEN_TIMEOUT_MS);
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(MANIFESTS, { keyPath: "owner" });
      request.result.createObjectStore(PHOTOS, { keyPath: ["owner", "id"] });
      request.result.createObjectStore(CLAIMS, { keyPath: "owner" });
    };
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(request.result);
    };
    request.onerror = () => {
      settled = true;
      clearTimeout(timer);
      reject(request.error ?? new Error("IndexedDB を開けませんでした"));
    };
  });
}

/**
 * 1 つの取引で処理する。結果は `work` に渡す `done` で返し、取引が確定してから受け取る。
 * 開いたままだと背景のタブで止まることがあるため、毎回開いて閉じる。
 */
async function run<T>(
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction, done: (value: T) => void, fail: (error: Error) => void) => void,
): Promise<T | undefined> {
  const db = await openDb();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction([MANIFESTS, PHOTOS, CLAIMS], mode);
      let result: T | undefined;
      let failure: Error | null = null;
      const fail = (error: Error) => {
        failure = error;
        try {
          tx.abort();
        } catch {
          reject(error);
        }
      };
      timer = setTimeout(() => {
        fail(new Error("IndexedDB の処理が終わりませんでした（時間切れ）"));
        reject(failure);
      }, TX_TIMEOUT_MS);
      // 書き込みは確定（oncomplete）まで待つ。容量不足は abort で届く。
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("IndexedDB の処理が取り消されました"));
      work(tx, (value) => (result = value), fail);
    });
  } finally {
    clearTimeout(timer);
    db.close();
  }
}

interface Claim {
  owner: string;
  session: string;
  at: number;
}
function withClaim(tx: IDBTransaction, owner: string, session: string, then: (holder: ClaimHolder) => void): void {
  const request = tx.objectStore(CLAIMS).get(owner) as IDBRequest<Claim | undefined>;
  request.onsuccess = () => {
    if (!request.result) then("none");
    else then(request.result.session === session ? "own" : "other");
  };
}
function putClaim(tx: IDBTransaction, owner: string, session: string): void {
  const claim: Claim = { owner, session, at: Date.now() };
  tx.objectStore(CLAIMS).put(claim);
}

/** 持ち主の全写真（キーは [owner, id]。配列は文字列より後ろに並ぶため、上限に [] を使う）。 */
function ownerRange(owner: string): IDBKeyRange {
  return IDBKeyRange.bound([owner], [owner, []]);
}
function deleteDraft(tx: IDBTransaction, owner: string): void {
  tx.objectStore(MANIFESTS).delete(owner);
  tx.objectStore(PHOTOS).delete(ownerRange(owner));
}

export const photoDraftIdb: PhotoDraftStore = {
  async claim(owner, session, mode) {
    await settlePendingWipe();
    const result = await run<ClaimHolder>("readwrite", (tx, done) => {
      withClaim(tx, owner, session, (holder) => {
        if (holder !== "other" || mode === "takeover") putClaim(tx, owner, session);
        done(holder);
      });
    });
    return result!;
  },
  async holder(owner, session) {
    const result = await run<ClaimHolder>("readonly", (tx, done) => {
      withClaim(tx, owner, session, done);
    });
    return result!;
  },
  getManifest: (owner) =>
    run<unknown>("readonly", (tx, done) => {
      const request = tx.objectStore(MANIFESTS).get(owner);
      request.onsuccess = () => done(request.result);
    }),
  async getPhotos(owner, ids) {
    const photos: unknown[] = new Array(ids.length);
    await run<void>("readonly", (tx) => {
      ids.forEach((id, i) => {
        const request = tx.objectStore(PHOTOS).get([owner, id]);
        request.onsuccess = () => {
          photos[i] = request.result;
        };
      });
    });
    return photos;
  },
  async commit(session, manifest, { put, deleteIds = [] }) {
    await run<void>("readwrite", (tx, _done, fail) => {
      withClaim(tx, manifest.owner, session, (holder) => {
        if (holder !== "own") return fail(new PhotoDraftClaimLostError(holder));
        for (const id of deleteIds) tx.objectStore(PHOTOS).delete([manifest.owner, id]);
        if (put) tx.objectStore(PHOTOS).put(put);
        tx.objectStore(MANIFESTS).put(manifest);
      });
    });
  },
  async clearOwner(owner, session, force = false) {
    const result = await run<boolean>("readwrite", (tx, done) => {
      withClaim(tx, owner, session, (holder) => {
        if (holder === "other" && !force) return done(false);
        deleteDraft(tx, owner);
        putClaim(tx, owner, session);
        done(true);
      });
    });
    return result!;
  },
};

async function clearAll(): Promise<void> {
  await run<void>("readwrite", (tx) => {
    for (const name of [CLAIMS, MANIFESTS, PHOTOS]) tx.objectStore(name).clear();
  });
}

function wipePending(change?: "set" | "remove"): boolean {
  try {
    if (change === "set") window.localStorage.setItem(WIPE_PENDING_KEY, "1");
    if (change === "remove") window.localStorage.removeItem(WIPE_PENDING_KEY);
    return window.localStorage.getItem(WIPE_PENDING_KEY) !== null;
  } catch {
    return false;
  }
}
/** 前のログアウトで消しきれなかった分を消す。 */
async function settlePendingWipe(): Promise<void> {
  if (!wipePending()) return;
  await clearAll();
  wipePending("remove");
}
/** 消し残しがあれば消す。どのページを開いたときも呼ぶ（印が無ければ何もしない）。 */
export function retryPendingPhotoWipe(): void {
  settlePendingWipe().catch((storeError) => {
    console.warn("[create] 途中保存を消せませんでした", storeError);
  });
}

/** 端末にある途中保存を、全利用者分まとめて消す（ログアウト・退会）。失敗しても例外は投げない。 */
export async function clearAllPhotoDrafts(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  wipePending("set");
  try {
    // 印は消し直しの補助。localStorage に書けなくても、消去は必ず行う。
    await clearAll();
    wipePending("remove");
  } catch (storeError) {
    console.warn("[create] 途中保存を消せませんでした。次に開いたときに消し直します", storeError);
  }
}

/** 期限の切れた途中保存を消す（画面を開いたついでに呼ぶ。失敗しても画面は止めない）。 */
export function purgeExpiredPhotoDrafts(): void {
  if (typeof indexedDB === "undefined") return;
  settlePendingWipe()
    .then(() =>
      run<void>("readwrite", (tx) => {
        const now = Date.now();
        const manifests = tx.objectStore(MANIFESTS).getAll() as IDBRequest<PhotoDraftManifest[]>;
        manifests.onsuccess = () => {
          const live = manifests.result.filter((m) => parseManifest(m, m.owner, now) !== null);
          const liveOwners = new Set(live.map((m) => m.owner));
          for (const m of manifests.result) if (!liveOwners.has(m.owner)) deleteDraft(tx, m.owner);
          // 一覧と写真は必ず同じ取引で書くので、一覧に無い写真は使われていない。
          const listed = new Set(live.flatMap((m) => m.items.flatMap((it) => it.photoIds.map((id) => `${m.owner} ${id}`))));
          const claims = tx.objectStore(CLAIMS).getAll() as IDBRequest<Claim[]>;
          claims.onsuccess = () => {
            for (const claim of claims.result) {
              const isOld = !(now - claim.at <= PHOTO_DRAFT_TTL_MS);
              if (isOld && !liveOwners.has(claim.owner)) tx.objectStore(CLAIMS).delete(claim.owner);
            }
          };
          const keys = tx.objectStore(PHOTOS).getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result as [string, string][]) {
              if (!listed.has(`${key[0]} ${key[1]}`)) tx.objectStore(PHOTOS).delete(key);
            }
          };
        };
      }),
    )
    .catch((storeError) => {
      console.warn("[create] 期限切れの途中保存を消せませんでした", storeError);
    });
}

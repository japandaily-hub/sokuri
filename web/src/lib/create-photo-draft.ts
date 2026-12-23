/**
 * 出品作成（/create）の撮影内容を、端末の中（IndexedDB）に途中保存する。
 * 一軒分の撮影は時間がかかり、途中でタブが閉じる・端末が落ちると全部撮り直しになるため。
 *
 * - サーバーには送らない。持ち主は利用者のハッシュ付きキー（lib/user-local-state.ts）で分け、別の
 *   アカウントには見せない。番地・連絡先・同意は保存しない（create-draft.ts と同じ方針）。
 * - 出品の完了・ログアウト・退会で消す。残っても {@link PHOTO_DRAFT_TTL_MS} を過ぎたら消す。
 * - 同じ人が複数のタブで開いたら、最後に開いたタブだけが書ける（claim）。ログアウトの消去は claim も
 *   外すので、消した後に、動いていた保存が書き戻すことはない。
 * - 写真は ArrayBuffer で持つ（iOS Safari は IndexedDB の Blob を後から読めなくなることがある）。
 */
import { CASE_PHOTO_LIMIT, ITEM_LIMIT, ITEM_PHOTO_LIMIT, ROOMS, type Room } from "./rooms.ts";
import { randomUuid } from "./random-uuid.ts";

export const PHOTO_DRAFT_TTL_DAYS = 7;
export const PHOTO_DRAFT_TTL_MS = PHOTO_DRAFT_TTL_DAYS * 24 * 60 * 60 * 1000;
export const PHOTO_DRAFT_VERSION = 1;
/** 品物名の上限（create の maxLength と一致）。 */
export const ITEM_NAME_MAX = 40;
/** 1 枚の大きさの上限（katadzuke-api の MAX_PHOTO_UPLOAD_BYTES と一致）。 */
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** 端末の時計のずれとして許す幅。これより未来の日時は壊れた記録として扱う。 */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** 一度に読む写真の枚数（1 枚ずつ開き直すと遅く、全部を一度に読むとメモリを使いすぎる）。 */
const LOAD_BATCH = 20;
/** 続けてこの回数書けなければ、残りは次の変更まで試さない（容量不足で全枚数を空回りさせない）。 */
const MAX_CONSECUTIVE_FAILURES = 3;

export interface DraftPhotoSnapshot {
  id: string;
  file: File;
  sourceKey: string;
}
export interface DraftItemSnapshot {
  id: string;
  name: string;
  room: Room;
  photos: DraftPhotoSnapshot[];
}
export interface PhotoDraftSnapshot {
  items: DraftItemSnapshot[];
  currentRoom: Room;
  /** 住居情報などの下書き（serializeCreateDraft の文字列）。タブを閉じると sessionStorage は消えるため一緒に持つ。 */
  text: string;
  /** 送信を始めて、結果がまだわからない出品。無ければ null。 */
  unresolved: UnresolvedSubmission | null;
}
/** 続きから送り直すときに同じキーを使い、同じ出品が二重にできないようにする。 */
export interface UnresolvedSubmission {
  key: string;
  /**
   * このキーで送った内容のハッシュ（送った順・重複なし）。すでに出品できていたとき、いまの内容と
   * 同じかを見分ける。番地は含めない（端末のデータから番地を推測できないように）。
   */
  fingerprints: string[];
}

export interface PhotoDraftManifest {
  owner: string;
  v: number;
  items: { id: string; name: string; room: Room; photoIds: string[] }[];
  currentRoom: Room;
  text: string;
  unresolved: UnresolvedSubmission | null;
  updatedAt: number;
}
export interface StoredPhoto {
  owner: string;
  id: string;
  bytes: ArrayBuffer;
  type: string;
  name: string;
  lastModified: number;
  sourceKey: string;
}

/** 書く権利の持ち主。none=ログアウトなどで消去された */
export type ClaimHolder = "own" | "none" | "other";
/** 権利が無いため書けなかった。 */
export class PhotoDraftClaimLostError extends Error {
  readonly holder: ClaimHolder;
  constructor(holder: ClaimHolder) {
    super("途中保存は、ほかの画面に移ったか、消去されています");
    this.name = "PhotoDraftClaimLostError";
    this.holder = holder;
  }
}

/** 保存先。本番は IndexedDB、テストはメモリ。各操作は 1 つの取引で行う。 */
export interface PhotoDraftStore {
  /**
   * 書き込む権利を取る。takeover はほかのタブからでも取る。resume は空いているときだけ取る。
   * @returns 取る前の持ち主
   */
  claim(owner: string, session: string, mode: "takeover" | "resume"): Promise<ClaimHolder>;
  holder(owner: string, session: string): Promise<ClaimHolder>;
  getManifest(owner: string): Promise<unknown>;
  getPhotos(owner: string, ids: readonly string[]): Promise<unknown[]>;
  /** 一覧と写真の増減をまとめて書く。権利が無ければ {@link PhotoDraftClaimLostError}。 */
  commit(
    session: string,
    manifest: PhotoDraftManifest,
    change: { put?: StoredPhoto; deleteIds?: readonly string[] },
  ): Promise<void>;
  /**
   * 途中保存を消す。書く権利は session に残す（出品が済んだ後に、前のタブが同じ写真を書き戻さないように）。
   * force でなければ、ほかのタブが権利を持っているときは消さない。
   * @returns 消したら true
   */
  clearOwner(owner: string, session: string, force?: boolean): Promise<boolean>;
}

/** 更新日時が期限内か（未来すぎる・数でないものは期限切れとして扱う）。 */
export function isLiveTimestamp(updatedAt: unknown, now: number): boolean {
  return (
    typeof updatedAt === "number" &&
    Number.isFinite(updatedAt) &&
    now - updatedAt <= PHOTO_DRAFT_TTL_MS &&
    updatedAt - now <= CLOCK_SKEW_MS
  );
}

/** 保存された一覧を検証する。壊れている・期限切れ・許可リスト外の値を含むなら null。 */
export function parseManifest(value: unknown, owner: string, now: number): PhotoDraftManifest | null {
  if (value === null || typeof value !== "object") return null;
  const m = value as Partial<PhotoDraftManifest>;
  if (m.v !== PHOTO_DRAFT_VERSION || m.owner !== owner || !isLiveTimestamp(m.updatedAt, now)) return null;
  if (typeof m.text !== "string") return null;
  if (m.unresolved !== null) {
    if (typeof m.unresolved !== "object" || !/^[0-9a-f-]{36}$/.test(String(m.unresolved.key))) return null;
    if (!Array.isArray(m.unresolved.fingerprints)) return null;
    if (!m.unresolved.fingerprints.every((value) => typeof value === "string")) return null;
  }
  const isRoom = (room: unknown): room is Room => (ROOMS as readonly unknown[]).includes(room);
  if (!isRoom(m.currentRoom) || !Array.isArray(m.items) || m.items.length > ITEM_LIMIT) return null;
  let photoCount = 0;
  for (const item of m.items) {
    if (typeof item?.id !== "string" || typeof item.name !== "string" || item.name.length > ITEM_NAME_MAX) return null;
    if (!isRoom(item.room) || !Array.isArray(item.photoIds) || item.photoIds.length > ITEM_PHOTO_LIMIT) return null;
    if (!item.photoIds.every((id) => typeof id === "string")) return null;
    photoCount += item.photoIds.length;
  }
  return photoCount > CASE_PHOTO_LIMIT ? null : (m as PhotoDraftManifest);
}

/** 保存された写真を検証して File に戻す。画像でない・壊れているなら null。 */
function restorePhoto(value: unknown, id: string): DraftPhotoSnapshot | null {
  if (value === null || typeof value !== "object") return null;
  const p = value as Partial<StoredPhoto>;
  if (p.id !== id || !(p.bytes instanceof ArrayBuffer) || typeof p.name !== "string") return null;
  if (typeof p.sourceKey !== "string" || typeof p.lastModified !== "number") return null;
  if (p.bytes.byteLength === 0 || p.bytes.byteLength > PHOTO_MAX_BYTES) return null;
  // 形式が空の写真（ブラウザが判定できない）は撮影時と同じく通す。画像以外は開かせない。
  if (!["", "image/jpeg", "image/png", "image/webp"].includes(p.type as string)) return null;
  return {
    id,
    sourceKey: p.sourceKey,
    file: new File([p.bytes], p.name, { type: p.type, lastModified: p.lastModified }),
  };
}

export interface LoadedPhotoDraft extends PhotoDraftSnapshot {
  /** 一覧にはあるのに読めなかった写真の枚数。 */
  missing: number;
}

/** 一覧が指す写真を読む。写真が 1 枚も無い品物は除く。何も残っていなければ null。 */
async function loadPhotos(store: PhotoDraftStore, manifest: PhotoDraftManifest): Promise<LoadedPhotoDraft | null> {
  const ids = manifest.items.flatMap((item) => item.photoIds);
  const photos = new Map<string, DraftPhotoSnapshot>();
  for (let i = 0; i < ids.length; i += LOAD_BATCH) {
    const batch = ids.slice(i, i + LOAD_BATCH);
    const values = await store.getPhotos(manifest.owner, batch);
    batch.forEach((id, n) => {
      const photo = restorePhoto(values[n], id);
      if (photo) photos.set(id, photo);
    });
  }
  if (ids.length === 0) return null;
  const items = manifest.items
    .map((item) => ({
      id: item.id,
      name: item.name,
      room: item.room,
      photos: item.photoIds.flatMap((id) => photos.get(id) ?? []),
    }))
    .filter((item) => item.photos.length > 0);
  return {
    items,
    currentRoom: manifest.currentRoom,
    text: manifest.text,
    unresolved: manifest.unresolved,
    missing: ids.length - photos.size,
  };
}

/**
 * idle=まだ何も無い / saving / saved / failed=一部を書けていない（次の変更で書き直す）
 * unavailable=端末の保存を使えない（前回の分を上書きしないよう、何も書かない）
 * released=ログアウトなどで消去された（同じ人がログインし直すか、続ける操作をしたら resume で書き直す）
 * lost=ほかのタブに移った、またはほかのタブで出品が済んだ
 */
export type PhotoDraftStatus = "idle" | "saving" | "saved" | "failed" | "unavailable" | "released" | "lost";

/** 一覧の中身（日時を除く）。 */
function contentOf({ items, currentRoom, text, unresolved }: PhotoDraftManifest): string {
  return JSON.stringify([items, currentRoom, text, unresolved]);
}

/** 撮影内容の途中保存。書いている間に来た変更は、最新の 1 つだけを次に書く。 */
export class PhotoDraftSaver {
  private readonly store: PhotoDraftStore;
  private readonly onStatus: (status: PhotoDraftStatus) => void;
  private readonly session: string;
  private status: PhotoDraftStatus = "idle";
  /** 書いてよい持ち主。null の間は何も書かない。 */
  private owner: string | null = null;
  private savedIds = new Set<string>();
  private pending: PhotoDraftSnapshot | null = null;
  /** 最後に受け取った内容。書けない間に来た分も、再開したら書く。 */
  private latest: { owner: string; snapshot: PhotoDraftSnapshot } | null = null;
  /** 最後に書いた一覧（同じ内容なら書かない。開いただけで期限を延ばさないため）。 */
  private written: string | null = null;
  private running: Promise<void> | null = null;

  constructor(
    store: PhotoDraftStore,
    onStatus: (status: PhotoDraftStatus) => void = () => {},
    session: string = randomUuid(),
  ) {
    this.store = store;
    this.onStatus = onStatus;
    this.session = session;
  }

  /** 画面を開いたとき。書く権利をこのタブに移し、前回の撮影内容を返す。 */
  async start(owner: string, now: number = Date.now()): Promise<LoadedPhotoDraft | null> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.store.claim(owner, this.session, "takeover");
        const raw = await this.store.getManifest(owner);
        const manifest = parseManifest(raw, owner, now);
        if (raw !== undefined && manifest === null) {
          // 期限切れ・壊れた記録は、写真ごと消してから始める。
          await this.store.clearOwner(owner, this.session);
        }
        const loaded = manifest === null ? null : await loadPhotos(this.store, manifest);
        this.savedIds = new Set(loaded?.items.flatMap((item) => item.photos.map((p) => p.id)));
        this.written = manifest !== null && loaded?.missing === 0 ? contentOf(manifest) : null;
        this.owner = owner;
        this.setStatus("idle");
        return loaded;
      } catch (storeError) {
        if (attempt < 2) continue;
        // 読めなかっただけで前回の分は残っているかもしれない。上書きしないよう、以後は書かない。
        console.warn("[create] 途中保存を読み込めませんでした", storeError);
        this.owner = null;
        this.setStatus("unavailable");
        return null;
      }
    }
  }

  /** 同じ人のログインを確かめたとき。ログアウトで消えていたら、画面にある内容を書き直す。 */
  async resume(owner: string): Promise<void> {
    if (this.status === "unavailable" || this.status === "lost") return;
    try {
      const holder = await this.store.claim(owner, this.session, "resume");
      if (holder === "other") {
        this.lose(holder);
        return;
      }
      if (holder === "none") {
        this.savedIds.clear();
        this.written = null;
      }
      this.owner = owner;
      if (this.status !== "failed") this.setStatus("idle");
      if (this.latest?.owner === owner) await this.save(owner, this.latest.snapshot);
    } catch (storeError) {
      // 書けないままにせず、もう一度続ける操作をしてもらう。
      console.warn("[create] 途中保存を再開できませんでした", storeError);
      this.owner = null;
      this.setStatus("released");
    }
  }

  /** 画面にあって、いま端末に無い写真の枚数（読めないときは、全部無いものとして数える）。 */
  async unsavedCount(owner: string, snapshot: PhotoDraftSnapshot): Promise<number> {
    const ids = snapshot.items.flatMap((item) => item.photos.map((photo) => photo.id));
    try {
      const manifest = parseManifest(await this.store.getManifest(owner), owner, Date.now());
      const stored = new Set(manifest?.items.flatMap((item) => item.photoIds));
      return ids.filter((id) => !stored.has(id)).length;
    } catch (storeError) {
      console.warn("[create] 途中保存を確かめられませんでした", storeError);
      return ids.length;
    }
  }

  /** このタブがまだ書く権利を持っているか。確かめられないときは true（出品は止めない）。 */
  async verify(): Promise<boolean> {
    if (this.status === "lost" || this.status === "released") return false;
    if (this.owner === null) return true;
    try {
      const holder = await this.store.holder(this.owner, this.session);
      if (holder === "own" || this.owner === null) return true;
      this.lose(holder);
      return false;
    } catch (storeError) {
      console.warn("[create] 途中保存の状態を確かめられませんでした", storeError);
      return true;
    }
  }

  /** 保存を予約する。書き終わるまで待てる。失敗しても例外は投げず、状態で知らせる。 */
  save(owner: string, snapshot: PhotoDraftSnapshot): Promise<void> {
    this.latest = { owner, snapshot };
    if (owner !== this.owner) return Promise.resolve();
    // 何も撮っていないうちは書かない。
    const isEmpty = snapshot.items.every((item) => item.photos.length === 0);
    if (isEmpty && this.savedIds.size === 0 && this.running === null) return Promise.resolve();
    this.pending = snapshot;
    this.running ??= this.drain(owner);
    return this.running;
  }

  /**
   * 途中保存を消す。
   * @param options.reopen 続けて撮り直す（既定は、以後書かない）
   * @param options.force ほかのタブが開いていても消す（本人の入力を捨てる操作）
   * @returns 消せたら true
   */
  async discard(owner: string, options: { reopen?: boolean; force?: boolean } = {}): Promise<boolean> {
    // 読めなかっただけの前回分を、本人が知らないまま消さない。
    if (this.status === "unavailable" && !options.force) return false;
    this.owner = null;
    this.pending = null;
    this.latest = null;
    await this.running;
    let cleared = false;
    try {
      cleared = await this.store.clearOwner(owner, this.session, options.force);
      if (cleared) {
        this.savedIds.clear();
        this.written = null;
      }
    } catch (storeError) {
      console.warn("[create] 途中保存を消せませんでした", storeError);
    }
    if (options.reopen) this.owner = owner;
    return cleared;
  }

  private setStatus(status: PhotoDraftStatus): void {
    this.status = status;
    this.onStatus(status);
  }

  private lose(holder: ClaimHolder): void {
    this.owner = null;
    this.pending = null;
    this.setStatus(holder === "none" ? "released" : "lost");
  }

  private async drain(owner: string): Promise<void> {
    try {
      await this.drainPending(owner);
    } finally {
      // 終わりの確認と同じ流れで外す（間に来た保存を取りこぼさない）。
      this.running = null;
    }
  }

  private async drainPending(owner: string): Promise<void> {
    while (this.pending) {
      const snapshot: PhotoDraftSnapshot = this.pending;
      this.pending = null;
      // 失敗の知らせは、次に書けるまで消さない。
      if (this.status !== "failed") this.setStatus("saving");
      try {
        const complete = await this.write(owner, snapshot);
        if (this.owner === owner && !this.pending) this.setStatus(complete ? "saved" : "failed");
      } catch (storeError) {
        if (storeError instanceof PhotoDraftClaimLostError) {
          if (this.owner === owner) this.lose(storeError.holder);
          return;
        }
        console.warn("[create] 撮影内容を端末に保存できませんでした", storeError);
        if (this.owner === owner) this.setStatus("failed");
      }
    }
  }

  /** @returns すべての写真を書けたら true */
  private async write(owner: string, snapshot: PhotoDraftSnapshot): Promise<boolean> {
    const photos = snapshot.items.flatMap((item) => item.photos);
    const current = new Set(photos.map((p) => p.id));
    // 一覧には、端末に書けた写真だけを載せる。
    const manifest = (extraId?: string): PhotoDraftManifest => ({
      owner,
      v: PHOTO_DRAFT_VERSION,
      items: snapshot.items
        .map((item) => ({
          id: item.id,
          name: item.name,
          room: item.room,
          photoIds: item.photos.map((p) => p.id).filter((id) => id === extraId || this.savedIds.has(id)),
        }))
        .filter((item) => item.photoIds.length > 0),
      currentRoom: snapshot.currentRoom,
      text: snapshot.text,
      unresolved: snapshot.unresolved,
      updatedAt: Date.now(),
    });

    // 削除・名前・送信中の印を先に書く（写真が書けなくても、これらは失わない。空きもできる）。
    const deleteIds = [...this.savedIds].filter((id) => !current.has(id));
    const base = manifest();
    if (deleteIds.length > 0 || contentOf(base) !== this.written) {
      await this.store.commit(this.session, base, { deleteIds });
      this.written = contentOf(base);
      for (const id of deleteIds) this.savedIds.delete(id);
    }

    let failures = 0;
    let failedAny = false;
    for (const photo of photos) {
      if (this.savedIds.has(photo.id)) continue;
      // 新しい変更が来たら、残りはそちらでまとめて書く。
      if (this.pending || this.owner !== owner) return false;
      if (failures >= MAX_CONSECUTIVE_FAILURES) return false;
      try {
        const put: StoredPhoto = {
          owner,
          id: photo.id,
          bytes: await photo.file.arrayBuffer(),
          type: photo.file.type,
          name: photo.file.name,
          lastModified: photo.file.lastModified,
          sourceKey: photo.sourceKey,
        };
        const next = manifest(photo.id);
        await this.store.commit(this.session, next, { put });
        this.written = contentOf(next);
        this.savedIds.add(photo.id);
        failures = 0;
      } catch (photoError) {
        if (photoError instanceof PhotoDraftClaimLostError) throw photoError;
        console.warn("[create] 写真を端末に保存できませんでした", photoError);
        failures += 1;
        failedAny = true;
      }
    }
    return !failedAny;
  }
}

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  PHOTO_DRAFT_TTL_MS,
  type ClaimHolder,
  PhotoDraftClaimLostError,
  PhotoDraftSaver,
  type PhotoDraftManifest,
  type PhotoDraftSnapshot,
  type PhotoDraftStatus,
  type PhotoDraftStore,
  type StoredPhoto,
} from "./create-photo-draft.ts";

class MemoryStore implements PhotoDraftStore {
  claims = new Map<string, string>();
  manifests = new Map<string, unknown>();
  photos = new Map<string, unknown>();
  puts: string[] = [];
  failPhotoIds = new Set<string>();
  failReads = 0;
  failClaims = 0;
  /** 写真を書いた直後に呼ぶ（保存の途中に別の操作が入る場面を作る）。 */
  afterPut: () => void = () => {};
  async claim(owner: string, session: string, mode: "takeover" | "resume") {
    if (this.failClaims > 0) {
      this.failClaims -= 1;
      throw new Error("claim failed");
    }
    const holder = await this.holder(owner, session);
    if (holder !== "other" || mode === "takeover") this.claims.set(owner, session);
    return holder;
  }
  async holder(owner: string, session: string): Promise<ClaimHolder> {
    const holder = this.claims.get(owner);
    return holder === undefined ? "none" : holder === session ? "own" : "other";
  }
  async getManifest(owner: string) {
    return this.manifests.get(owner);
  }
  async getPhotos(owner: string, ids: readonly string[]) {
    if (this.failReads > 0) {
      this.failReads -= 1;
      throw new Error("read failed");
    }
    return ids.map((id) => this.photos.get(`${owner}/${id}`));
  }
  async commit(session: string, m: PhotoDraftManifest, change: { put?: StoredPhoto; deleteIds?: readonly string[] }) {
    await Promise.resolve();
    const holder = await this.holder(m.owner, session);
    if (holder !== "own") throw new PhotoDraftClaimLostError(holder);
    if (change.put && this.failPhotoIds.has(change.put.id)) throw new Error("QuotaExceeded");
    for (const id of change.deleteIds ?? []) this.photos.delete(`${m.owner}/${id}`);
    if (change.put) {
      this.puts.push(change.put.id);
      this.photos.set(`${m.owner}/${change.put.id}`, change.put);
    }
    this.manifests.set(m.owner, structuredClone(m));
    if (change.put) this.afterPut();
  }
  async clearOwner(owner: string, session: string, force = false) {
    if (!force && (await this.holder(owner, session)) === "other") return false;
    this.claims.set(owner, session);
    this.manifests.delete(owner);
    for (const key of [...this.photos.keys()]) if (key.startsWith(`${owner}/`)) this.photos.delete(key);
    return true;
  }
  /** ログアウト。 */
  wipe() {
    this.claims.clear();
    this.manifests.clear();
    this.photos.clear();
  }
  get size() {
    return this.manifests.size + this.photos.size;
  }
}

const SENT = { key: "11111111-2222-4333-8444-555555555555", fingerprints: ["abc"] };

function photo(id: string) {
  return { id, sourceKey: `src-${id}`, file: new File([`bytes-${id}`], `${id}.jpg`, { type: "image/jpeg", lastModified: 5 }) };
}
function snapshot(...groups: string[][]): PhotoDraftSnapshot {
  return {
    items: groups.map((ids, i) => ({ id: `item${i}`, name: i === 0 ? "たんす" : "", room: "和室", photos: ids.map(photo) })),
    currentRoom: "台所",
    text: "{}",
    unresolved: null,
  };
}
/** 画面を開く（書く権利を取り、前回の分を読む）。 */
async function openTab(store: MemoryStore, owner = "a", now?: number) {
  const statuses: PhotoDraftStatus[] = [];
  const saver = new PhotoDraftSaver(store, (s) => statuses.push(s));
  const loaded = await saver.start(owner, now);
  return { saver, statuses, loaded };
}
const idsOf = (loaded: { items: { photos: { id: string }[] }[] } | null) =>
  loaded?.items.flatMap((it) => it.photos.map((p) => p.id));

test("保存した撮影内容を、写真の中身・部屋・名前ごと読み戻せる", async () => {
  const store = new MemoryStore();
  const first = await openTab(store);
  assert.equal(first.loaded, null);
  await first.saver.save("a", { ...snapshot(["p1", "p2"], ["p3"]), unresolved: SENT });
  assert.equal(first.statuses.at(-1), "saved");

  const { loaded } = await openTab(store);
  assert.deepEqual([loaded?.missing, loaded?.currentRoom, loaded?.unresolved], [0, "台所", SENT]);
  assert.deepEqual(loaded?.items.map((it) => [it.name, it.room, it.photos.map((p) => p.id)]), [
    ["たんす", "和室", ["p1", "p2"]],
    ["", "和室", ["p3"]],
  ]);
  const file = loaded!.items[0].photos[0].file;
  assert.deepEqual([await file.text(), file.name, file.type, file.lastModified], ["bytes-p1", "p1.jpg", "image/jpeg", 5]);
});

test("別の利用者の撮影内容は読めず、書けもしない", async () => {
  const store = new MemoryStore();
  const { saver } = await openTab(store);
  await saver.save("a", snapshot(["p1"]));
  await saver.save("b", snapshot(["p2"]));
  assert.equal((await openTab(store, "b")).loaded, null);
  assert.deepEqual([...store.photos.keys()], ["a/p1"]);
});

test("書いてある写真は書き直さず、消した写真は端末からも消す", async () => {
  const store = new MemoryStore();
  const { saver } = await openTab(store);
  await saver.save("a", snapshot(["p1", "p2"]));
  await saver.save("a", snapshot(["p2", "p3"]));
  assert.deepEqual(store.puts, ["p1", "p2", "p3"]);
  assert.deepEqual([...store.photos.keys()], ["a/p2", "a/p3"]);
  await saver.save("a", snapshot());
  assert.equal(store.photos.size, 0);
  assert.equal((await openTab(store)).loaded, null);
});

test("書いている間に来た変更は、最後の内容になる", async () => {
  const store = new MemoryStore();
  const { saver } = await openTab(store);
  void saver.save("a", snapshot(["p1", "p2", "p3"]));
  void saver.save("a", snapshot(["p1", "p2"]));
  await saver.save("a", snapshot(["p1", "p4"]));
  assert.deepEqual(idsOf((await openTab(store)).loaded), ["p1", "p4"]);
});

test("書けない写真があっても、ほかの写真・削除・送信中の印は残り、書けるまで知らせ続ける", async () => {
  const store = new MemoryStore();
  store.failPhotoIds.add("p3");
  const { saver, statuses } = await openTab(store);
  await saver.save("a", snapshot(["p1", "p2", "p3", "p4"]));
  assert.equal(statuses.at(-1), "failed");
  await saver.save("a", { ...snapshot(["p2", "p3", "p4"]), unresolved: SENT });
  assert.equal(statuses.at(-1), "failed");
  assert.equal(statuses.slice(statuses.indexOf("failed")).includes("saving"), false);
  const raw = store.manifests.get("a") as PhotoDraftManifest;
  assert.deepEqual([raw.items[0].photoIds, raw.unresolved], [["p2", "p4"], SENT]);

  store.failPhotoIds.clear();
  await saver.save("a", snapshot(["p2", "p3", "p4"]));
  assert.equal(statuses.at(-1), "saved");
  assert.deepEqual(idsOf((await openTab(store)).loaded), ["p2", "p3", "p4"]);
});

test("後から開いたタブに移り、前のタブは書けない・消せない", async () => {
  const store = new MemoryStore();
  const first = await openTab(store);
  await first.saver.save("a", snapshot(["p1", "p2"]));
  const second = await openTab(store);
  assert.deepEqual(idsOf(second.loaded), ["p1", "p2"]);

  await first.saver.save("a", snapshot(["p1"]));
  assert.equal(first.statuses.at(-1), "lost");
  assert.equal(await first.saver.verify(), false);
  assert.equal(await first.saver.discard("a"), false);
  assert.equal(await second.saver.verify(), true);
  await second.saver.save("a", snapshot(["p1", "p2", "p3"]));
  assert.deepEqual(idsOf((await openTab(store)).loaded), ["p1", "p2", "p3"]);
});

test("出品が済んだら消え、遅れて来た保存でも復活しない", async () => {
  const store = new MemoryStore();
  const first = await openTab(store);
  const second = await openTab(store);
  void second.saver.save("a", snapshot(["p1", "p2", "p3"]));
  assert.equal(await second.saver.discard("a"), true);
  await second.saver.save("a", snapshot(["p1"]));
  await first.saver.save("a", snapshot(["p1"]));
  assert.equal(store.size, 0);
  // 前のタブでログインし直しても、出品が済んだ写真を書き戻さない。
  await first.saver.resume("a");
  assert.deepEqual([first.statuses.at(-1), store.size], ["lost", 0]);
});

test("保存中にログアウトされても、写真は書き戻されない", async () => {
  const store = new MemoryStore();
  const { saver, statuses } = await openTab(store);
  store.afterPut = () => {
    if (store.puts.length === 2) store.wipe();
  };
  await saver.save("a", snapshot(["p1", "p2", "p3", "p4"]));
  assert.equal(store.size, 0);
  assert.equal(statuses.at(-1), "released");
  assert.equal(await saver.unsavedCount("a", snapshot(["p1", "p9"])), 2);

  // 消えている間に撮った分も含め、同じ人のログインを確かめたら、操作を待たずに書き直す。
  await saver.save("a", snapshot(["p1", "p2", "p3", "p4", "p5"]));
  assert.equal(store.size, 0);
  store.failClaims = 1;
  await saver.resume("a");
  assert.deepEqual([statuses.at(-1), await saver.verify()], ["released", false]);
  await saver.resume("a");
  assert.equal(statuses.at(-1), "saved");
  assert.equal(await saver.unsavedCount("a", snapshot(["p1", "p9"])), 1);
  assert.deepEqual(idsOf((await openTab(store)).loaded), ["p1", "p2", "p3", "p4", "p5"]);
});

test("ログインし直したときに、別のタブで続けていたら引き継がない", async () => {
  const store = new MemoryStore();
  const first = await openTab(store);
  await openTab(store);
  await first.saver.resume("a");
  assert.equal(first.statuses.at(-1), "lost");
});

test("最初からやり直した後は、また保存できる", async () => {
  const store = new MemoryStore();
  const { saver } = await openTab(store);
  await saver.save("a", snapshot(["p1"]));
  assert.equal(await saver.discard("a", { reopen: true }), true);
  await saver.save("a", snapshot(["p2"]));
  assert.deepEqual([...store.photos.keys()], ["a/p2"]);
});

test("読み込みに続けて失敗したら、前回の分を上書きしない（1回だけなら読み直す）", async () => {
  const store = new MemoryStore();
  await (await openTab(store)).saver.save("a", snapshot(["p1", "p2"]));
  store.failReads = 1;
  assert.deepEqual(idsOf((await openTab(store)).loaded), ["p1", "p2"]);

  store.failReads = 2;
  const { saver, statuses, loaded } = await openTab(store);
  assert.deepEqual([loaded, statuses.at(-1)], [null, "unavailable"]);
  await saver.save("a", snapshot(["p9"]));
  assert.equal(await saver.verify(), true);
  // 出品が済んでも、本人がまだ見ていない前回の分は消さない。
  assert.equal(await saver.discard("a"), false);
  assert.deepEqual(idsOf((await openTab(store)).loaded), ["p1", "p2"]);
});

test("期限切れ・未来の日時・壊れた一覧は、写真ごと消して始める", async () => {
  const store = new MemoryStore();
  const save = async () => (await openTab(store)).saver.save("a", snapshot(["p1", "p2"]));
  await save();
  const saved = store.manifests.get("a") as PhotoDraftManifest;
  assert.equal((await openTab(store, "a", saved.updatedAt + PHOTO_DRAFT_TTL_MS + 1)).loaded, null);
  assert.equal(store.size, 0);

  for (const broken of [
    { ...saved, v: 9 },
    { ...saved, currentRoom: "子ども部屋" },
    { ...saved, items: [{ id: 1 }] },
    { ...saved, updatedAt: saved.updatedAt + PHOTO_DRAFT_TTL_MS },
    { ...saved, updatedAt: Number.NaN },
    { ...saved, unresolved: { key: "x", fingerprints: ["abc"] } },
    "x",
  ]) {
    await save();
    store.manifests.set("a", broken);
    assert.equal((await openTab(store)).loaded, null);
    assert.equal(store.size, 0);
  }
});

test("無い写真・画像でない写真は使わず、枚数で知らせる", async () => {
  const store = new MemoryStore();
  await (await openTab(store)).saver.save("a", snapshot(["p1", "p2"], ["p3"]));
  store.photos.delete("a/p2");
  store.photos.set("a/p3", { ...(store.photos.get("a/p3") as StoredPhoto), type: "text/html" });
  const { loaded } = await openTab(store);
  assert.equal(loaded?.missing, 2);
  assert.deepEqual(loaded?.items.map((it) => it.photos.length), [1]);
});

test("開いただけでは書かず、期限を延ばさない", async () => {
  const store = new MemoryStore();
  await (await openTab(store)).saver.save("a", snapshot(["p1"]));
  const before = { ...(store.manifests.get("a") as PhotoDraftManifest), updatedAt: Date.now() - 1000 };
  store.manifests.set("a", before);
  const { saver, statuses } = await openTab(store);
  await saver.save("a", snapshot(["p1"]));
  assert.equal(statuses.at(-1), "saved");
  assert.equal((store.manifests.get("a") as PhotoDraftManifest).updatedAt, before.updatedAt);
});

test("入力を捨てる操作では、別のタブが開いていても消す", async () => {
  const store = new MemoryStore();
  const first = await openTab(store);
  await first.saver.save("a", snapshot(["p1"]));
  await openTab(store);
  assert.equal(await first.saver.discard("a", { force: true }), true);
  assert.equal(store.size, 0);
});

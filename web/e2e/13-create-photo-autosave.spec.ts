/**
 * (13) 撮影の途中で画面が閉じても、写真と品物が残って続きから出品できる。
 *
 * 写真は端末の中（IndexedDB）に途中保存する。同じアカウントの続きにだけ使い、
 * ログアウト・出品の完了・やり直しで消えることを守る。
 */
import { BrowserContext, Page } from "@playwright/test";

import { PHOTO_PATH } from "./helpers/api";
import { ACCOUNTS } from "./helpers/env";
import { expect, test } from "./helpers/test";
import { expectNoHorizontalScroll, loginAsUser } from "./helpers/ui";

/** 和室のたんすと台所の品物を1点ずつ撮り、端末に保存されるまで待つ。 */
async function shootTwoItems(page: Page): Promise<void> {
  await page.getByRole("button", { name: /最初の品物を撮影する/ }).click();
  await page.getByRole("button", { name: "和室" }).click();
  await page.locator('input[type="file"]').setInputFiles(PHOTO_PATH);
  await expect(page.locator(".photo-thumb img")).toHaveCount(1, { timeout: 30_000 });
  await page.getByLabel(/品物名/).fill("桐のたんす");
  await page.getByRole("button", { name: "次の品物を撮る" }).click();
  await page.getByRole("button", { name: "台所" }).click();
  await page.locator('input[type="file"]').setInputFiles(PHOTO_PATH);
  await expect(page.locator(".photo-thumb img")).toHaveCount(1, { timeout: 30_000 });
  await expect.poll(() => savedCounts(page)).toEqual({ manifests: 1, items: 2, photos: 2 });
}

/** 端末に残っている途中保存の数。 */
async function savedCounts(page: Page): Promise<{ manifests: number; items: number; photos: number }> {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("kdz-create-draft");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("photos")) {
            db.close();
            resolve({ manifests: 0, items: 0, photos: 0 });
            return;
          }
          const tx = db.transaction(["manifests", "photos"]);
          const manifests = tx.objectStore("manifests").getAll();
          const photos = tx.objectStore("photos").count();
          tx.oncomplete = () => {
            db.close();
            resolve({
              manifests: manifests.result.length,
              items: manifests.result.reduce((n: number, m: { items: unknown[] }) => n + m.items.length, 0),
              photos: photos.result,
            });
          };
        };
      }),
  );
}

/** 写真の一覧から住所を入れて送信する。`restoredCity` があれば、市区町村が復元されていることを確かめる。 */
async function fillAddressAndSubmit(page: Page, restoredCity?: string): Promise<void> {
  await page.getByRole("button", { name: "次へ" }).click();
  await page.getByRole("button", { name: "次へ" }).click();
  const city = page.getByLabel(/市区町村/);
  if (restoredCity) await expect(city).toHaveValue(restoredCity);
  else await city.fill("世田谷区");
  // 番地は保存しない。
  await expect(page.getByLabel(/番地・建物名/)).toHaveValue("");
  await page.getByLabel(/番地・建物名/).fill("桜丘1-2-3");
  await page.getByRole("button", { name: "次へ" }).click();
  await page.getByLabel(/まるごと登録し/).check();
  await page.getByRole("button", { name: /この内容で出品する/ }).click();
}

/** タブが落ちたのと同じ状態にする（確認なしで閉じ、sessionStorage の無い新しいタブで開き直す）。 */
async function reopenInNewTab(context: BrowserContext, page: Page): Promise<Page> {
  await page.close({ runBeforeUnload: false });
  const next = await context.newPage();
  await next.goto("/create");
  return next;
}

test("途中でタブが閉じても、写真・部屋・名前が残り、そのまま出品できる", async ({ page, context }) => {
  // 依頼者の口座は、ほかの spec の出品で「1時間10件まで」をほぼ使い切るため、別の口座で出品する。
  await loginAsUser(page, ACCOUNTS.admin, "/create");
  await shootTwoItems(page);

  const next = await reopenInNewTab(context, page);
  await expect(next.locator("#create-restored")).toContainText("品物2点・写真2枚");
  await expect(next.getByRole("region", { name: "和室" })).toContainText("桐のたんす");
  await expect(next.getByRole("region", { name: "台所" })).toContainText("1点");
  // 写真そのものが読めている（壊れた画像になっていない）。
  await expect
    .poll(() => next.locator(".item-card-thumb img").evaluateAll((imgs) => imgs.map((img) => (img as HTMLImageElement).naturalWidth > 0)))
    .toEqual([true, true]);
  await expectNoHorizontalScroll(next);

  // 出品はサーバーに届いたのに、返事が来る前にタブが閉じた状態を作る。
  await next.route("**/api/v1/cases", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await fillAddressAndSubmit(next);
  await expect(next.getByText(/送信に失敗しました|通信/).first()).toBeVisible({ timeout: 30_000 });

  // 住居情報ごと続きから始められ、送り直しても同じ出品のまま（2件目はできない）。
  const last = await reopenInNewTab(context, next);
  await expect(last.locator("#create-restored")).toContainText("前回は送信の途中で終わっています");
  await fillAddressAndSubmit(last, "世田谷区");
  await last.waitForURL(/\/cases\/[0-9a-f-]{36}\?created=existing/, { timeout: 60_000 });
  await expect(last.getByText("前回の送信ですでに受け付けていました")).toBeVisible();

  // 出品が済んだら端末から消え、次の出品には出ない。
  expect(await savedCounts(last)).toEqual({ manifests: 0, items: 0, photos: 0 });
  await last.goto("/create");
  await expect(last.getByRole("button", { name: /最初の品物を撮影する/ })).toBeVisible();
  await expect(last.locator("#create-restored")).toHaveCount(0);
});

test("別のアカウントには見せず、元のアカウントでは続きから撮れる", async ({ page, context }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  await page.close({ runBeforeUnload: false });

  // ログインの期限が切れた後、同じ端末で別の人がログインする。
  await context.clearCookies();
  const other = await context.newPage();
  await loginAsUser(other, ACCOUNTS.admin, "/create");
  await expect(other.getByRole("button", { name: /最初の品物を撮影する/ })).toBeVisible();
  await expect(other.getByText("桐のたんす")).toHaveCount(0);
  await expect(other.locator("#create-restored")).toHaveCount(0);

  await context.clearCookies();
  await loginAsUser(other, ACCOUNTS.seller, "/create");
  await expect(other.locator("#create-restored")).toContainText("品物2点・写真2枚");
});

test("ログアウトすると、端末の写真も消える", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/cases");
  expect(await savedCounts(page)).toEqual({ manifests: 1, items: 2, photos: 2 });
  await page.getByRole("button", { name: "ログアウト" }).first().click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
  expect(await savedCounts(page)).toEqual({ manifests: 0, items: 0, photos: 0 });
});

test("最初からやり直すと、復元した写真が消える", async ({ page, context }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  const next = await reopenInNewTab(context, page);
  await next.getByRole("button", { name: "最初からやり直す" }).click();
  await next.getByRole("button", { name: "写真を消してやり直す" }).click();
  await expect(next.getByRole("button", { name: /最初の品物を撮影する/ })).toBeVisible();
  expect(await savedCounts(next)).toEqual({ manifests: 0, items: 0, photos: 0 });
  await next.reload();
  await expect(next.getByRole("button", { name: /最初の品物を撮影する/ })).toBeVisible();
});

test("端末に保存できないときは、閉じないよう案内し、撮影と出品は続けられる", async ({ page }) => {
  await page.addInitScript(() => {
    IDBFactory.prototype.open = () => {
      throw new DOMException("blocked", "InvalidStateError");
    };
  });
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await expect(page.locator("#create-autosave-failed")).toContainText("この画面を閉じないでください");
  await page.getByRole("button", { name: /最初の品物を撮影する/ }).click();
  await page.locator('input[type="file"]').setInputFiles(PHOTO_PATH);
  await expect(page.locator(".photo-thumb img")).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole("button", { name: "撮影を終える" }).click();
  await expect(page.getByRole("button", { name: "次へ" })).toBeEnabled();
});

test("業者ログイン画面からサインアウトしても、端末の写真が消える", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/operator/login");
  await page.getByRole("button", { name: "サインアウトして業者ログインへ" }).click();
  await expect.poll(() => savedCounts(page).catch(() => null)).toEqual({ manifests: 0, items: 0, photos: 0 });
});

test("別のタブで開いたら前のタブは止まり、戻って続けられる", async ({ page, context }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  const second = await context.newPage();
  await second.goto("/create");
  await expect(second.locator("#create-restored")).toContainText("品物2点・写真2枚");

  // 前のタブは、次に触れたときに止まる（写真を消し合わない）。
  await page.getByRole("button", { name: "寝室" }).click();
  await expect(page.locator("#create-moved")).toContainText("別のタブで出品の画面を開いた");
  expect(await savedCounts(second)).toEqual({ manifests: 1, items: 2, photos: 2 });

  await page.getByRole("button", { name: "この画面で続ける" }).click();
  await expect(page.locator("#create-restored")).toContainText("品物2点・写真2枚");
});

test("7日を過ぎた写真は、マイページを開くと端末から消える", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/mypage");
  // 期限内は残る。
  expect(await savedCounts(page)).toEqual({ manifests: 1, items: 2, photos: 2 });
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("kdz-create-draft");
        open.onsuccess = () => {
          const tx = open.result.transaction("manifests", "readwrite");
          const store = tx.objectStore("manifests");
          const all = store.getAll();
          all.onsuccess = () => all.result.forEach((m) => store.put({ ...m, updatedAt: Date.now() - 8 * 86_400_000 }));
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
        };
      }),
  );
  await page.reload();
  await expect.poll(() => savedCounts(page)).toEqual({ manifests: 0, items: 0, photos: 0 });
});

test("結果がわからないまま撮り足したら、黙って捨てず、どうするかを選べる", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  await page.getByRole("button", { name: "撮影を終える" }).click();
  const keys: string[] = [];
  // 1回目は返事が届かず、2回目は「すでに出品済み」（200）、3回目は断られたことにする。
  await page.route("**/api/v1/cases", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().postDataJSON().idempotency_key);
    if (keys.length === 1) return route.abort();
    const headers = { "Access-Control-Allow-Origin": "*" };
    if (keys.length === 2) return route.fulfill({ status: 200, headers, json: { id: "0", status: "cancelled" } });
    return route.fulfill({ status: 422, headers, json: { detail: "試験用に断りました" } });
  });
  await fillAddressAndSubmit(page);
  const submit = page.getByRole("button", { name: /この内容で出品する/ });
  await expect.poll(() => keys.length).toBe(1);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.locator("#create-earlier-case")).toContainText("取り下げ済み");
  await expect(page.getByText("品物 2 点 / 写真 2 枚")).toBeVisible();

  await page.getByRole("button", { name: "新しい出品として続ける" }).click();
  await submit.click();
  await expect.poll(() => keys.length).toBe(3);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(await savedCounts(page)).toEqual({ manifests: 1, items: 2, photos: 2 });
});

test("別のタブでログアウトして入り直したら、操作しなくても写真を保存し直す", async ({ page, context }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  const second = await context.newPage();
  await second.goto("/cases");
  await second.getByRole("button", { name: "ログアウト" }).first().click();
  await second.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
  expect(await savedCounts(second)).toEqual({ manifests: 0, items: 0, photos: 0 });
  await expect(page.locator("#create-relogin")).toBeVisible({ timeout: 30_000 });

  await loginAsUser(second, ACCOUNTS.seller);
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("#create-relogin")).toBeHidden({ timeout: 30_000 });
  await expect(page.locator("#create-moved")).toHaveCount(0);
  await expect.poll(() => savedCounts(page)).toEqual({ manifests: 1, items: 2, photos: 2 });
});

test("localStorage に書けなくても、ログアウトで写真が消える", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/cases");
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await page.getByRole("button", { name: "ログアウト" }).first().click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
  expect(await savedCounts(page)).toEqual({ manifests: 0, items: 0, photos: 0 });
});

test("ログアウト処理の途中で別のタブを操作しても、写真を書き戻さない", async ({ page, context }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  const second = await context.newPage();
  await second.goto("/cases");
  // 端末の消去が済み、サーバーのログアウトがまだ終わっていない間を作る。
  let finishSignOut = () => {};
  const held = new Promise<void>((resolve) => (finishSignOut = resolve));
  await second.route("**/api/auth/signout*", async (route) => {
    await held;
    await route.continue();
  });
  await second.getByRole("button", { name: "ログアウト" }).first().click();
  await expect.poll(() => savedCounts(second)).toEqual({ manifests: 0, items: 0, photos: 0 });

  await page.getByRole("button", { name: "寝室" }).click();
  await expect(page.locator("#create-released")).toContainText("写真2枚と入力内容は、まだこの画面に残っています");
  finishSignOut();
  await second.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
  await expect(page.locator("#create-relogin")).toBeVisible({ timeout: 30_000 });
  expect(await savedCounts(second)).toEqual({ manifests: 0, items: 0, photos: 0 });
});

test("気づかないうちにログアウトして入り直していても、ボタンで続けられる", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await shootTwoItems(page);
  // ほかのタブの消去だけが見えて、ログインは同じ人のままの状態。
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const open = indexedDB.open("kdz-create-draft");
        open.onsuccess = () => {
          const names = ["manifests", "photos", "claims"];
          const tx = open.result.transaction(names, "readwrite");
          for (const name of names) tx.objectStore(name).clear();
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
  );
  await page.getByRole("button", { name: "寝室" }).click();
  await page.locator("#create-released").getByRole("button", { name: "この画面で続ける" }).click();
  await expect(page.locator("#create-released")).toHaveCount(0);
  await expect.poll(() => savedCounts(page)).toEqual({ manifests: 1, items: 2, photos: 2 });
});

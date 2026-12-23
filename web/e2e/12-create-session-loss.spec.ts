/**
 * (12) 出品作成中にログインが切れても、撮った写真と入力が消えない。
 *
 * 以前は送信時の 401 や別タブでのサインアウトで /login へ移り、メモリにしか無い写真が消えていた。
 * 画面に留めて案内し、別のタブでログインし直して戻れば、そのまま送信できることを守る。
 */
import { Page } from "@playwright/test";

import { ACCOUNTS, API_URL, Account } from "./helpers/env";
import { PHOTO_PATH } from "./helpers/api";
import { test, expect } from "./helpers/test";
import { loginAsUser } from "./helpers/ui";

const ADDRESS = "桜丘1-2-3 101号室";

/** 2部屋で1点ずつ撮って、確認画面まで進める。 */
async function fillUntilConfirm(page: Page): Promise<void> {
  await page.getByRole("button", { name: /最初の品物を撮影する/ }).click();
  await page.locator('input[type="file"]').setInputFiles(PHOTO_PATH);
  await expect(page.locator(".photo-thumb img")).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole("button", { name: "次の品物を撮る" }).click();
  // 続けて撮る品物は、同じ部屋から始まる。
  await expect(page.getByRole("heading", { name: "品物の写真（2点目）" })).toBeVisible();
  await page.getByRole("button", { name: "台所" }).click();
  await page.locator('input[type="file"]').setInputFiles(PHOTO_PATH);
  await expect(page.locator(".photo-thumb img")).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole("button", { name: "撮影を終える" }).click();
  await expect(page.getByRole("region", { name: "台所" })).toContainText("1点");
  await page.getByRole("button", { name: "次へ" }).click();
  await page.getByRole("button", { name: "次へ" }).click();
  await page.getByLabel(/市区町村/).fill("世田谷区");
  await page.getByLabel(/番地・建物名/).fill(ADDRESS);
  await page.getByRole("button", { name: "次へ" }).click();
  await expect(page.getByRole("heading", { name: "内容を確認" })).toBeVisible();
  // まるごと登録したことを確かめるまで、出品できない。
  await expect(page.getByRole("button", { name: /この内容で出品する/ })).toBeDisabled();
  await page.getByLabel(/まるごと登録し/).check();
}

/** 別タブでのサインアウトを再現する（クッキーが消え、タブへ戻ったときに取り直される）。 */
async function loseSession(page: Page): Promise<void> {
  await page.context().clearCookies();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

/** 案内どおり新しいタブでログインし直し、元のタブへ戻って送信する。 */
async function reloginInNewTab(page: Page, account: Account): Promise<void> {
  const banner = page.locator("#create-relogin");
  await expect(banner).toContainText("ログインが切れました");
  await expect(page).toHaveURL(/\/create$/);
  // 誰が見ているか分からない間は、写真も住所も出さない。
  await expect(banner).toContainText("写真2枚はこの画面に残っていて");
  await expect(page.getByText(ADDRESS)).toHaveCount(0);

  const [loginTab] = await Promise.all([
    page.context().waitForEvent("page"),
    banner.getByRole("link", { name: "新しいタブでログインする" }).click(),
  ]);
  await loginTab.locator('input[type="email"]').fill(account.email);
  await loginTab.locator('input[type="password"]').fill(account.password);
  await loginTab.locator('button[type="submit"]').click();
  await loginTab.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 });
  await loginTab.close();

  await page.bringToFront();
  if (await banner.isVisible()) {
    await banner.getByRole("button", { name: "ログインできたか確認する" }).click({ timeout: 5_000 }).catch(() => undefined);
  }
  await expect(banner).toBeHidden({ timeout: 30_000 });
}

async function reloginInNewTabAndSubmit(page: Page): Promise<void> {
  await reloginInNewTab(page, ACCOUNTS.seller);
  await expect(page.getByText("品物 2 点 / 写真 2 枚")).toBeVisible();
  await expect(page.getByText(ADDRESS)).toBeVisible();

  await page.getByRole("button", { name: /この内容で出品する/ }).click();
  await page.waitForURL(/\/cases\/[0-9a-f-]{36}\?created=1/, { timeout: 60_000 });
}

test("送信時に 401 になっても写真が残り、ログインし直して送信できる", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await fillUntilConfirm(page);

  let expired = true;
  await page.route(`${API_URL}/**`, async (route) => {
    if (!expired || route.request().method() === "GET") return route.continue();
    expired = false;
    return route.fulfill({
      status: 401,
      headers: { "access-control-allow-origin": new URL(page.url()).origin, "access-control-allow-credentials": "true" },
      json: { detail: "認証の有効期限が切れています" },
    });
  });
  await page.getByRole("button", { name: /この内容で出品する/ }).click();

  await reloginInNewTabAndSubmit(page);
  expect(expired).toBe(false);
});

test("別のタブでサインアウトしても写真が残り、ログインし直して送信できる", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await fillUntilConfirm(page);

  await loseSession(page);

  await reloginInNewTabAndSubmit(page);
});

test("別のアカウントでログインし直したら、写真も住所も見えず出品もできない", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await fillUntilConfirm(page);
  await loseSession(page);
  await reloginInNewTab(page, ACCOUNTS.admin);

  const changed = page.locator("#create-account-changed");
  await expect(changed).toContainText("最初とは別のアカウント");
  await expect(page.getByText(ADDRESS)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /この内容で出品する/ })).toHaveCount(0);

  // 最初のアカウントに戻れば、続きから出品できる。
  await changed.getByRole("button", { name: "最初のアカウントでログインし直す" }).click();
  await expect(page.locator("#create-relogin")).toBeVisible();
  // 前の人の住居情報を、切り替わった人の下書きとして残さない。
  const drafts = await page.evaluate(() => Object.keys(window.sessionStorage).filter((key) => key.startsWith("kdz:create-draft:")));
  expect(drafts).toEqual([]);
  await reloginInNewTabAndSubmit(page);
});

test("別のアカウントのまま、前の人の写真と入力を破棄できる", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await fillUntilConfirm(page);
  await loseSession(page);
  await reloginInNewTab(page, ACCOUNTS.admin);
  await page.getByRole("button", { name: "写真と入力を破棄する" }).click();
  await page.waitForURL((url) => url.pathname === "/mypage", { timeout: 30_000 });
});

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

/** 写真を1枚入れて、確認画面まで進める。 */
async function fillUntilConfirm(page: Page): Promise<void> {
  await page.getByRole("button", { name: /最初の品物を撮影する/ }).click();
  await page.locator('input[type="file"]').setInputFiles(PHOTO_PATH);
  await expect(page.locator(".photo-thumb img")).toHaveCount(1, { timeout: 30_000 });
  await page.getByLabel(/品物の状態が正確に確認できる写真/).check();
  await page.getByRole("button", { name: /この品物の撮影を完了/ }).click();
  await page.getByRole("button", { name: "次へ" }).click();
  await page.getByRole("button", { name: "次へ" }).click();
  await page.getByLabel(/市区町村/).fill("世田谷区");
  await page.getByRole("button", { name: "次へ" }).click();
  await expect(page.getByRole("heading", { name: "内容を確認" })).toBeVisible();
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
  await expect(page.getByText("品物 1 点 / 写真 1 枚")).toBeVisible();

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
  await expect(page.getByText("品物 1 点 / 写真 1 枚")).toBeVisible();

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

test("別のアカウントでログインし直したら、選ぶまで送信できず写真も見えない", async ({ page }) => {
  await loginAsUser(page, ACCOUNTS.seller, "/create");
  await fillUntilConfirm(page);
  await loseSession(page);
  await reloginInNewTab(page, ACCOUNTS.admin);

  const submit = page.getByRole("button", { name: /この内容で出品する/ });
  await expect(page.locator("#create-account-changed")).toContainText("最初とは別のアカウント");
  await expect(submit).toBeDisabled();

  await page.getByRole("button", { name: "このアカウントで続ける" }).click();
  await expect(submit).toBeEnabled();

  await loseSession(page);
  await reloginInNewTab(page, ACCOUNTS.seller);
  await page.getByRole("button", { name: "写真と入力を破棄する" }).click();
  await page.waitForURL((url) => url.pathname === "/mypage", { timeout: 30_000 });
});

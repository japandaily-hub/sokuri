/**
 * CSP（Report-Only）の値と、違反レポート受信の制限。
 *
 * 実行（cwd は web）: node --test src/lib/csp.test.mts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createCspReportHandler,
  LOG_WINDOW_MS,
  MAX_BODY_BYTES,
  MAX_LOGS_PER_WINDOW,
  summarizeCspReport,
} from "./csp-report.ts";
import { buildCspHeaderValue, CSP_HEADER_NAME } from "./csp.ts";

function directive(value: string, name: string): string[] {
  const found = value.split("; ").find((d) => d.startsWith(`${name} `));
  return found ? found.split(" ").slice(1) : [];
}

const report = (fields: Record<string, unknown>) => JSON.stringify({ "csp-report": fields });

const post = (body: string, contentType = "application/csp-report") =>
  new Request("http://localhost/api/csp-report", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });

describe("buildCspHeaderValue", () => {
  const value = buildCspHeaderValue({ apiUrl: "https://api.example.test/api/v1", isDev: false });

  it("止めないヘッダー名を使う", () => {
    assert.equal(CSP_HEADER_NAME, "Content-Security-Policy-Report-Only");
  });

  it("API は origin だけを画像と通信に許し、本番では eval を許さない", () => {
    assert.ok(directive(value, "img-src").includes("https://api.example.test"));
    assert.ok(directive(value, "connect-src").includes("https://api.example.test"));
    assert.equal(value.includes("/api/v1"), false);
    assert.equal(value.includes("unsafe-eval"), false);
    assert.ok(buildCspHeaderValue({ apiUrl: undefined, isDev: true }).includes("'unsafe-eval'"));
  });

  it("接続先が未設定・不正でも、直書きのホストで補わない", () => {
    for (const apiUrl of [undefined, "", "not a url", "javascript:alert(1)"]) {
      assert.deepEqual(directive(buildCspHeaderValue({ apiUrl, isDev: false }), "img-src"), [
        "'self'",
        "data:",
        "blob:",
      ]);
    }
  });

  it("ブラウザが直接呼ぶ郵便番号・銀行検索の接続先が connect-src にある", () => {
    for (const file of ["postal-lookup.ts", "bank-lookup.ts"]) {
      const source = readFileSync(join(process.cwd(), "src", "lib", file), "utf8");
      const endpoints = [...source.matchAll(/= "(https:\/\/[^"]+)";/g)];
      assert.ok(endpoints.length > 0, file);
      for (const [, url] of endpoints) {
        assert.ok(directive(value, "connect-src").includes(new URL(url).origin), url);
      }
    }
  });
});

describe("summarizeCspReport", () => {
  it("クエリ・ID・サンプル・参照元を残さない", () => {
    const summary = summarizeCspReport(
      report({
        "effective-directive": "img-src",
        "blocked-uri": "https://user:pw@cdn.example.test/a.png?sig=SECRET",
        "document-uri": "https://site.test/cases/0b7e4c1a-9f0d-4a51-8c2e-1d2f3a4b5c6d?token=SECRET#f",
        referrer: "https://site.test/?email=SECRET",
        "script-sample": "SECRET",
      }),
    );
    assert.deepEqual(summary, { directive: "img-src", blocked: "https://cdn.example.test", page: "/cases/:x" });
  });

  it("拡張機能の違反・知らない項目名・壊れた本文は捨てる", () => {
    assert.equal(
      summarizeCspReport(report({ "effective-directive": "script-src", "blocked-uri": "chrome-extension://abc/x.js" })),
      null,
    );
    assert.equal(summarizeCspReport(report({ "effective-directive": "x\nforged" })), null);
    for (const text of ["", "null", "{}", "[1]", "not json"]) assert.equal(summarizeCspReport(text), null, text);
  });
});

describe("createCspReportHandler", () => {
  const violation = (n: number) =>
    report({ "effective-directive": "connect-src", "blocked-uri": `https://h${n}.example.test/` });

  it("形式違いは 415、大きすぎる本文は 413 で、どちらもログに出さない", async () => {
    const lines: string[] = [];
    const handle = createCspReportHandler((l) => lines.push(l));
    assert.equal((await handle(post(violation(1), "application/json"))).status, 415);
    assert.equal((await handle(post("x".repeat(MAX_BODY_BYTES + 1)))).status, 413);
    assert.deepEqual(lines, []);
  });

  it("同じ違反は 1 行にまとめ、行数の上限は時間の区切りで戻る", async () => {
    const lines: string[] = [];
    let time = 0;
    const handle = createCspReportHandler((l) => lines.push(l), () => time);
    assert.equal((await handle(post(violation(0)))).status, 204);
    await handle(post(violation(0)));
    assert.equal(lines.length, 1);
    for (let n = 1; n < MAX_LOGS_PER_WINDOW + 5; n++) await handle(post(violation(n)));
    assert.equal(lines.length, MAX_LOGS_PER_WINDOW);
    time = LOG_WINDOW_MS;
    await handle(post(violation(0)));
    assert.equal(lines.length, MAX_LOGS_PER_WINDOW + 1);
  });
});

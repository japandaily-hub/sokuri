import assert from "node:assert/strict";
import { test } from "node:test";

import { firstErrorKey, formErrorSummary } from "./form-errors.ts";

test("画面の並び順で最初の誤りを返す", () => {
  assert.equal(firstErrorKey(["a", "b", "c"], { c: "x", b: "y" }), "b");
  assert.equal(firstErrorKey(["a"], {}), null);
});

test("件数のまとめは誤りがあるときだけ", () => {
  assert.equal(formErrorSummary({}), null);
  assert.equal(formErrorSummary({ a: "x", b: "y" }), "未入力・誤りが 2 件あります");
});

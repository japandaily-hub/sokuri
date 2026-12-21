import assert from "node:assert/strict";
import { test } from "node:test";

import { validateReductionInput } from "./reduction-input.ts";

const REASON = "家電の破損が多く再販できないため";

test("現在額より低く100円以上なら通る", () => {
  assert.deepEqual(validateReductionInput("9000", REASON, 10000), {
    value: 9000,
    amountError: null,
    reasonError: null,
  });
});

test("現在額以上・下限未満は金額の誤り", () => {
  for (const bad of ["10000", "99", ""]) {
    assert.ok(validateReductionInput(bad, REASON, 10000).amountError, bad);
  }
});

test("理由は前後の空白を除いて10文字以上", () => {
  assert.ok(validateReductionInput("9000", "   短い理由   ", 10000).reasonError);
});

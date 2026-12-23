import assert from "node:assert/strict";
import { test } from "node:test";

import { caseItemsLabel, isAutoNamed } from "./case-labels.ts";
import type { CaseItemOut } from "./katadzuke-api";

function item(name: string | null, aiName: string | null, sortOrder = 0): CaseItemOut {
  return {
    id: `i${sortOrder}`,
    name,
    ai_detected_name: aiName,
    sort_order: sortOrder,
    user_condition: null,
    user_description: null,
    photos: [],
  } as CaseItemOut;
}

test("AI の名前: 出品者の名前が無いとき・AI の名前のまま保存されたときだけ印を付ける", () => {
  assert.equal(isAutoNamed(item(null, "ソファ")), true);
  assert.equal(isAutoNamed(item("  ", "ソファ")), true);
  assert.equal(isAutoNamed(item("ソファ", "ソファ")), true);
  assert.equal(isAutoNamed(item("母のソファ", "ソファ")), false);
  assert.equal(isAutoNamed(item("母のソファ", null)), false);
  assert.equal(isAutoNamed(item(null, null)), false);
});

test("一覧の見出し: AI の名前には（自動）を添える", () => {
  const items = [item(null, "ソファ", 0), item("食器棚", null, 1), item(null, null, 2)];
  assert.equal(caseItemsLabel({ items, item_count: 3 }), "ソファ（自動）、食器棚 ほか1点");
  assert.equal(caseItemsLabel({ items: [item(" ", null)], item_count: 1 }), "品物 1 点");
});

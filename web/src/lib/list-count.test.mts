import assert from "node:assert/strict";
import { test } from "node:test";

import { listCountText } from "./list-count.ts";

test("失敗と読み込み中は 0 件と区別する", () => {
  assert.equal(listCountText("failed", 0), "—");
  assert.equal(listCountText("loading", 0), "…");
  assert.equal(listCountText("empty", 0), "0");
  assert.equal(listCountText("list", 3), "3");
});

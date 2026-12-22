import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeSkippedPhotos, photoRejectReason, photoSourceKey, planPhotoAdds } from "./photo-add.ts";

const file = (name: string, size = 10) => ({ name, size, lastModified: 1 });

describe("planPhotoAdds（縮小の前に枚数を決める）", () => {
  it("追加済み・選択内の重複を除いてから上限で切る", () => {
    const plan = planPhotoAdds([file("a"), file("b"), file("b"), file("c"), file("d")], new Set([photoSourceKey(file("a"))]), 2);
    assert.deepEqual(plan.accepted.map((f) => f.name), ["b", "c"]);
    assert.equal(plan.overLimit, 1);
  });
  it("残り 0 以下なら何も受け付けない", () => {
    assert.deepEqual(planPhotoAdds([file("a")], new Set(), -1), { accepted: [], overLimit: 1 });
  });
});

describe("photoRejectReason / describeSkippedPhotos", () => {
  const MAX = 10 * 1024 * 1024;
  it("非対応の形式と大きすぎる写真は理由を返す", () => {
    assert.match(photoRejectReason({ type: "image/heic", size: 1 }, MAX) ?? "", /形式/);
    assert.match(photoRejectReason({ type: "image/jpeg", size: MAX + 1 }, MAX) ?? "", /10MB/);
    assert.equal(photoRejectReason({ type: "", size: 1 }, MAX), null);
  });
  it("追加できなかった分だけを説明する", () => {
    assert.equal(describeSkippedPhotos([], 0, "12枚"), null);
    const text = describeSkippedPhotos([{ name: "x.heic", reason: "形式" }, { name: "y", reason: "形式" }], 3, "12枚") ?? "";
    assert.match(text, /x\.heic/);
    assert.match(text, /ほか1枚/);
    assert.match(text, /3枚は追加されません/);
    assert.doesNotMatch(describeSkippedPhotos([{ name: "z", reason: "もう一度お試しください。" }], 0, "12枚") ?? "", /。。/);
  });
});

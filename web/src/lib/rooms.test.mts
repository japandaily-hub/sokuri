/**
 * rooms.ts の純関数の回帰テスト。
 *
 * 実行（cwd は web）: node --test src/lib/rooms.test.mts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { CASE_PHOTO_LIMIT, ITEM_LIMIT, ITEM_PHOTO_LIMIT, ROOMS, groupByRoom, itemNumbers, roomsNotShot } from "./rooms.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

describe("部屋ごとの整理", () => {
  it("選択肢の順に部屋をまとめ、部屋の中は撮った順を保つ", () => {
    const items = [
      { id: 1, room: "寝室" as const },
      { id: 2, room: "リビング" as const },
      { id: 3, room: "寝室" as const },
    ];
    assert.deepEqual(
      groupByRoom(items).map((g) => [g.room, g.items.map((it) => it.id)]),
      [["リビング", [2]], ["寝室", [1, 3]]],
    );
  });

  it("品物の番号は、送信後と同じ部屋の順で付く", () => {
    const numbers = itemNumbers([
      { id: "a", room: "寝室" },
      { id: "b", room: "リビング" },
    ]);
    assert.deepEqual([numbers.get("b"), numbers.get("a")], [1, 2]);
  });

  it("撮っていない部屋だけを知らせる", () => {
    assert.ok(roomsNotShot([]).includes("台所"));
    assert.ok(!roomsNotShot([{ room: "台所" }]).includes("台所"));
    assert.deepEqual(roomsNotShot(ROOMS.map((room) => ({ room }))), []);
  });
});

describe("backend との一致", () => {
  it("部屋の選択肢が同じ", () => {
    const block = /CaseItemRoom = Literal\[([^\]]+)\]/.exec(read("../../../backend/app/schemas_katadzuke.py"))?.[1] ?? "";
    assert.deepEqual([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]), [...ROOMS]);
  });

  it("点数と枚数の上限が、画面の定数・撮影ガイドと同じ", () => {
    const limits = read("../../../backend/app/core/limits.py");
    const value = (name: string) => Number(new RegExp(`^${name} = (\\d+)$`, "m").exec(limits)?.[1]);
    assert.equal(ITEM_LIMIT, value("MAX_ITEMS_PER_CASE"));
    assert.equal(CASE_PHOTO_LIMIT, value("MAX_PHOTOS_PER_CASE"));
    assert.equal(ITEM_PHOTO_LIMIT, value("MAX_PHOTOS_PER_ITEM"));
    assert.ok(read("../app/photo-guide/page.tsx").includes(`1回の出品につき${CASE_PHOTO_LIMIT}枚`));
    // 画面ごとに数字を書くと、片方だけ直し忘れる（出品後の写真追加が古い上限で止まった）。
    for (const page of ["../app/create/page.tsx", "../app/cases/[id]/page.tsx"]) {
      assert.doesNotMatch(read(page), /const (?:ITEM|CASE_PHOTO|ITEM_PHOTO)_LIMIT/);
    }
  });
});

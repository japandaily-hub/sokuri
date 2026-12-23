/**
 * rooms.ts の純関数の回帰テスト。
 *
 * 実行（cwd は web）: node --test src/lib/rooms.test.mts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { ROOMS, groupByRoom, roomsNotShot } from "./rooms.ts";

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

  it("点数と枚数の上限が、出品画面・撮影ガイドと同じ", () => {
    const limits = read("../../../backend/app/core/limits.py");
    const page = read("../app/create/page.tsx");
    const value = (source: string, name: string) => new RegExp(`^(?:const )?${name} = (\\d+);?$`, "m").exec(source)?.[1];
    assert.ok(value(limits, "MAX_ITEMS_PER_CASE"));
    assert.equal(value(page, "ITEM_LIMIT"), value(limits, "MAX_ITEMS_PER_CASE"));
    assert.equal(value(page, "CASE_PHOTO_LIMIT"), value(limits, "MAX_PHOTOS_PER_CASE"));
    assert.equal(value(page, "ITEM_PHOTO_LIMIT"), value(limits, "MAX_PHOTOS_PER_ITEM"));
    assert.ok(read("../app/photo-guide/page.tsx").includes(`1回の出品につき${value(limits, "MAX_PHOTOS_PER_CASE")}枚`));
  });
});

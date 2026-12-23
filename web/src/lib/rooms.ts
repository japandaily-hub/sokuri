/**
 * 品物を撮った部屋の選択肢。backend の CaseItemRoom（schemas_katadzuke.py）と同じ並び・同じ値にする。
 */
export const ROOMS = [
  "リビング",
  "台所",
  "寝室",
  "個室",
  "和室",
  "洗面所・浴室",
  "玄関",
  "押し入れ・物置",
  "ベランダ・庭",
  "その他",
] as const;
export type Room = (typeof ROOMS)[number];

/** 1回の出品の上限（backend の app/core/limits.py と同じ値。rooms.test.mts が照合する）。 */
export const ITEM_LIMIT = 60;
/** 品物1点あたりの写真の上限。 */
export const ITEM_PHOTO_LIMIT = 12;
/** 1回の出品の写真の合計の上限。 */
export const CASE_PHOTO_LIMIT = 300;

/** たいていの家にある部屋。撮り忘れの声かけだけに使う（無い家もあるので、進むのは止めない）。 */
const COMMON_ROOMS: readonly Room[] = ["リビング", "台所", "寝室", "洗面所・浴室", "玄関", "押し入れ・物置"];

/** 品物を部屋ごとにまとめる（部屋は選択肢の順・品物は元の順）。品物の無い部屋は含めない。 */
export function groupByRoom<T extends { room: Room }>(items: readonly T[]): { room: Room; items: T[] }[] {
  return ROOMS.map((room) => ({ room, items: items.filter((it) => it.room === room) })).filter(
    (group) => group.items.length > 0,
  );
}

/** 名前の無い品物に付ける番号。送信後（部屋の順に並ぶ）と同じ番号になるよう、部屋の順で数える。 */
export function itemNumbers(items: readonly { id: string; room: Room }[]): Map<string, number> {
  return new Map(groupByRoom(items).flatMap((group) => group.items).map((it, i) => [it.id, i + 1]));
}

/** まだ1点も撮っていない、たいていの家にある部屋。 */
export function roomsNotShot(items: readonly { room: Room }[]): Room[] {
  const shot = new Set(items.map((it) => it.room));
  return COMMON_ROOMS.filter((room) => !shot.has(room));
}

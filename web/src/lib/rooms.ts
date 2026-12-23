/**
 * 品物を撮った部屋の選択肢。backend の CaseItemRoom（schemas_katadzuke.py）と同じ並び・同じ値にする。
 */
export const ROOMS = [
  "リビング",
  "台所",
  "寝室",
  "子ども部屋",
  "和室",
  "洗面所・浴室",
  "玄関",
  "押し入れ・物置",
  "ベランダ・庭",
  "その他",
] as const;
export type Room = (typeof ROOMS)[number];

/** たいていの家にある部屋。撮り忘れの声かけだけに使う（無い家もあるので、進むのは止めない）。 */
const COMMON_ROOMS: readonly Room[] = ["リビング", "台所", "寝室", "洗面所・浴室", "玄関", "押し入れ・物置"];

/** 品物を部屋ごとにまとめる（部屋は選択肢の順・品物は元の順）。品物の無い部屋は含めない。 */
export function groupByRoom<T extends { room: Room }>(items: readonly T[]): { room: Room; items: T[] }[] {
  return ROOMS.map((room) => ({ room, items: items.filter((it) => it.room === room) })).filter(
    (group) => group.items.length > 0,
  );
}

/** まだ1点も撮っていない、たいていの家にある部屋。 */
export function roomsNotShot(items: readonly { room: Room }[]): Room[] {
  const shot = new Set(items.map((it) => it.room));
  return COMMON_ROOMS.filter((room) => !shot.has(room));
}

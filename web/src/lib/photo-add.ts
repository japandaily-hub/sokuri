/**
 * 写真を追加するときの共通処理（/create と案件詳細で共用）。
 * 上限で先に切ってから 1 枚ずつ縮小する（多枚数を同時にデコードすると端末のメモリが足りなくなる）。
 */

const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const DOWNSCALE_MAX_EDGE = 2000;
const DOWNSCALE_SKIP_BYTES = 1_200_000;

/** 同じ写真の二重追加を見分けるキー（縮小前の元ファイルから作る）。 */
export function photoSourceKey(file: { name: string; size: number; lastModified: number }): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

/**
 * 追加する写真を決める。重複（追加済み・選択内）を除いてから、残り枚数で切る。
 * @param remaining あと追加できる枚数
 */
export function planPhotoAdds<F extends { name: string; size: number; lastModified: number }>(
  files: readonly F[],
  existingKeys: ReadonlySet<string>,
  remaining: number,
): { accepted: F[]; overLimit: number } {
  const seen = new Set(existingKeys);
  const unique = files.filter((file) => {
    const key = photoSourceKey(file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const accepted = unique.slice(0, Math.max(0, remaining));
  return { accepted, overLimit: unique.length - accepted.length };
}

/**
 * 送れない写真の理由。送れるなら null。形式が空（ブラウザが判定できない）はサーバーの判定に任せる。
 * @param maxBytes アップロードできる大きさの上限
 */
export function photoRejectReason(file: { type: string; size: number }, maxBytes: number): string | null {
  if (file.type !== "" && !ALLOWED_TYPES.has(file.type)) {
    return "対応していない形式です（JPEG・PNG・WebP のみ。iPhone の HEIC は変換してください）";
  }
  if (file.size > maxBytes) return `大きすぎます（${Math.floor(maxBytes / (1024 * 1024))}MBまで）`;
  return null;
}

/** 追加できなかった写真の説明。すべて追加できたら null。 */
export function describeSkippedPhotos(
  rejected: readonly { name: string; reason: string }[],
  overLimit: number,
  limitLabel: string,
): string | null {
  const parts: string[] = [];
  if (rejected.length > 0) {
    const [first] = rejected;
    const others = rejected.length > 1 ? `ほか${rejected.length - 1}枚も追加できませんでした。` : "";
    parts.push(`「${first.name}」は追加できませんでした: ${first.reason.replace(/。$/, "")}。${others}`);
  }
  if (overLimit > 0) parts.push(`上限（${limitLabel}）のため、${overLimit}枚は追加されませんでした。`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/* ---- 端末側の縮小（アップロード前） ----
   スマホの原寸写真（3〜10MB）をそのまま送ると通信時間とサーバー側ディスクが持たないため、
   長辺 2000px・JPEG 品質 0.85 に縮小する（縮小に失敗した場合は元ファイルをそのまま使う）。 */
export async function downscaleImage(file: File): Promise<File> {
  if (typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const longEdge = Math.max(bitmap.width, bitmap.height);
    if (longEdge <= DOWNSCALE_MAX_EDGE && file.size <= DOWNSCALE_SKIP_BYTES) {
      bitmap.close();
      return file;
    }
    const scale = Math.min(1, DOWNSCALE_MAX_EDGE / longEdge);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (!blob || blob.size >= file.size) return file;
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
    return new File([blob], name, { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  }
}

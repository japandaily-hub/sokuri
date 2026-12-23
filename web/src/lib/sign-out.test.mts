import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("..", import.meta.url));

test("next-auth の signOut を直接使うのは lib/sign-out.ts だけ（端末の写真・下書きの消し忘れを防ぐ）", () => {
  const offenders = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) =>
      /import\s*(?:\{[^}]*\bsignOut\b[^}]*\}|\*[^;]*)\s*from\s*"next-auth\/react"/.test(readFileSync(join(SRC, file), "utf8")),
    )
    .map((file) => file.replaceAll("\\", "/"));
  assert.deepEqual(offenders, ["lib/sign-out.ts"]);
});

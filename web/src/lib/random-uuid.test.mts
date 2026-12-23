import assert from "node:assert/strict";
import { test } from "node:test";

import { randomUuid } from "./random-uuid.ts";

test("randomUUID が無いブラウザでも UUID v4 を作る", () => {
  const legacy = { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) };
  const made = [randomUuid(), randomUuid(legacy), randomUuid(legacy)];
  for (const id of made) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(made).size, 3);
});

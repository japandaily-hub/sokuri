import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveCreateAuthAction, type CreateAuthInput } from "./create-session.ts";

const base: CreateAuthInput = { resolved: true, token: "t1", accountType: "user", rejectedToken: null, hasWork: true };

describe("resolveCreateAuthAction（写真を失わないログイン切れの扱い）", () => {
  it("初回の確認中は待つ", () => {
    assert.equal(resolveCreateAuthAction({ ...base, resolved: false, token: null }), "wait");
  });
  it("依頼者のトークンがあればそのまま", () => {
    assert.equal(resolveCreateAuthAction(base), "ok");
  });
  it("入力がある間にトークンが消えたら画面を移さない", () => {
    assert.equal(resolveCreateAuthAction({ ...base, token: null }), "relogin");
  });
  it("何も入力していなければログイン画面へ", () => {
    assert.equal(resolveCreateAuthAction({ ...base, token: null, hasWork: false }), "redirect");
  });
  it("拒否されたトークンは使わず、ログインし直して値が変われば使う", () => {
    assert.equal(resolveCreateAuthAction({ ...base, rejectedToken: "t1" }), "relogin");
    assert.equal(resolveCreateAuthAction({ ...base, token: "t2", rejectedToken: "t1" }), "ok");
  });
  it("別タブで業者アカウントに切り替わった場合は使わない", () => {
    assert.equal(resolveCreateAuthAction({ ...base, accountType: "operator" }), "relogin");
  });
});

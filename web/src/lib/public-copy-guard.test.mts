/**
 * 公開ページの表記ガード（2026-10-06 の表記・法務監査で直した表現が戻らないようにする）。
 *
 * 実行（cwd は web）: node --experimental-strip-types --test src/lib/public-copy-guard.test.mts
 * 拡張子を .mts にしている理由は safe-path.test.mts のコメントを参照。
 *
 * ソースの文字列を直接読む簡易な検査。コメント内の言及（「〜を削った」等の経緯）まで拾うと
 * 誤検知になるため、行コメント・ブロックコメントの行は除いてから照合する。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";

const APP_DIR = join(process.cwd(), "src", "app");

/** 公開ページ・共通表記（このテストの対象）。 */
const PUBLIC_FILES = [
  "page.tsx",
  "layout.tsx",
  "faq/page.tsx",
  "company/page.tsx",
  "contact/page.tsx",
  "legal/page.tsx",
  "privacy/page.tsx",
  "terms/page.tsx",
  "terms/TermsTabs.tsx",
  "photo-guide/page.tsx",
  "examples/page.tsx",
  "examples/layout.tsx",
  "business/page.tsx",
  "vendors/page.tsx",
  "verify-email/page.tsx",
  "unsubscribe/page.tsx",
  "login/page.tsx",
  "signup/page.tsx",
  "password-reset/page.tsx",
  "password-reset/confirm/page.tsx",
] as const;

/** コメント行（// ・ * ・ /* ・ {/* で始まる行）を除いた本文。 */
function codeWithoutComments(relPath: string): string {
  const raw = readFileSync(join(APP_DIR, relPath), "utf8");
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line))
    .join("\n");
}

/** [禁止する表現, 理由, 対象を絞る場合のファイル] */
const BANNED: ReadonlyArray<readonly [string, string, readonly string[]?]> = [
  ["第58条の2", "M-5: 業務提供誘引販売の条文で、本サービスと無関係"],
  ["定期的なセキュリティ監査", "C-4: 個人事業の実態と合わない（実施していない措置は書かない）"],
  ["従業員への個人情報保護教育", "C-4: 同上"],
  // contact の入力欄の「例）」プレースホルダは対象外（確認済みのアドレスとして表示しているのは verify-email だけ）
  ["example@email.com", "H-1: ダミーのアドレスを確認済みとして出さない", ["verify-email/page.tsx"]],
  ["成約後に業者からご案内", "H-2/方針①: 代金の流れ（誰が案内するか）を断定しない"],
  // 利用規約の「利用をもって同意」は契約の成立の論点で別扱い（ここではお問い合わせだけを見る）
  ["同意したものとみなします", "M-8: お問い合わせはチェックで明示的に同意を得る", ["contact/page.tsx"]],
  ["同意したものとみなします", "N-2/N-9: LINE の登録・ログインもチェックで明示的に同意を得る", ["login/page.tsx", "signup/page.tsx"]],
  ["値がつかない物も、まとめて", "H-8: 廃棄物の無許可収集を誘う恐れ"],
  ["値がつかない物まで引き取り", "H-8: 同上"],
  ["高くなりやすい", "M-2: 根拠を示せない効果表現"],
  ["買い取ってもらえることが多い", "M-2: 同上"],
  ["5分で完了", "M-2: 同上"],
  ["登録時・取引前に確認", "H-5: 取引前に確認する実装はない"],
  ["中古品として再流通します", "M-3: 再流通の断定"],
  ["会社概要", "M-4: 個人事業のため「運営者情報」"],
  ["家具・家電等は対象外", "M-6: クーリング・オフの対象外物品を簡略化して断定しない"],
  ["「当社」", "M-4: 個人事業のため「運営者」"],
  // N-1: 無料なのはカタヅケの利用料。業者との取引の費用（出張・運搬・処分）は業者ごとに異なる。
  //      規約（TermsTabs）第6条の本文は版数・再同意が絡む運営の判断事項のため、ここでは対象外にする。
  ["引き取りまで、すべて無料", "N-1: 業者との取引の費用まで無料と言い切らない"],
  ["費用は、一切かかりません", "N-1: 同上"],
  ["ユーザーの費用は一切かかりません", "N-1: 同上"],
  // 規約の冒頭の「要点」（terms/page.tsx）は第6条の要約なので、第6条と同時に運営が改める（ここでは対象外）
  [
    "ユーザーの費用は0円",
    "N-1: 同上（0円なのはカタヅケの利用料）",
    ["page.tsx", "legal/page.tsx", "company/page.tsx", "examples/page.tsx", "photo-guide/page.tsx"],
  ],
  ["どの段階でも無料", "N-1: 同上"],
  ["LINE連携済みの方のみ", "N-3: チャット新着はメール登録者にもメールで届く（notify_dispatch）"],
  ["法令上保存が必要な期間を除き", "N-5: 退会時に残す記録の理由は法令ではない（プライバシーポリシー第8条）"],
  ["審査時に確認させていただきます", "N-6: 特商法の遵守を審査で確認する実装はない"],
  ["チャットで調整します", "N-13: 日程は取引画面で業者が出す候補から選ぶ"],
  ["SSL暗号化通信", "N-15: 実際は TLS"],
  ["業者との合意が必要", "キャンセルは完了前なら当事者の一方の操作でできる（transactions.py の cancel）"],
  [
    "成約後にご案内します",
    "運営から支払い方法を案内する機能は無い",
    ["legal/page.tsx", "faq/page.tsx", "privacy/page.tsx", "verify-email/page.tsx", "business/page.tsx"],
  ],
  ["何度でも引き上げ", "引き上げは1回1,000円以上・1入札20回まで（core/limits.py）", ["terms/TermsTabs.tsx"]],
];

describe("公開ページに禁止表現が残っていない", () => {
  for (const file of PUBLIC_FILES) {
    const body = codeWithoutComments(file);
    for (const [phrase, reason, only] of BANNED) {
      if (only && !only.includes(file)) continue;
      it(`${file}: 「${phrase}」を含まない（${reason}）`, () => {
        assert.equal(body.includes(phrase), false);
      });
    }
  }
});

describe("必須の表記がある", () => {
  it("/verify-email は URL の ?email= を読まない（任意の文字列を公式画面に出さない）", () => {
    assert.equal(codeWithoutComments("verify-email/page.tsx").includes('get("email")'), false);
  });

  it("/verify-email・/forbidden・/login・/signup・/unsubscribe は noindex", () => {
    for (const file of [
      "verify-email/layout.tsx",
      "forbidden/page.tsx",
      "login/layout.tsx",
      "signup/layout.tsx",
      "unsubscribe/layout.tsx",
      "password-reset/layout.tsx",
      "password-reset/confirm/layout.tsx",
    ]) {
      assert.match(codeWithoutComments(file), /robots:\s*\{\s*index:\s*false/, file);
    }
  });

  it("プライバシーポリシーに外部サービス・外国にある事業者の条がある（C-3）", () => {
    const body = codeWithoutComments("privacy/page.tsx");
    for (const needle of ["外国にある事業者", "Google LLC", "米国", "Sendinblue SAS", "フランス"]) {
      assert.ok(body.includes(needle), needle);
    }
  });

  it("規約の引き上げの幅と回数が backend の上限値と一致する", () => {
    const limits = readFileSync(join(process.cwd(), "..", "backend", "app", "core", "limits.py"), "utf8");
    const step = Number(limits.match(/^BID_RAISE_MIN_STEP = (\d+)/m)?.[1]);
    const max = Number(limits.match(/^MAX_BID_REVISIONS = (\d+)/m)?.[1]);
    const body = codeWithoutComments("terms/TermsTabs.tsx");
    assert.ok(body.includes(`${step.toLocaleString("en-US")}円以上`), `step=${step}`);
    assert.ok(body.includes(`${max}回まで`), `max=${max}`);
  });

  it("訪問時の本人確認の注記が、氏名・電話を渡さない旨と同じ場所にある（H-4）", () => {
    for (const file of ["page.tsx", "company/page.tsx", "privacy/page.tsx"]) {
      assert.ok(codeWithoutComments(file).includes("業者が法令に基づき本人確認をする場合があります"), file);
    }
  });

  it("/password-reset/confirm は親の canonical を継承しない（N-12）", () => {
    assert.match(codeWithoutComments("password-reset/confirm/layout.tsx"), /canonical:\s*null/);
  });

  it("スキップリンクの飛び先 #main と h1 がある（N-10・H-6）", () => {
    for (const file of [
      "verify-email/page.tsx",
      "unsubscribe/page.tsx",
      "password-reset/page.tsx",
      "password-reset/confirm/page.tsx",
    ]) {
      const body = codeWithoutComments(file);
      assert.match(body, /<main id="main"/, file);
      assert.match(body, /<h1[\s>]/, file);
    }
  });

  it("無料の表示の近くに、業者との取引の費用の注記がある（N-1）", () => {
    for (const file of ["page.tsx", "legal/page.tsx", "company/page.tsx", "examples/page.tsx", "photo-guide/page.tsx"]) {
      assert.ok(codeWithoutComments(file).includes("出張・運搬・処分"), file);
    }
  });

  it("構造化データのロゴは存在するファイル（/icon.png）を指す（M-10）", () => {
    const body = codeWithoutComments("layout.tsx");
    assert.ok(body.includes("/icon.png"));
    assert.equal(body.includes("/icon.svg"), false);
  });
});

/* ------------------------------------------------------------------------------------------
 * 用語統一（QA L3）: 利用者に見える文言に「落札・商品・回収」を戻さない。
 * 「落札」→「成約」、「商品」→「品物」、「回収」→「引き取り」。業者の画面では依頼者を「お客様」と呼ばない。
 * ------------------------------------------------------------------------------------------ */

const SRC_DIR = join(process.cwd(), "src");

/** 走査対象。ディレクトリは配下の .ts/.tsx を再帰で集める（テストファイルは除く）。 */
const TERMINOLOGY_TARGETS = [
  "lib/katadzuke-api.ts",
  "components/kdz/DisclosureNotice.tsx",
  "app/operator",
  "app/password-reset",
  "app/signup",
  "app/mypage",
] as const;

/** 業者向けの画面（依頼者を「お客様」と呼ばない対象）。 */
const VENDOR_FACING_PREFIXES = ["app/operator/", "components/kdz/DisclosureNotice.tsx"] as const;

const TERMINOLOGY_BANNED: ReadonlyArray<readonly [string, string]> = [
  ["落札", "成約に統一（オークションの落札と取り違えられ、古物競りあっせん業の論点にも触れる）"],
  ["商品", "品物に統一（利用者は売り手ではなく、品物を引き取ってもらう側）"],
  ["回収", "引き取りに統一（廃棄物の収集運搬と取り違えられる）"],
];

/**
 * 意図的な残し（ファイル（src からの相対パス）→ 許可する語と理由）。
 * 追加するときは必ず理由を書き、法務・運営の確認が要るものは確認済みの旨を残す。
 */
const ALLOWED_LEFTOVERS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {};

function collectSourceFiles(relPath: string): string[] {
  const abs = join(SRC_DIR, relPath);
  if (statSync(abs).isFile()) return [relPath];
  const out: string[] = [];
  for (const entry of readdirSync(abs)) {
    const child = join(relPath, entry);
    const childAbs = join(SRC_DIR, child);
    if (statSync(childAbs).isDirectory()) {
      out.push(...collectSourceFiles(child));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\./.test(entry)) {
      out.push(child);
    }
  }
  return out;
}

function sourceWithoutComments(relPath: string): string {
  return readFileSync(join(SRC_DIR, relPath), "utf8")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line))
    .join("\n");
}

describe("用語統一: 落札・商品・回収・（業者画面の）お客様を使わない", () => {
  const files = TERMINOLOGY_TARGETS.flatMap(collectSourceFiles);

  it("走査対象が空でない（パス変更で検査が空振りしない）", () => {
    assert.ok(files.length > 20, `files=${files.length}`);
    assert.ok(files.some((f) => f.split(sep).join("/") === "lib/katadzuke-api.ts"));
    assert.ok(files.some((f) => f.split(sep).join("/").startsWith("app/operator/")));
  });

  for (const file of files) {
    const key = relative(SRC_DIR, join(SRC_DIR, file)).split(sep).join("/");
    const body = sourceWithoutComments(file);
    const allowed = new Set((ALLOWED_LEFTOVERS[key] ?? []).map(([word]) => word));
    const banned = [...TERMINOLOGY_BANNED];
    if (VENDOR_FACING_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      banned.push(["お客様", "業者の画面では依頼者と呼ぶ（業者向け規約 TermsTabs は法務確認が要るためここでは対象外）"]);
    }
    for (const [word, reason] of banned) {
      if (allowed.has(word)) continue;
      it(`${key}: 「${word}」を含まない（${reason}）`, () => {
        assert.equal(body.includes(word), false);
      });
    }
  }
});

/* ------------------------------------------------------------------------------------------
 * 運営判断の表記（QA L-5）: 公開ページ・利用者の画面に「手数料」「8%」「査定」を載せない。
 * - 手数料・8%: 料率は運営判断で未公開（公開ページに載せない方針）。
 * - 査定: 現物の査定は成約後に業者が行う。サービス自体が「査定」するかのような表現にしない
 *   （AI が出すのは写真からの品物の読み取りと目安であり、査定額ではない）。
 * 走査対象は公開ページに加え、利用者が見る画面（cases・chat・create・admin・schedule・components/kdz）。
 * ------------------------------------------------------------------------------------------ */

const POLICY_TARGETS = [
  ...PUBLIC_FILES.map((file) => `app/${file}`),
  "app/cases",
  "app/chat",
  "app/create",
  "app/admin",
  "app/schedule",
  "components/kdz",
] as const;

/** 禁止語（表示名・判定の正規表現・理由）。「8%」は 98%・78% などの CSS の数値に当たらないよう直前が数字・小数点・引用符・ハイフンのもの（CSS の top: "8%" や -8%）は除く。 */
const POLICY_BANNED: ReadonlyArray<readonly [string, RegExp, string]> = [
  ["手数料", /手数料/, "運営判断: 料率は公開ページに載せない"],
  ["8%", /(?<![\d.'"-])[8８]\s?[%％]/, "運営判断: 料率は公開ページに載せない"],
  ["査定", /査定/, "現物の査定は成約後に業者が行う。サービスが査定するかのように書かない"],
];

/** 複数行のコメント（{/* … *\/} を含む）と行コメントの行を除いた本文。 */
function sourceWithoutAllComments(relPath: string): string {
  return readFileSync(join(SRC_DIR, relPath), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

/**
 * 意図した残し（src からの相対パス → 許可する語と理由）。追加するときは必ず理由を書く。
 */
const POLICY_ALLOWED: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  "app/terms/TermsTabs.tsx": [
    ["手数料", "規約本文（第6条「利用料金（手数料を含みます）」）は版数・再同意が絡む運営の判断事項。規約改定と同時に直す"],
    ["査定", "業者向け規約本文（入札額は誠実な査定に基づく）は同上。規約改定と同時に直す"],
  ],
  "app/faq/page.tsx": [
    ["査定", "意図した残し: 「一括査定にありがちな〜」は他社サービスとの対比で、本サービスが査定するとは言っていない"],
  ],
};

describe("運営判断の表記: 手数料・8%・査定を公開ページ・利用者の画面に載せない", () => {
  it("許可リストの語は実際にそのファイルに残っている（不要になった許可を放置しない）", () => {
    for (const [key, entries] of Object.entries(POLICY_ALLOWED)) {
      const body = sourceWithoutAllComments(key.replace(/^app\//, "app/"));
      for (const [word] of entries) {
        const pattern = POLICY_BANNED.find(([name]) => name === word)?.[1];
        assert.ok(pattern?.test(body), `${key}: 「${word}」は残っていない`);
      }
    }
  });

  const files = [...new Set(POLICY_TARGETS.flatMap(collectSourceFiles))];

  it("走査対象が空でない（パス変更で検査が空振りしない）", () => {
    assert.ok(files.length > 30, `files=${files.length}`);
    for (const dir of ["app/cases/", "app/chat/", "app/create/", "app/admin/", "app/schedule/", "components/kdz/"]) {
      assert.ok(files.some((f) => f.split(sep).join("/").startsWith(dir)), dir);
    }
  });

  for (const file of files) {
    const key = file.split(sep).join("/");
    const body = sourceWithoutAllComments(file);
    const allowed = new Set((POLICY_ALLOWED[key] ?? []).map(([word]) => word));
    for (const [word, pattern, reason] of POLICY_BANNED) {
      if (allowed.has(word)) continue;
      it(`${key}: 「${word}」を含まない（${reason}）`, () => {
        assert.equal(pattern.test(body), false);
      });
    }
  }
});

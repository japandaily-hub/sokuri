/**
 * backend-api-base（バックエンド API 接続先解決）の回帰テスト。
 *
 * 実行（cwd は web）: node --test src/lib/backend-api-base.test.mts
 * Node 24 の組み込みテストランナーと既定有効の型除去（type stripping）だけで動かす
 * （npm 依存は追加しない）。
 *
 * 拡張子を .mts にしている理由は safe-path.test.mts のコメントを参照
 * （tsconfig の include に一致させず、アプリの型検査・ビルドの対象から外したまま実行する）。
 *
 * web/next.config.ts が phase ごとに assertBuildTimeBackendApiBase・assertDevServerBackendApiBases を
 * 呼ぶ配線は、next.config.ts が "next/constants" と拡張子なしの相対 import を持ち node --test から
 * 読めないため、ここでは検査しない（環境変数を変えた next build・next dev の実測で確かめる）。
 *
 * テストで使う遠隔のホスト名は予約済みの TLD（.test / .invalid）に限る（本番のホスト名は書かない）。
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { BackendApiBaseCandidate, BackendApiBaseEnvironment } from "./backend-api-base.ts";
import {
  ALLOW_REMOTE_API_IN_DEV_ENV,
  assertBuildTimeBackendApiBase,
  assertDevServerBackendApiBases,
  BackendApiBaseNotConfiguredError,
  InvalidBuildTimeBackendApiBaseError,
  isRemoteApiAllowedInDev,
  LOOPBACK_HOSTNAMES,
  publicBackendApiBase,
  RemoteBackendApiBaseInDevError,
  resolveBackendApiBase,
  serverBackendApiBase,
  serverBackendApiBaseCandidates,
} from "./backend-api-base.ts";

const API_URL_CANDIDATE = "API_URL";
const NEXT_PUBLIC_API_URL_CANDIDATE = "NEXT_PUBLIC_API_URL";

const DEV: BackendApiBaseEnvironment = { nodeEnv: "development", allowRemoteInDev: false };
const DEV_ALLOW_REMOTE: BackendApiBaseEnvironment = { nodeEnv: "development", allowRemoteInDev: true };
const PRODUCTION: BackendApiBaseEnvironment = { nodeEnv: "production", allowRemoteInDev: false };

/** 遠隔の接続先の見本。パス・クエリ・認証情報に目印を入れ、文言に漏れていないかを確かめる。 */
const REMOTE_ORIGIN = "https://api.example.test";
const REMOTE_SECRETS = ["kdz-user-sentinel", "kdz-password-sentinel", "kdz-path-sentinel", "kdz-query-sentinel"];
const REMOTE_WITH_SECRETS =
  "https://kdz-user-sentinel:kdz-password-sentinel@api.example.test/kdz-path-sentinel/api/v1?token=kdz-query-sentinel";

/** テスト名・失敗時メッセージの表示用（undefined と空文字・空白を見分けられるようにする）。 */
function describeValue(value: string | undefined): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * assert.throws の第2引数用: 指定したクラスの例外であること、message が全ての部分文字列を含むこと、
 * forbidden（入力の生の値・認証情報）を含まないことを見る。
 */
function rejectsWith(
  errorClass: new (...args: never[]) => Error,
  parts: readonly string[],
  forbidden: readonly string[] = [],
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof errorClass, `想定外の例外: ${String(error)}`);
    assert.equal(error.name, errorClass.name);
    for (const part of parts) {
      assert.ok(error.message.includes(part), `message=${JSON.stringify(error.message)} に ${JSON.stringify(part)} を含まない`);
    }
    for (const secret of forbidden) {
      assert.ok(!error.message.includes(secret), `message=${JSON.stringify(error.message)} が ${JSON.stringify(secret)} を含む`);
    }
    return true;
  };
}

describe("resolveBackendApiBase", () => {
  describe("設定値があればそれを使う（末尾スラッシュ・前後の空白を正規化する）", () => {
    const cases: ReadonlyArray<readonly [input: string, expected: string]> = [
      ["http://localhost:8000/api/v1", "http://localhost:8000/api/v1"],
      ["http://localhost:8000/api/v1/", "http://localhost:8000/api/v1"],
      ["http://localhost:8000/api/v1///", "http://localhost:8000/api/v1"],
      ["  http://localhost:8000/api/v1  ", "http://localhost:8000/api/v1"],
      ["\n http://localhost:8000/api/v1 \n", "http://localhost:8000/api/v1"],
    ];
    for (const [input, expected] of cases) {
      for (const environment of [DEV, PRODUCTION]) {
        it(`${describeValue(input)}（nodeEnv=${environment.nodeEnv}）→ ${expected}`, () => {
          const candidates: readonly BackendApiBaseCandidate[] = [
            { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: input },
          ];
          assert.equal(resolveBackendApiBase(candidates, environment), expected);
        });
      }
    }
  });

  it("空の候補（undefined・\"\"・空白のみ）は飛ばして次の候補を使う", () => {
    const emptyValues: ReadonlyArray<string | undefined> = [undefined, "", "   "];
    for (const emptyValue of emptyValues) {
      const candidates: readonly BackendApiBaseCandidate[] = [
        { envVarName: API_URL_CANDIDATE, value: emptyValue },
        { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: "http://localhost:8000/api/v1" },
      ];
      assert.equal(
        resolveBackendApiBase(candidates, DEV),
        "http://localhost:8000/api/v1",
        `empty value=${describeValue(emptyValue)}`,
      );
    }
  });

  it("先頭の候補が優先される", () => {
    const candidates: readonly BackendApiBaseCandidate[] = [
      { envVarName: API_URL_CANDIDATE, value: "http://localhost:9000/api/v1" },
      { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: "http://localhost:8000/api/v1" },
    ];
    assert.equal(resolveBackendApiBase(candidates, DEV), "http://localhost:9000/api/v1");
  });

  describe("全て未設定なら例外を投げてログを残す（本番 URL へフォールバックしない）", () => {
    const emptyValues: ReadonlyArray<string | undefined> = [undefined, "", "   ", "\n\t"];
    for (const environment of [DEV, DEV_ALLOW_REMOTE, PRODUCTION]) {
      for (const emptyValue of emptyValues) {
        it(`候補が全て ${describeValue(emptyValue)}（${JSON.stringify(environment)}）→ BackendApiBaseNotConfiguredError`, (t) => {
          const errorMock = t.mock.method(console, "error", () => {});
          const candidates: readonly BackendApiBaseCandidate[] = [
            { envVarName: API_URL_CANDIDATE, value: emptyValue },
            { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: emptyValue },
          ];

          let thrownMessage = "";
          assert.throws(
            () => resolveBackendApiBase(candidates, environment),
            (error: unknown) => {
              assert.ok(error instanceof BackendApiBaseNotConfiguredError);
              thrownMessage = error.message;
              return true;
            },
          );
          // 参照した環境変数名が優先順にすべて並ぶこと（/API_URL/ だけでは NEXT_PUBLIC_API_URL にも一致してしまう）。
          assert.ok(
            thrownMessage.includes("（API_URL / NEXT_PUBLIC_API_URL）"),
            `message=${JSON.stringify(thrownMessage)}`,
          );

          assert.equal(errorMock.mock.callCount(), 1);
          const loggedArgs = errorMock.mock.calls[0]?.arguments ?? [];
          assert.equal(loggedArgs.length, 1);
          const loggedMessage = loggedArgs[0];
          assert.ok(typeof loggedMessage === "string" && loggedMessage.includes(thrownMessage));
        });
      }
    }
  });

  describe("開発時はループバックの http(s) だけを通す", () => {
    const loopbackValues = [
      "http://localhost:8000/api/v1",
      "https://localhost/api/v1",
      "http://127.0.0.1:8000/api/v1",
      "http://[::1]:8000/api/v1",
      "http://LOCALHOST:8000/api/v1", // WHATWG URL がホスト名を小文字にする
      "http://[0:0:0:0:0:0:0:1]:8000/api/v1", // 省略形の "[::1]" に正規化される
    ];
    for (const value of loopbackValues) {
      it(`${describeValue(value)} は通す`, (t) => {
        const errorMock = t.mock.method(console, "error", () => {});
        const candidates: readonly BackendApiBaseCandidate[] = [{ envVarName: API_URL_CANDIDATE, value }];
        assert.equal(resolveBackendApiBase(candidates, DEV), value);
        assert.equal(errorMock.mock.callCount(), 0);
      });
    }

    // 本番扱いは "production" の完全一致だけ（表記ゆれ・未設定は開発時として検査する）。
    const nonProductionNodeEnvs: ReadonlyArray<string | undefined> = [
      "development",
      "test",
      undefined,
      "",
      "Production",
      " production",
    ];
    for (const nodeEnv of nonProductionNodeEnvs) {
      it(`nodeEnv=${describeValue(nodeEnv)} で遠隔なら例外（変数名と origin だけを出し、ログにも残す）`, (t) => {
        const errorMock = t.mock.method(console, "error", () => {});
        const candidates: readonly BackendApiBaseCandidate[] = [
          { envVarName: API_URL_CANDIDATE, value: "" },
          { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: REMOTE_WITH_SECRETS },
        ];
        let thrownMessage = "";
        assert.throws(
          () => resolveBackendApiBase(candidates, { nodeEnv, allowRemoteInDev: false }),
          (error: unknown) => {
            rejectsWith(
              RemoteBackendApiBaseInDevError,
              [`${NEXT_PUBLIC_API_URL_CANDIDATE} がローカルではありません（${REMOTE_ORIGIN}）`, ALLOW_REMOTE_API_IN_DEV_ENV],
              [...REMOTE_SECRETS, REMOTE_WITH_SECRETS],
            )(error);
            thrownMessage = (error as Error).message;
            return true;
          },
        );
        assert.equal(errorMock.mock.callCount(), 1);
        const loggedMessage = errorMock.mock.calls[0]?.arguments[0];
        assert.ok(typeof loggedMessage === "string" && loggedMessage.includes(thrownMessage));
        for (const secret of REMOTE_SECRETS) {
          assert.ok(!loggedMessage.includes(secret), `ログが ${secret} を含む`);
        }
      });
    }

    const nearLoopbackValues = [
      "http://127.0.0.2:8000/api/v1", // 127.0.0.0/8 でも許可リスト外（E2E の定義と揃える）
      "http://0.0.0.0:8000/api/v1",
      "http://[::2]:8000/api/v1",
      "http://localhost.:8000/api/v1", // 末尾ドット付きは別のホスト名として扱う
      "http://localhost.example.test/api/v1",
      "http://127.0.0.1.example.test/api/v1",
    ];
    for (const value of nearLoopbackValues) {
      it(`${describeValue(value)} は許可リスト外なので例外`, (t) => {
        t.mock.method(console, "error", () => {});
        const candidates: readonly BackendApiBaseCandidate[] = [{ envVarName: API_URL_CANDIDATE, value }];
        assert.throws(
          () => resolveBackendApiBase(candidates, DEV),
          rejectsWith(RemoteBackendApiBaseInDevError, [`${API_URL_CANDIDATE} がローカルではありません`]),
        );
      });
    }

    const malformedValues = [
      "localhost:8000/api/v1", // スキーム省略（"localhost:" スキームと解釈される）
      "ftp://localhost/api/v1",
      "not-a-url-sentinel",
    ];
    for (const value of malformedValues) {
      it(`${describeValue(value)} は http(s) の URL でないので例外（値は出さない）`, (t) => {
        t.mock.method(console, "error", () => {});
        const candidates: readonly BackendApiBaseCandidate[] = [{ envVarName: API_URL_CANDIDATE, value }];
        assert.throws(
          () => resolveBackendApiBase(candidates, DEV),
          rejectsWith(RemoteBackendApiBaseInDevError, [API_URL_CANDIDATE, "値は表示しません"], [value]),
        );
      });
    }

    it("allowRemoteInDev が true なら遠隔でも通す", (t) => {
      const errorMock = t.mock.method(console, "error", () => {});
      const candidates: readonly BackendApiBaseCandidate[] = [
        { envVarName: API_URL_CANDIDATE, value: "https://api.example.test/api/v1/" },
      ];
      assert.equal(resolveBackendApiBase(candidates, DEV_ALLOW_REMOTE), "https://api.example.test/api/v1");
      assert.equal(errorMock.mock.callCount(), 0);
    });

    it("production では検査しない（next build の開始時に検査済み）", (t) => {
      const errorMock = t.mock.method(console, "error", () => {});
      const candidates: readonly BackendApiBaseCandidate[] = [
        { envVarName: API_URL_CANDIDATE, value: "https://api.example.test/api/v1" },
      ];
      assert.equal(resolveBackendApiBase(candidates, PRODUCTION), "https://api.example.test/api/v1");
      assert.equal(errorMock.mock.callCount(), 0);
    });

    it("見るのは実際に使う候補だけ（後ろの候補が遠隔でも、先頭がループバックなら通す）", () => {
      const candidates: readonly BackendApiBaseCandidate[] = [
        { envVarName: API_URL_CANDIDATE, value: "http://localhost:8000/api/v1" },
        { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: "https://api.example.test/api/v1" },
      ];
      assert.equal(resolveBackendApiBase(candidates, DEV), "http://localhost:8000/api/v1");
    });
  });
});

describe("assertDevServerBackendApiBases（next dev の起動時の検査）", () => {
  it("ループバックと未設定だけなら何もしない", (t) => {
    const warnMock = t.mock.method(console, "warn", () => {});
    assert.doesNotThrow(() =>
      assertDevServerBackendApiBases(
        [
          { envVarName: API_URL_CANDIDATE, value: undefined },
          { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: "http://localhost:8000/api/v1" },
        ],
        false,
      ),
    );
    assert.doesNotThrow(() =>
      assertDevServerBackendApiBases(
        [
          { envVarName: API_URL_CANDIDATE, value: "  " },
          { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: "" },
        ],
        false,
      ),
    );
    assert.equal(warnMock.mock.callCount(), 0);
  });

  // 実際に使う 1 件だけでなく、設定されている候補を全て見ること（ブラウザ側が使う NEXT_PUBLIC_API_URL を含む）。
  const orders: ReadonlyArray<readonly [remoteVar: string, localVar: string]> = [
    [API_URL_CANDIDATE, NEXT_PUBLIC_API_URL_CANDIDATE],
    [NEXT_PUBLIC_API_URL_CANDIDATE, API_URL_CANDIDATE],
  ];
  for (const [remoteVar, localVar] of orders) {
    it(`${remoteVar} が遠隔なら（${localVar} がループバックでも）起動させない`, () => {
      const candidates: readonly BackendApiBaseCandidate[] = [
        { envVarName: API_URL_CANDIDATE, value: remoteVar === API_URL_CANDIDATE ? REMOTE_WITH_SECRETS : "http://localhost:8000/api/v1" },
        {
          envVarName: NEXT_PUBLIC_API_URL_CANDIDATE,
          value: remoteVar === NEXT_PUBLIC_API_URL_CANDIDATE ? REMOTE_WITH_SECRETS : "http://localhost:8000/api/v1",
        },
      ];
      assert.throws(
        () => assertDevServerBackendApiBases(candidates, false),
        rejectsWith(
          RemoteBackendApiBaseInDevError,
          [`${remoteVar} がローカルではありません（${REMOTE_ORIGIN}）`],
          [...REMOTE_SECRETS, REMOTE_WITH_SECRETS],
        ),
      );
    });
  }

  it("遠隔を許しているときは止めず、遠隔の候補ごとに origin だけを警告する", (t) => {
    const warnMock = t.mock.method(console, "warn", () => {});
    assert.doesNotThrow(() =>
      assertDevServerBackendApiBases(
        [
          { envVarName: API_URL_CANDIDATE, value: REMOTE_WITH_SECRETS },
          { envVarName: NEXT_PUBLIC_API_URL_CANDIDATE, value: "http://localhost:8000/api/v1" },
        ],
        true,
      ),
    );
    assert.equal(warnMock.mock.callCount(), 1);
    const warned = warnMock.mock.calls[0]?.arguments[0];
    assert.ok(typeof warned === "string");
    assert.ok(warned.includes(`${ALLOW_REMOTE_API_IN_DEV_ENV}=1`), warned);
    assert.ok(warned.includes(`${API_URL_CANDIDATE} がローカルではありません（${REMOTE_ORIGIN}）`), warned);
    for (const secret of REMOTE_SECRETS) {
      assert.ok(!warned.includes(secret), `警告が ${secret} を含む`);
    }
  });
});

describe("isRemoteApiAllowedInDev", () => {
  it('"1" と完全一致のときだけ true', () => {
    assert.equal(isRemoteApiAllowedInDev("1"), true);
    for (const value of [undefined, "", "0", "true", "TRUE", " 1", "1 ", "yes"]) {
      assert.equal(isRemoteApiAllowedInDev(value), false, `value=${describeValue(value)}`);
    }
  });
});

describe("LOOPBACK_HOSTNAMES", () => {
  it("localhost・127.0.0.1・[::1] の3つだけ（E2E の local-target.ts もこの定義を使う）", () => {
    assert.deepEqual([...LOOPBACK_HOSTNAMES].sort(), ["127.0.0.1", "[::1]", "localhost"]);
  });
});

describe("assertBuildTimeBackendApiBase（next build の開始時の検査）", () => {
  describe("http(s) の URL なら通す", () => {
    const accepted = [
      "http://localhost:8000/api/v1",
      "http://127.0.0.1:8000/api/v1",
      "http://[::1]:8000/api/v1",
      "https://api.example.test/api/v1",
      "  https://api.example.test/api/v1/  ",
    ];
    for (const value of accepted) {
      it(describeValue(value), () => {
        assert.doesNotThrow(() => assertBuildTimeBackendApiBase(value));
      });
    }
  });

  describe("未設定（undefined・空文字・空白のみ）はビルドを止める", () => {
    const emptyValues: ReadonlyArray<string | undefined> = [undefined, "", "   ", "\n\t"];
    for (const value of emptyValues) {
      it(describeValue(value), () => {
        assert.throws(
          () => assertBuildTimeBackendApiBase(value),
          rejectsWith(InvalidBuildTimeBackendApiBaseError, ["next build を中止しました", "NEXT_PUBLIC_API_URL が未設定です"]),
        );
      });
    }
  });

  describe("http(s) の URL として解釈できない値はビルドを止め、値を文言に出さない", () => {
    const rejected = [
      "not-a-url-sentinel", // URL として解釈できない
      "api.example.test/api/v1", // スキームなし（URL として解釈できない）
      "//api.example.test/api/v1", // プロトコル相対
      "localhost:8000/api/v1", // スキーム省略（"localhost:" スキームと解釈される）
      "ftp://api.example.test/api/v1",
      "javascript:alert(1)",
    ];
    for (const value of rejected) {
      it(describeValue(value), () => {
        assert.throws(
          () => assertBuildTimeBackendApiBase(value),
          rejectsWith(
            InvalidBuildTimeBackendApiBaseError,
            ["next build を中止しました", "NEXT_PUBLIC_API_URL", "値は表示しません"],
            [value],
          ),
        );
      });
    }
  });

  describe("認証情報（user:password@）を含む値はビルドを止め、認証情報を文言に出さない", () => {
    const secret = "secret-token-sentinel";
    const rejected = [
      `https://user:${secret}@api.example.test/api/v1`,
      `https://${secret}@api.example.test/api/v1`,
      `https://:${secret}@api.example.test/api/v1`,
    ];
    for (const value of rejected) {
      it(describeValue(value), () => {
        assert.throws(
          () => assertBuildTimeBackendApiBase(value),
          rejectsWith(InvalidBuildTimeBackendApiBaseError, ["next build を中止しました", "認証情報"], [secret, value]),
        );
      });
    }
  });
});

describe("serverBackendApiBase / publicBackendApiBase", () => {
  const ENV_KEYS = ["API_URL", "NEXT_PUBLIC_API_URL", "NODE_ENV", ALLOW_REMOTE_API_IN_DEV_ENV] as const;
  type EnvKey = (typeof ENV_KEYS)[number];
  // beforeEach で退避して未設定にし、afterEach で元の値に戻す。process.env に undefined を
  // 代入すると文字列 "undefined" になってしまうため、未設定にするときは必ず delete を使う。
  const savedEnv: Partial<Record<EnvKey, string>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      const current = process.env[key];
      if (current !== undefined) savedEnv[key] = current;
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const saved = savedEnv[key];
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
      delete savedEnv[key];
    }
  });

  it("server は API_URL を NEXT_PUBLIC_API_URL より優先する", () => {
    process.env.NODE_ENV = "development";
    process.env.API_URL = "http://localhost:9000/api/v1";
    process.env.NEXT_PUBLIC_API_URL = "http://localhost:8000/api/v1";
    assert.equal(serverBackendApiBase(), "http://localhost:9000/api/v1");
  });

  it("server は API_URL 未設定なら NEXT_PUBLIC_API_URL を使う", () => {
    process.env.NODE_ENV = "development";
    process.env.NEXT_PUBLIC_API_URL = "http://localhost:8000/api/v1";
    assert.equal(serverBackendApiBase(), "http://localhost:8000/api/v1");
  });

  it("serverBackendApiBaseCandidates は API_URL → NEXT_PUBLIC_API_URL の順で今の値を返す", () => {
    process.env.API_URL = "http://localhost:9000/api/v1";
    assert.deepEqual(serverBackendApiBaseCandidates(), [
      { envVarName: "API_URL", value: "http://localhost:9000/api/v1" },
      { envVarName: "NEXT_PUBLIC_API_URL", value: undefined },
    ]);
  });

  it("public は API_URL を見ない（API_URL だけ設定なら例外）", (t) => {
    t.mock.method(console, "error", () => {});
    process.env.NODE_ENV = "development";
    process.env.API_URL = "http://localhost:9000/api/v1";
    assert.throws(() => publicBackendApiBase(), BackendApiBaseNotConfiguredError);
  });

  for (const nodeEnv of ["development", "production"]) {
    it(`NODE_ENV=${nodeEnv} で未設定なら例外（本番 URL を返さない）`, (t) => {
      t.mock.method(console, "error", () => {});
      process.env.NODE_ENV = nodeEnv;
      assert.throws(() => serverBackendApiBase(), BackendApiBaseNotConfiguredError);
      assert.throws(() => publicBackendApiBase(), BackendApiBaseNotConfiguredError);
    });
  }

  it("開発時に遠隔を向いていたら例外（シェルに残った API_URL 等）", (t) => {
    t.mock.method(console, "error", () => {});
    process.env.NODE_ENV = "development";
    process.env.API_URL = "https://api.example.test/api/v1";
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.test/api/v1";
    assert.throws(() => serverBackendApiBase(), RemoteBackendApiBaseInDevError);
    assert.throws(() => publicBackendApiBase(), RemoteBackendApiBaseInDevError);
  });

  it(`${ALLOW_REMOTE_API_IN_DEV_ENV}=1 のときだけ開発時の遠隔を許す（"true" 等は許さない）`, (t) => {
    t.mock.method(console, "error", () => {});
    process.env.NODE_ENV = "development";
    process.env.API_URL = "https://api.example.test/api/v1";
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.test/api/v1";
    process.env[ALLOW_REMOTE_API_IN_DEV_ENV] = "true";
    assert.throws(() => serverBackendApiBase(), RemoteBackendApiBaseInDevError);
    process.env[ALLOW_REMOTE_API_IN_DEV_ENV] = "1";
    assert.equal(serverBackendApiBase(), "https://api.example.test/api/v1");
    assert.equal(publicBackendApiBase(), "https://api.example.test/api/v1");
  });

  it("NODE_ENV=production では遠隔をそのまま使う（本番の接続先）", () => {
    process.env.NODE_ENV = "production";
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.test/api/v1";
    assert.equal(serverBackendApiBase(), "https://api.example.test/api/v1");
    assert.equal(publicBackendApiBase(), "https://api.example.test/api/v1");
  });
});

/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §中継失敗時のステータス
// 実装意図: docs/arch/proxy.md §エラー型 / §ステータス写像のテスト（#250）
//
// relayAsset がエラークラスをステータスへ落とす写像を検証する（#250）。
//
// **relayAsset には catch が 2 つある。** ① 上流取得（proxyFetch）の catch は
// SsrfBlockedError だけを instanceof で名指し判定し、残りを無条件に 502 へ丸める
// catch-all。② 本文展開（readTextWithLimit / 書き換え / Response 構築）の catch は
// BodyTooLargeError → 413、それ以外 → 502。両方を検証する。
//
// ①の 502 テストが守るのは「FetchTimeoutError を認識している」ことではなく、
// 「未知の例外でもハンドラをクラッシュさせず 502 を返す」という不変条件である。
//
// **proxyFetch だけを差し替える部分モックにする。**
// エラークラスと readTextWithLimit は jest.requireActual で実物を温存する。
// モックしたクラスでは relayAsset 側の instanceof 判定が成立せず、検証したい写像
// そのものが壊れるため。

import { NextRequest } from "next/server";
import {
  SsrfBlockedError,
  TargetNotAllowedError,
  FetchTimeoutError,
} from "@/lib/proxy/fetch";

jest.mock("@/lib/proxy/fetch", () => ({
  ...jest.requireActual("@/lib/proxy/fetch"),
  proxyFetch: jest.fn(),
}));

import { relayAsset } from "@/lib/proxy/relayAsset";
import { proxyFetch } from "@/lib/proxy/fetch";

const mockProxyFetch = proxyFetch as jest.MockedFunction<typeof proxyFetch>;

// assetRateLimiter / relayConcurrencyLimiter / cookieJar はシングルトンでリセット API を
// 持たない。バケットキーは getClientIp が決めるが、既定では PROXY_TRUSTED_IP_HEADER が
// 未設定で**転送ヘッダーを一切信頼せず全リクエストが同一バケット**になるため、
// ヘッダーを変えるだけでは分離できない。テスト中だけ信頼ヘッダーを設定して IP 分離を
// 実効化し、前後で復元する（テスト方針 §2.3）。
//
// なお RateLimiter はキー単位に状態が分離されるためこれで干渉しないが、
// ConcurrencyLimiter の global カウンタはキーに依らず共有である。relayAsset が finally で
// 解放するため各テスト完了後に 0 へ戻り（既定上限 512 に対しテストは数件）実害はない。
const TRUSTED_HEADER = "x-forwarded-for";
let savedTrustedHeader: string | undefined;

let ipSeq = 0;
const makeRequest = () =>
  new NextRequest("https://proxy.example/api/proxy/https/example.com/a.css", {
    headers: { [TRUSTED_HEADER]: `203.0.113.${++ipSeq}` },
  });

const TARGET = "https://example.com/a.css";

// 502 経路は意図的に logError を通るためテスト出力が汚れる。前後で復元する。
let consoleErrorSpy: jest.SpyInstance;

beforeAll(() => {
  savedTrustedHeader = process.env.PROXY_TRUSTED_IP_HEADER;
  process.env.PROXY_TRUSTED_IP_HEADER = TRUSTED_HEADER;
  consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
});

afterAll(() => {
  if (savedTrustedHeader === undefined) {
    delete process.env.PROXY_TRUSTED_IP_HEADER;
  } else {
    process.env.PROXY_TRUSTED_IP_HEADER = savedTrustedHeader;
  }
  consoleErrorSpy.mockRestore();
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("relayAsset のステータス写像（① 上流取得の catch）", () => {
  test.each([
    new SsrfBlockedError("127.0.0.1"),
    new TargetNotAllowedError("http://x.example:8080"),
  ])("$name → 403", async (error) => {
    mockProxyFetch.mockRejectedValueOnce(error);
    const res = await relayAsset(makeRequest(), TARGET);
    expect(mockProxyFetch).toHaveBeenCalled();
    expect(res.status).toBe(403);
  });

  // SsrfBlockedError 以外はすべて catch-all に落ちる。FetchTimeoutError も
  // 名指し判定されているわけではないため、同じ経路であることを対で示す。
  test.each([
    ["FetchTimeoutError", () => new FetchTimeoutError()],
    ["未知の例外", () => new Error("something unexpected")],
  ])("%s → 502（catch-all）", async (_label, makeError) => {
    mockProxyFetch.mockRejectedValueOnce(makeError());
    const res = await relayAsset(makeRequest(), TARGET);
    expect(mockProxyFetch).toHaveBeenCalled();
    expect(res.status).toBe(502);
  });
});

describe("relayAsset のステータス写像（② 本文展開の catch）", () => {
  // CSS は書き換えのため全量バッファするので上限が効く（#134）。上限を極小にして
  // 実物の readTextWithLimit に BodyTooLargeError を投げさせ、413 を確認する。
  let savedLimit: string | undefined;

  beforeAll(() => {
    savedLimit = process.env.PROXY_MAX_BUFFER_BYTES;
    process.env.PROXY_MAX_BUFFER_BYTES = "8";
  });

  afterAll(() => {
    if (savedLimit === undefined) {
      delete process.env.PROXY_MAX_BUFFER_BYTES;
    } else {
      process.env.PROXY_MAX_BUFFER_BYTES = savedLimit;
    }
  });

  test("本文読み取りが失敗 → 502（catch-all）", async () => {
    // BodyTooLargeError 以外で本文展開が失敗する経路。ハンドラをクラッシュ（500）
    // させず 502 に落ちることを固定する。
    const failing = new ReadableStream({
      start(controller) {
        controller.error(new Error("stream broke"));
      },
    });
    mockProxyFetch.mockResolvedValueOnce({
      response: new Response(failing, {
        status: 200,
        headers: { "content-type": "text/css" },
      }),
      finalUrl: TARGET,
    });

    const res = await relayAsset(makeRequest(), TARGET);
    expect(res.status).toBe(502);
  });

  test("CSS が上限超過 → 413", async () => {
    mockProxyFetch.mockResolvedValueOnce({
      response: new Response("a{color:red}body{margin:0}", {
        status: 200,
        headers: { "content-type": "text/css" },
      }),
      finalUrl: TARGET,
    });

    const res = await relayAsset(makeRequest(), TARGET);
    expect(res.status).toBe(413);
  });
});

// 仕様: docs/spec/features/proxy.md §CSS URL 書き換え
describe("CSS の書き換えの上限", () => {
  // 基点の URL が 1,000 文字を超えるので、1 つの参照で 1,000 文字以上増える。
  const finalUrl = `https://example.com/${"p".repeat(1000)}/a.css`;
  const relay = async (css: string, base = finalUrl) => {
    mockProxyFetch.mockResolvedValueOnce({
      response: new Response(css, { headers: { "content-type": "text/css" } }),
      finalUrl: base,
    });
    const res = await relayAsset(makeRequest(), TARGET);
    return { status: res.status, body: await res.text() };
  };

  test.each([
    ["url()", "url(a)"],
    ["@import", '@import "a";'],
  ])("1Mi 文字を超えて増える%sは、本文を返さず 502", async (_label, unit) => {
    expect(await relay(unit.repeat(1100))).toEqual({
      status: 502,
      body: "Bad Gateway",
    });
  });

  test("上限は 1 つの CSS ごとに数え、超えた後の中継に影響しない", async () => {
    await relay("url(a)".repeat(1100));
    for (let i = 0; i < 3; i++) {
      const { status, body } = await relay("url(a)".repeat(900));
      expect(status).toBe(200);
      expect(body.match(/\/api\/proxy\/https\/example\.com/g)).toHaveLength(
        900
      );
    }
  });

  const longHost = `${"日本.".repeat(1000)}x/`;
  const longUp = `/${"é".repeat(2_000)}${"/b/..".repeat(2_700)}`;
  const longBase = `https://example.com/${"p".repeat(15_000)}/a.css`;
  test.each([
    ["増えない url()", "url(x:a)".repeat(30_000), undefined],
    ["増えない @import", '@import "x:a";'.repeat(30_000), undefined],
    ["data: の url()", "url(data:,)".repeat(30_000), undefined],
    ["長い url()", `url(x:${"a".repeat(5_000_000)})`, undefined],
    [
      "エスケープの多い url()",
      `url("x:${"\\\\".repeat(1_000_000)}")`,
      undefined,
    ],
    ["タブの多い url()", `url("x:${"a\t".repeat(1_000_000)}")`, undefined],
    ["タブの多い @import", `@import "x:${"a\t".repeat(1_000_000)}"`, undefined],
    ["長い @import", `@import "x:${"a".repeat(5_000_000)}"`, undefined],
    ["ホストの長い url()", `url(//${longHost})`, undefined],
    ["ホストの長い @import", `@import "//${longHost}"`, undefined],
    ["スキームの後ろのホストの長い url()", `url(http:${longHost})`, undefined],
    ["タブを挟む url()", `url("/\t/${longHost}")`, undefined],
    [
      // 1 つずつは、1 つの URL の上限に収まる。
      "変換の要るホストの多い url()",
      `url(//${"日本.".repeat(900)}:x/)`.repeat(20),
      undefined,
    ],
    ["空白で始まる @import", `@import " //${longHost}"`, undefined],
    ["エスケープで始まる url()", `url(\\2f\\2f ${longHost})`, undefined],
    ["\\ で始まる @import", `@import "\\\\${longHost}"`, undefined],
    [
      "% の多いホストの url()",
      `url(//${"%E6%97%A5.".repeat(400)}x/)`,
      undefined,
    ],
    [
      "XN-- の長いホストの url()",
      `url(//XN--${"a9".repeat(1500)}/)`,
      undefined,
    ],
    ["ユーザー情報の長い url()", `url(//${"a@".repeat(1500)}x/)`, undefined],
    [".. を含む url() の多い CSS", `url(${longUp})`.repeat(50), undefined],
    [
      // 最後の /.. で短くなるので、増える大きさの上限には当たらない。
      ".. を含む @import の多い CSS",
      `@import "${longUp}/..";`.repeat(50),
      undefined,
    ],
    ["長い基点を読み直す url()", "url(//b)".repeat(1500), longBase],
    [
      "基点のホストの長い url()",
      "url(x:a)".repeat(1000),
      `https://${"xn--wgv71a119e.".repeat(14)}example/a.css`,
    ],
  ])("手間のかかりすぎる%sは、本文を返さず 502", async (_label, css, base) => {
    expect(await relay(css, base)).toEqual({
      status: 502,
      body: "Bad Gateway",
    });
  });

  test("参照の多いフォントの CSS は、手間の上限に当たらない", async () => {
    const face = "url(https://日本語.example/s/font/v1/0123456789abcdef.woff2)";
    const css = face.repeat(5000);
    const { status } = await relay(css, "https://日本語.example/css?family=a");
    expect(status).toBe(200);
  });

  test("手間の上限は、参照の数で決まる", async () => {
    // 1 つの参照で 1,000 + 3 × 25 + 10 × 3 = 1,105。45,248 個までが上限に収まる。
    const base = "https://example.com/a.css";
    expect((await relay("url(x:a)".repeat(45_200), base)).status).toBe(200);
    expect((await relay("url(x:a)".repeat(45_300), base)).status).toBe(502);
  });

  test.each(["", "/"])(
    "相対参照 %s… の名前は、ホストとして数えない",
    async (p) => {
      const css = `url(${p}${"%E5%95%86".repeat(10)}.png)`.repeat(5000);
      const { status } = await relay(css, "https://example.com/a.css");
      expect(status).toBe(200);
    }
  );

  test.each([
    ["長いホスト", `//${"日本.".repeat(10_000)}x/`],
    [".. を含む長いパス", `/${"é".repeat(100_000)}${"/b/..".repeat(10_000)}`],
  ])("長すぎる URL（%s）は置き換え、ほかは中継する", async (_label, url) => {
    const css = `@import "${url}";a{b:url(${url});c:url(/c.png)}`;
    expect(await relay(css, "https://example.com/a.css")).toEqual({
      status: 200,
      body: '@import "about:invalid";a{b:url("about:invalid");c:url("/api/proxy/https/example.com/c.png")}',
    });
  });

  test("数 MB の data: は、手間の上限に当たらない", async () => {
    const css = `url(data:font/woff2;base64,${"A".repeat(9_000_000)})`;
    expect(await relay(css)).toEqual({ status: 200, body: css });
  });

  test("元から長い URL は、増えた分だけを数える", async () => {
    const css = `url(${finalUrl})`.repeat(1100);
    const { status, body } = await relay(css);
    expect(status).toBe(200);
    expect(body.length).toBeGreaterThan(css.length);
  });
});

// 仕様: docs/spec/features/proxy.md §非 GET 中継のリクエストヘッダー転送
test.each(["GET", "POST", "PUT", "PATCH", "DELETE"])(
  "%s の中継で、トークンと利用者の IP を proxyFetch に渡さない（#388）",
  async (method) => {
    mockProxyFetch.mockResolvedValue({
      response: new Response("ok"),
      finalUrl: TARGET,
    });
    const ip = `203.0.113.${++ipSeq}`;
    await relayAsset(
      new NextRequest(
        "https://proxy.example/api/proxy/https/example.com/a.css",
        {
          method,
          headers: {
            [TRUSTED_HEADER]: ip,
            "X-Proxy-Token": "secret",
            "CF-Connecting-IP": ip,
            "X-CSRF-Token": "keep",
          },
        }
      ),
      TARGET
    );
    expect(mockProxyFetch).toHaveBeenCalledTimes(1);
    expect(mockProxyFetch.mock.calls[0][1]?.headers).toEqual(
      method === "GET" ? {} : { "x-csrf-token": "keep" }
    );
  }
);

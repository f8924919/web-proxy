/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §レスポンスヘッダー処理
//
// 中継先の Clear-Site-Data が、どの経路の応答でも利用者に届かないこと。届くと、プロキシ自身の
// Cookie とほかの中継先の保存データが消える。

import { NextRequest } from "next/server";

jest.mock("@/lib/proxy/fetch", () => ({
  ...jest.requireActual("@/lib/proxy/fetch"),
  proxyFetch: jest.fn(),
}));
jest.mock("@/lib/proxy/browserFetch", () => ({
  ...jest.requireActual("@/lib/proxy/browserFetch"),
  browserFetch: jest.fn(),
}));

import * as browse from "@/app/browse/[...slug]/route";
import * as browseByQuery from "@/app/browse/route";
import * as asset from "@/app/api/proxy/[...slug]/route";
import * as assetByQuery from "@/app/api/proxy/route";
import { browserFetch } from "@/lib/proxy/browserFetch";
import { proxyFetch } from "@/lib/proxy/fetch";
import {
  isolatedBrowseUrl,
  isolationConfigFromEnv,
} from "@/lib/proxy/isolation";

const mockBrowserFetch = browserFetch as jest.MockedFunction<
  typeof browserFetch
>;
const mockProxyFetch = proxyFetch as jest.MockedFunction<typeof proxyFetch>;
const ENV = [
  "PROXY_AUTH_TOKEN",
  "PROXY_ISOLATION_ORIGIN",
  "PROXY_BROWSER_MODE",
  "PROXY_BROWSER_AUTO_PROMOTE",
];
const saved = ENV.map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  mockProxyFetch.mockReset();
  mockBrowserFetch.mockReset();
});
afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

type Handler = (
  req: NextRequest,
  context?: unknown
) => Response | Promise<Response>;
type Handlers = Record<string, unknown>;

const ASSET_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
// 経路名、ハンドラ、メソッド、中継先のパスから要求のパスを作る関数。
const ROUTES: [string, Handlers, string, (path: string) => string][] = [
  ...["GET", "POST"].map((m): (typeof ROUTES)[number] => [
    `/browse ${m}`,
    browse,
    m,
    (path) => `/browse/https/shop.example${path}`,
  ]),
  [
    "/browse?url= POST",
    browseByQuery,
    "POST",
    (path) => `/browse?url=https://shop.example${path}`,
  ],
  ...ASSET_METHODS.flatMap((m): typeof ROUTES => [
    [
      `/api/proxy ${m}`,
      asset,
      m,
      (path) => `/api/proxy/https/shop.example${path}`,
    ],
    [
      `/api/proxy?url= ${m}`,
      assetByQuery,
      m,
      (path) => `/api/proxy?url=https://shop.example${path}`,
    ],
  ]),
];

const RESPONSES: [string, number, string | null][] = [
  ["text/html", 200, "<p>x</p>"],
  ["text/html", 404, "<p>x</p>"],
  ["text/html", 500, "<p>x</p>"],
  ["text/css", 200, "a{}"],
  ["image/png", 200, "x"],
  ["text/plain", 204, null],
];

// 同じページを続けて開くとループ検出が働くため、要求ごとにパスを変える。
let pathSeq = 0;

describe.each([
  ["通常モード", null],
  ["分離モード", "https://proxy.example"],
])("%s", (_label, isolation) => {
  async function expectRemoved(
    [, handlers, method, toPath]: (typeof ROUTES)[number],
    [type, status, body]: (typeof RESPONSES)[number]
  ) {
    if (isolation) process.env.PROXY_ISOLATION_ORIGIN = isolation;
    const config = isolationConfigFromEnv();
    const origin = config
      ? new URL(isolatedBrowseUrl(config, "https://shop.example/", "")).origin
      : "https://proxy.example";
    const upstream = async (url: string) => ({
      response: new Response(body, {
        status,
        headers: {
          "content-type": type,
          "clear-site-data": '"cookies", "storage", "*"',
          "x-upstream": "1",
        },
      }),
      finalUrl: url,
      removedCookies: [],
      unchangedCookies: [],
    });
    mockProxyFetch.mockImplementation(upstream);
    mockBrowserFetch.mockImplementation(upstream);

    // Next.js は、HEAD を GET のハンドラで受ける。
    const handler = handlers[method === "HEAD" ? "GET" : method] as Handler;
    const res = await handler(
      new NextRequest(origin + toPath(`/${++pathSeq}`), {
        method,
        headers: {
          host: new URL(origin).host,
          "sec-fetch-site": "same-origin",
        },
      })
    );
    // 中継先の応答が返っていること（エラー画面や転送なら、この検査に意味が無い）。
    expect([res.status, res.headers.get("x-upstream")]).toEqual([status, "1"]);
    expect(res.headers.has("clear-site-data")).toBe(false);
  }

  test.each(ROUTES)(
    "%s: 中継先の Clear-Site-Data を返さない",
    async (...route) => {
      for (const response of RESPONSES) await expectRemoved(route, response);
    }
  );

  test("ブラウザティア: 中継先の Clear-Site-Data を返さない", async () => {
    process.env.PROXY_BROWSER_MODE = "on";
    await expectRemoved(ROUTES[0], RESPONSES[0]);
    expect(mockBrowserFetch).toHaveBeenCalledTimes(1);
    expect(mockProxyFetch).not.toHaveBeenCalled();
  });

  test("ブラウザティアへの自動昇格: 中継先の Clear-Site-Data を返さない", async () => {
    process.env.PROXY_BROWSER_AUTO_PROMOTE = "true";
    const challenge = "<title>Just a moment...</title>";
    await expectRemoved(ROUTES[0], ["text/html", 403, challenge]);
    expect(mockProxyFetch).toHaveBeenCalledTimes(1);
    expect(mockBrowserFetch).toHaveBeenCalledTimes(1);
  });
});

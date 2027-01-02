/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §ブラウザティアでの Cookie / Authorization
// テスト方針: docs/testing/policy.md §1.3
//
// 認証情報を、対象にだけ付く形で Playwright へ渡しているかを見る。実際に第三者へ届かない
// ことは、実際の Chromium を使う scripts/check-browser-credentials.mjs で確かめる。

import type { StoredCookie } from "@/lib/proxy/cookieJar";
import type { BrowserCookie } from "@/lib/proxy/browserFetch";

jest.mock("dns/promises", () => {
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  return { __esModule: true, default: { lookup }, lookup };
});

type Paused = {
  requestId: string;
  frameId: string;
  request: { url: string; headers: Record<string, string> };
};
type NetworkCookie = BrowserCookie & {
  partitionKey?: { topLevelSite: string };
};

const TARGET = "https://target.test/page";
const mockNewContext = jest.fn();
const sent: { method: string; params: Record<string, unknown> }[] = [];
// ブラウザの Cookie の保管庫。公開サフィックスの Domain は、実物と同じく、先頭のドットが
// 取れた（そのホストだけの）Cookie になる。
let store: BrowserCookie[] = [];
let onPaused: (event: Paused) => void = () => {};
let onRequest: (request: unknown) => void = () => {};
let onGoto: () => void = () => {};
const mainFrame = {};

const cdp = {
  on: (_event: string, listener: typeof onPaused) => {
    onPaused = listener;
  },
  send: async (method: string, params: Record<string, unknown> = {}) => {
    sent.push({ method, params });
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main" } } };
    }
    if (method === "Network.setCookies") {
      const cookies = params.cookies as NetworkCookie[];
      if (cookies.some((c) => c.value.includes("\t"))) {
        throw new Error("Invalid cookie fields");
      }
      store.push(
        ...cookies.map((c) => ({
          ...c,
          domain: c.domain === ".test" ? "test" : c.domain,
          expires: c.expires ?? -1,
          partitionKey: c.partitionKey?.topLevelSite,
        }))
      );
    }
    return {};
  },
};
const context = {
  addInitScript: async () => {},
  route: async () => {},
  close: async () => {},
  cookies: async () => store.map((c) => ({ ...c })),
  clearCookies: async (filter: { name: string; domain: string }) => {
    store = store.filter(
      (c) => c.name !== filter.name || c.domain !== filter.domain
    );
  },
  newCDPSession: async () => cdp,
  newPage: async () => ({
    on: (_event: string, listener: typeof onRequest) => {
      onRequest = listener;
    },
    mainFrame: () => mainFrame,
    goto: async () => onGoto(),
    waitForTimeout: async () => {},
    url: () => TARGET,
    evaluate: async () => 0,
    content: async () => "<html></html>",
  }),
};
jest.mock("playwright", () => ({
  chromium: {
    connectOverCDP: async () => ({
      isConnected: () => true,
      once: () => {},
      newContext: (options: unknown) => {
        mockNewContext(options);
        return context;
      },
    }),
  },
}));

import { browserFetch } from "@/lib/proxy/browserFetch";

const cookie = (over: Partial<StoredCookie> = {}): StoredCookie => ({
  name: "sid",
  value: "1",
  expiresAt: null,
  httpOnly: false,
  partitioned: false,
  domain: null,
  path: "/",
  ...over,
});

beforeAll(() => {
  process.env.PROXY_BROWSER_CDP_URL = "ws://cdp.test/";
  process.env.PROXY_BROWSER_SETTLE_MS = "0";
});
afterAll(() => {
  delete process.env.PROXY_BROWSER_CDP_URL;
  delete process.env.PROXY_BROWSER_SETTLE_MS;
});
beforeEach(() => {
  mockNewContext.mockClear();
  sent.length = 0;
  store = [];
  onGoto = () => {};
});

const registered = () =>
  sent
    .filter((s) => s.method === "Network.setCookies")
    .map((s) => s.params.cookies);

test("Cookie と Authorization を、context 全体のヘッダーとして渡さない", async () => {
  await browserFetch(TARGET, {
    headers: { cookie: "sid=1", authorization: "Basic x" },
    cookies: [cookie()],
  });
  expect(mockNewContext).toHaveBeenCalledTimes(1);
  expect(Object.keys(mockNewContext.mock.calls[0][0])).toEqual(["userAgent"]);
});

describe("Cookie の登録", () => {
  test("対象のホストの Cookie として、属性をそろえて登録する", async () => {
    await browserFetch(TARGET, {
      cookies: [
        cookie({ httpOnly: true, expiresAt: 1900000000500, path: "/p" }),
        cookie({ name: "wide", domain: "target.test", partitioned: true }),
      ],
    });
    const base = { value: "1", secure: true, sameSite: "Lax" };
    expect(registered()).toEqual([
      [
        {
          ...base,
          name: "sid",
          domain: "target.test",
          path: "/p",
          httpOnly: true,
          expires: 1900000000.5,
        },
        {
          ...base,
          name: "wide",
          domain: ".target.test",
          path: "/",
          httpOnly: false,
          partitionKey: {
            topLevelSite: "https://target.test",
            hasCrossSiteAncestor: false,
          },
        },
      ],
    ]);
  });

  test("対象が http なら Secure を付けない", async () => {
    await browserFetch("http://target.test/", { cookies: [cookie()] });
    expect(registered()).toEqual([
      [expect.objectContaining({ secure: false })],
    ]);
  });

  test("不正なものが混ざっていても、ほかは登録し、不正なものを削除扱いにしない", async () => {
    const { removedCookies } = await browserFetch(TARGET, {
      cookies: [
        cookie({ name: "bad", value: "x\ty" }),
        cookie({ name: "notutf8", value: "\xff" }),
        cookie(),
      ],
    });
    expect(store.map((c) => c.name)).toEqual(["sid"]);
    expect(removedCookies).toEqual([]);
  });

  test("公開サフィックスの Domain を持つ Cookie は、開く前に取り除く", async () => {
    let atGoto: string[] = [];
    onGoto = () => {
      atGoto = store.map((c) => c.name);
    };
    const { removedCookies } = await browserFetch(TARGET, {
      cookies: [cookie({ name: "ps", domain: "test" }), cookie()],
    });
    expect(atGoto).toEqual(["sid"]);
    expect(removedCookies).toEqual([]);
  });

  test("更新・追加、削除、変化なしを分けて返し、非 ASCII の値はバイト列で受け渡す", async () => {
    const bytes = (s: string) => Buffer.from(s).toString("latin1");
    onGoto = () => {
      expect(store[0].value).toBe("東京");
      store = store.filter((c) => c.name !== "city");
      store.find((c) => c.name === "sid")!.value = "2";
      store.push({ name: "new", value: "大阪", domain: "target.test" });
      store.push({ name: "ad", value: "1", domain: "ads.test" });
    };
    const result = await browserFetch(TARGET, {
      cookies: [
        cookie({ name: "city", value: bytes("東京") }),
        cookie(),
        cookie({ name: "same" }),
      ],
    });
    expect(
      result.response.headers.getSetCookie().map((c) => c.split(";")[0])
    ).toEqual(["sid=2", `new=${bytes("大阪")}`]);
    expect(result.removedCookies).toEqual([
      { name: "city", value: bytes("東京"), domain: "target.test" },
    ]);
    expect(result.unchangedCookies).toEqual([
      "same=1; Path=/; Secure; SameSite=Lax",
    ]);
  });
});

describe("Authorization の付与", () => {
  // 止められた要求を 1 つ流し、付けて続けた Authorization を返す。
  async function judge(
    url: string,
    {
      frameId = "main",
      headers = { accept: "*/*" } as Record<string, string>,
      navigations = [TARGET],
    } = {}
  ) {
    onGoto = () => {
      for (const navigation of navigations) {
        onRequest({
          url: () => navigation,
          redirectedFrom: () => null,
          isNavigationRequest: () => true,
          frame: () => mainFrame,
        });
      }
      onPaused({ requestId: "r1", frameId, request: { url, headers } });
    };
    await browserFetch(TARGET, { headers: { Authorization: "Basic x" } });
    const { params } = sent.find((s) => s.method === "Fetch.continueRequest")!;
    expect(params.requestId).toBe("r1");
    return params.headers;
  }

  test("対象の origin の要求だけを止める", async () => {
    await browserFetch(TARGET, { headers: { authorization: "Basic x" } });
    expect(sent.find((s) => s.method === "Fetch.enable")!.params).toEqual({
      patterns: [{ urlPattern: "https://target.test/*" }],
    });
  });

  test("対象のページから同じ origin への要求に付け、ほかのヘッダーは残す", async () => {
    expect(await judge("https://target.test/api")).toEqual([
      { name: "accept", value: "*/*" },
      { name: "authorization", value: "Basic x" },
    ]);
  });

  test.each<[string, string, Parameters<typeof judge>[1]]>([
    ["別の origin", "https://third.test/", {}],
    ["別のポート", "https://target.test:8443/", {}],
    ["http", "http://target.test/", {}],
    ["サブドメイン", "https://sub.target.test/", {}],
    ["iframe の中", "https://target.test/", { frameId: "child" }],
    [
      "別の origin を経由した後",
      "https://target.test/",
      { navigations: [TARGET, "https://third.test/", TARGET] },
    ],
    [
      "ページが自分で付けた要求",
      "https://target.test/",
      { headers: { AUTHORIZATION: "Bearer page" } },
    ],
  ])("%s には付けない", async (_label, url, options) => {
    expect(await judge(url, options)).toBeUndefined();
  });

  test("Authorization がなければ、要求を止めない", async () => {
    await browserFetch(TARGET, { cookies: [cookie()] });
    expect(sent.map((s) => s.method)).toEqual(["Network.setCookies"]);
  });
});

const redirectedRequest = { redirectedFrom: () => ({}) };
test.each([
  ["本文の転送", [redirectedRequest], true],
  ["本文の転送の後に、JS で移動", [redirectedRequest, {}], true],
  ["転送なし", [{}], false],
  ["iframe の転送", [{ ...redirectedRequest, frame: () => ({}) }], false],
])(
  "読み込みが時間切れでも、転送の有無を返す（%s）",
  async (_, requests, expected) => {
    onGoto = () => {
      for (const over of requests) {
        onRequest({
          url: () => TARGET,
          isNavigationRequest: () => true,
          frame: () => mainFrame,
          redirectedFrom: () => null,
          ...over,
        });
      }
      throw new Error("Timeout");
    };
    expect((await browserFetch(TARGET)).redirected).toBe(expected);
  }
);

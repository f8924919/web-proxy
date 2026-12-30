/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §SSRF 対策（IP アドレスを直接書いた URL・#374）
// テスト方針: docs/testing/policy.md §1.3
//
// 宛先の URL が検査を通って接続の段階へ進むか、遮断されるかを、入口ごとに確かめる。
// IP を直接書いた URL では connect.lookup フックが呼ばれず、事前検査だけが守る。
// どのアドレスを遮断するかの網羅は fetch.test.ts の isSsrfBlocked で行う。
//
// 外部のネットワークへは出ない。接続は fetch / playwright の差し替えで止め、名前解決は
// 下の表と、IP の文字列（getaddrinfo が問い合わせをしない）だけに限る。

import net from "node:net";

const HOSTS: Record<string, { address: string; family: number }[]> = {
  "public.test": [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:4700:4700::1111", family: 6 },
  ],
  "internal.test": [{ address: "10.0.0.1", family: 4 }],
  "dual.test": [
    { address: "93.184.216.34", family: 4 },
    { address: "::1", family: 6 },
  ],
};

jest.mock("dns/promises", () => {
  const lookup = async (hostname: string, options: { all: true }) => {
    if (HOSTS[hostname]) return HOSTS[hostname];
    if (net.isIP(hostname)) {
      return jest.requireActual("dns/promises").lookup(hostname, options);
    }
    throw Object.assign(new Error(`ENOTFOUND ${hostname}`), {
      code: "ENOTFOUND",
    });
  };
  return { __esModule: true, default: { lookup }, lookup };
});

type RouteHandler = (route: unknown) => Promise<void>;
let routeHandler: RouteHandler | null = null;

jest.mock("playwright", () => ({
  chromium: {
    launch: async () => ({
      isConnected: () => true,
      once: () => {},
      newContext: async () => ({
        addInitScript: async () => {},
        route: async (_pattern: string, handler: RouteHandler) => {
          routeHandler = handler;
        },
        cookies: async () => [],
        close: async () => {},
        newPage: async () => ({
          goto: async () => ({ status: () => 200 }),
          waitForTimeout: async () => {},
          url: () => "http://93.184.216.34/",
          evaluate: async () => 0,
          content: async () => "<html></html>",
        }),
      }),
    }),
  },
}));

import { proxyFetch, SsrfBlockedError } from "@/lib/proxy/fetch";
import { browserFetch } from "@/lib/proxy/browserFetch";

const BLOCKED = [
  // Issue #374 が挙げる IPv6 の直接指定
  "http://[::1]/",
  "http://[::]/",
  "http://[fe80::1]/",
  "http://[fc00::1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:169.254.169.254]/",
  // IPv4 を埋め込む形（NAT64）
  "http://[64:ff9b::169.254.169.254]/",
  // IPv4 とホスト名
  "http://127.0.0.1/",
  "http://internal.test/",
  "http://dual.test/",
];

const ALLOWED = [
  "http://[2606:4700:4700::1111]/",
  "http://93.184.216.34/",
  "http://public.test/",
];

const ORIGIN = "http://93.184.216.34/start";

describe("proxyFetch の宛先の検査（#374）", () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  const redirectTo = (location: string) =>
    new Response(null, { status: 302, headers: { location } });

  test.each(BLOCKED)("直接指定の %s は、接続せずに遮断する", async (url) => {
    await expect(proxyFetch(url)).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(BLOCKED)("転送先の %s は、接続せずに遮断する", async (url) => {
    fetchMock.mockResolvedValueOnce(redirectTo(url));
    await expect(proxyFetch(ORIGIN)).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([ORIGIN]);
  });

  test.each(ALLOWED)("直接指定の %s は、接続の段階へ進む", async (url) => {
    fetchMock.mockResolvedValueOnce(new Response("ok"));
    const { finalUrl } = await proxyFetch(url);
    expect(finalUrl).toBe(url);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([url]);
  });

  test.each(ALLOWED)("転送先の %s は、接続の段階へ進む", async (url) => {
    fetchMock
      .mockResolvedValueOnce(redirectTo(url))
      .mockResolvedValueOnce(new Response("ok"));
    const { finalUrl } = await proxyFetch(ORIGIN);
    expect(finalUrl).toBe(url);
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([ORIGIN, url]);
  });
});

describe("ブラウザティアのサブリクエストの検査（#374）", () => {
  // context.route へ渡されたハンドラを取り出し、要求の URL ごとに結果を見る。
  async function judge(url: string): Promise<string[]> {
    await browserFetch(ORIGIN);
    const actions: string[] = [];
    await routeHandler!({
      request: () => ({ url: () => url }),
      continue: async () => void actions.push("continue"),
      abort: async () => void actions.push("abort"),
    });
    return actions;
  }

  beforeAll(() => {
    process.env.PROXY_BROWSER_SETTLE_MS = "0";
  });
  afterAll(() => {
    delete process.env.PROXY_BROWSER_SETTLE_MS;
  });
  beforeEach(() => {
    routeHandler = null;
  });

  test.each([...BLOCKED, "http://unresolvable.test/"])(
    "%s は中断する",
    async (url) => {
      expect(await judge(url)).toEqual(["abort"]);
    }
  );

  test.each([...ALLOWED, "data:text/plain,x"])("%s は通す", async (url) => {
    expect(await judge(url)).toEqual(["continue"]);
  });

  test("最初の URL が遮断対象なら、ブラウザを使わず SsrfBlockedError を投げる", async () => {
    await expect(browserFetch("http://[::1]/")).rejects.toBeInstanceOf(
      SsrfBlockedError
    );
    expect(routeHandler).toBeNull();
  });
});

/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §SSRF 対策（IP アドレスを直接書いた URL・#374）、
//       §中継対象スキーム・ポートの制限（#133）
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

// ページの動きの差し替え。visit は、その時点で要求が出たことを browserFetch へ知らせる。
type Visit = (
  url: string,
  options?: { frame?: unknown; navigation?: boolean }
) => void;
interface PageScript {
  url?: string;
  onGoto?: (visit: Visit) => void;
  onContent?: (visit: Visit) => void;
}
let pageScript: PageScript = {};
let disconnect: (() => void)[] = [];

const mockBrowser = () => ({
  isConnected: () => true,
  once: (_event: string, listener: () => void) => disconnect.push(listener),
  newContext: async () => ({
    addInitScript: async () => {},
    route: async (_pattern: string, handler: RouteHandler) => {
      routeHandler = handler;
    },
    cookies: async () => [],
    close: async () => {},
    newPage: async () => {
      const mainFrame = {};
      let onRequest: (request: unknown) => void = () => {};
      const visit: Visit = (url, options = {}) =>
        onRequest({
          url: () => url,
          isNavigationRequest: () => options.navigation ?? true,
          redirectedFrom: () => null,
          frame: () => {
            if (options.frame === "throws") throw new Error("no frame");
            return options.frame ?? mainFrame;
          },
        });
      return {
        on: (_event: string, listener: typeof onRequest) => {
          onRequest = listener;
        },
        mainFrame: () => mainFrame,
        goto: async () => {
          pageScript.onGoto?.(visit);
          return { status: () => 200 };
        },
        waitForTimeout: async () => {},
        url: () => pageScript.url ?? "http://93.184.216.34/",
        evaluate: async () => 0,
        content: async () => {
          pageScript.onContent?.(visit);
          return "<html></html>";
        },
      };
    },
  }),
});
const mockLaunch = jest.fn();
const mockConnectOverCDP = jest.fn();
jest.mock("playwright", () => ({
  chromium: {
    launch: (...args: unknown[]) => mockLaunch(...args),
    connectOverCDP: (...args: unknown[]) => mockConnectOverCDP(...args),
  },
}));

import http from "node:http";
import {
  proxyFetch,
  sameOrigin,
  SsrfBlockedError,
  TargetNotAllowedError,
} from "@/lib/proxy/fetch";
import { browserFetch } from "@/lib/proxy/browserFetch";

beforeEach(() => {
  pageScript = {};
  mockLaunch.mockReset().mockImplementation(async () => mockBrowser());
  mockConnectOverCDP.mockReset().mockImplementation(async () => mockBrowser());
});
// 共有ブラウザとフィルタを捨て、次のテストを起動からやり直す。
afterEach(() => {
  disconnect.forEach((listener) => listener());
  disconnect = [];
});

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

// アドレスは公開で、ポートだけが許可されていない宛先。
const PORT_BLOCKED = [
  "http://public.test:8080/",
  "https://public.test:8443/",
  "http://93.184.216.34:8080/",
  "http://[2606:4700:4700::1111]:8080/",
];
afterEach(() => {
  delete process.env.PROXY_ALLOWED_PORTS;
});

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

  test.each([...PORT_BLOCKED, "ftp://public.test/", "data:text/plain,x"])(
    "転送先の %s は、許可されていないので接続せずに断る",
    async (url) => {
      fetchMock.mockResolvedValueOnce(redirectTo(url));
      await expect(proxyFetch(ORIGIN)).rejects.toBeInstanceOf(
        TargetNotAllowedError
      );
      expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([ORIGIN]);
    }
  );

  test("2 回目以降の転送先も、ポートを検査する", async () => {
    fetchMock
      .mockResolvedValueOnce(redirectTo("http://public.test/"))
      .mockResolvedValueOnce(redirectTo(PORT_BLOCKED[0]));
    await expect(proxyFetch(ORIGIN)).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("PROXY_ALLOWED_PORTS で許可したポートへは転送を追い、内部のアドレスは断る", async () => {
    process.env.PROXY_ALLOWED_PORTS = "8080";
    fetchMock
      .mockResolvedValueOnce(redirectTo(PORT_BLOCKED[0]))
      .mockResolvedValueOnce(new Response("ok"))
      .mockResolvedValueOnce(redirectTo("http://10.0.0.1:8080/"));
    expect((await proxyFetch(ORIGIN)).finalUrl).toBe(PORT_BLOCKED[0]);
    await expect(proxyFetch(ORIGIN)).rejects.toThrow(
      /SSRF target: 10\.0\.0\.1/
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // 分離モード（#156）。別の origin の内容を、転送元のサブドメインで出さないための停止。
  describe("stopAtRedirect", () => {
    const reply = (status: number, location: string) =>
      new Response(null, { status, headers: { location } });
    const stop = {
      stopAtRedirect: (from: string, to: string) => !sameOrigin(from, to),
    };

    test.each([
      [301, 302],
      [302, 302],
      [303, 303],
      [307, 307],
      [308, 307],
    ])("別の origin への %i は追わず、%i として返す", async (from, to) => {
      fetchMock.mockResolvedValueOnce(reply(from, "http://public.test/x#h"));
      const { redirect, finalUrl } = await proxyFetch(ORIGIN, stop);
      expect(redirect).toEqual({ url: "http://public.test/x#h", status: to });
      expect(finalUrl).toBe(ORIGIN);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test("同じ origin への転送は追う", async () => {
      fetchMock
        .mockResolvedValueOnce(reply(302, "/next"))
        .mockResolvedValueOnce(new Response("ok"));
      const { redirect, finalUrl } = await proxyFetch(ORIGIN, stop);
      expect(redirect).toBeUndefined();
      expect(finalUrl).toBe(new URL("/next", ORIGIN).href);
    });

    test("POST が GET に変わった後の 307 は 303 で返す（本文を別の origin へ渡さない）", async () => {
      fetchMock
        .mockResolvedValueOnce(reply(302, "/next"))
        .mockResolvedValueOnce(reply(307, "http://public.test/x"));
      const { redirect } = await proxyFetch(ORIGIN, {
        ...stop,
        method: "POST",
        body: "password=secret",
      });
      expect(redirect?.status).toBe(303);
    });

    test("http(s) 以外への転送は、従来どおり断る", async () => {
      fetchMock.mockResolvedValueOnce(reply(302, "ftp://public.test/"));
      await expect(proxyFetch(ORIGIN, stop)).rejects.toBeInstanceOf(
        TargetNotAllowedError
      );
    });
  });
});

beforeAll(() => {
  process.env.PROXY_BROWSER_SETTLE_MS = "0";
});
afterAll(() => {
  delete process.env.PROXY_BROWSER_SETTLE_MS;
});

describe("ブラウザティアの出口フィルタの配線", () => {
  afterEach(() => {
    delete process.env.PROXY_BROWSER_PROXY_SERVER;
    jest.restoreAllMocks();
  });

  const status = (port: string) =>
    new Promise<number | string>((resolve) => {
      http
        .get({ host: "127.0.0.1", port, path: "http://public.test/" }, (res) =>
          resolve(res.statusCode!)
        )
        .on("error", (err: NodeJS.ErrnoException) => resolve(err.code!));
    });

  test("Chromium を、動いているフィルタと WebRTC の引数つきで起動する", async () => {
    await browserFetch(ORIGIN);
    const { proxy, args } = mockLaunch.mock.calls[0][0];
    expect(proxy).toEqual({
      server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      bypass: "<-loopback>",
      username: expect.any(String),
      password: expect.stringMatching(/.{32}/),
    });
    expect(args).toEqual(
      expect.arrayContaining([
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      ])
    );
    const { port } = new URL(proxy.server);
    expect(await status(port)).toBe(407);
    // ブラウザが切れたら、フィルタも閉じる。
    disconnect.forEach((listener) => listener());
    expect(await status(port)).toBe("ECONNREFUSED");
  });

  test("上流プロキシは Chromium へ渡さず、フィルタの先につなぐ", async () => {
    process.env.PROXY_BROWSER_PROXY_SERVER = "http://upstream.test:3128";
    await browserFetch(ORIGIN);
    expect(mockLaunch.mock.calls[0][0].proxy.server).toMatch(/127\.0\.0\.1/);
  });

  test("フィルタを用意できなければ Chromium を起動せずに失敗し、次の要求でやり直す", async () => {
    process.env.PROXY_BROWSER_PROXY_SERVER = "socks4://upstream.test:1080";
    await expect(browserFetch(ORIGIN)).rejects.toThrow(/scheme/);
    delete process.env.PROXY_BROWSER_PROXY_SERVER;
    jest.spyOn(http, "createServer").mockImplementationOnce(() => {
      throw new Error("no server");
    });
    await expect(browserFetch(ORIGIN)).rejects.toThrow("no server");
    expect(mockLaunch).not.toHaveBeenCalled();
    await expect(browserFetch(ORIGIN)).resolves.toBeDefined();
  });

  test("Chromium の起動に失敗したらフィルタを閉じ、次の要求でやり直す", async () => {
    mockLaunch.mockRejectedValueOnce(new Error("no chromium"));
    await expect(browserFetch(ORIGIN)).rejects.toThrow("no chromium");
    const { port } = new URL(mockLaunch.mock.calls[0][0].proxy.server);
    expect(await status(port)).toBe("ECONNREFUSED");
    await expect(browserFetch(ORIGIN)).resolves.toBeDefined();
  });
});

describe.each(["launch", "cdp"])("本文を返す前の遷移先の検査（%s）", (mode) => {
  beforeEach(() => {
    if (mode === "cdp") process.env.PROXY_BROWSER_CDP_URL = "ws://cdp.test/";
  });
  afterEach(() => {
    delete process.env.PROXY_BROWSER_CDP_URL;
    expect(mockConnectOverCDP).toHaveBeenCalledTimes(mode === "cdp" ? 1 : 0);
  });
  const blocked = () =>
    expect(browserFetch(ORIGIN)).rejects.toBeInstanceOf(SsrfBlockedError);

  test("goto の転送先が内部なら遮断する", async () => {
    pageScript.onGoto = (visit) => {
      visit(ORIGIN);
      visit("http://10.0.0.1/secret");
    };
    await blocked();
  });

  test("goto の転送先が許可されていないポートなら断り、許可すれば返す", async () => {
    pageScript.onGoto = (visit) => visit(PORT_BLOCKED[0]);
    await expect(browserFetch(ORIGIN)).rejects.toBeInstanceOf(
      TargetNotAllowedError
    );
    process.env.PROXY_ALLOWED_PORTS = "8080";
    expect((await browserFetch(ORIGIN)).response.status).toBe(200);
  });

  test("本文を取っている間に始まった遷移も拾う", async () => {
    pageScript.onContent = (visit) => visit("http://internal.test/");
    await blocked();
  });

  test("遷移と重なって本文の取得が例外になっても、遮断として伝える", async () => {
    pageScript.onContent = (visit) => {
      visit("http://unresolvable.test/");
      visit("http://10.0.0.1/secret");
      throw new Error("the page is navigating");
    };
    await blocked();
  });

  test("要求として現れなくても、最後の URL が内部なら遮断する", async () => {
    pageScript.url = "http://127.0.0.1/secret";
    await blocked();
  });

  test("どのフレームか分からない遷移は、検査の対象にする", async () => {
    pageScript.onGoto = (visit) =>
      visit("http://10.0.0.1/", { frame: "throws" });
    await blocked();
  });

  test("サブフレームとサブリソースが内部を指しても、ページは返す", async () => {
    pageScript.onGoto = (visit) => {
      visit("http://10.0.0.1/", { frame: {} });
      visit("http://10.0.0.1/", { navigation: false });
    };
    const { finalUrl } = await browserFetch(ORIGIN);
    expect(finalUrl).toBe("http://93.184.216.34/");
  });

  test.each(["about:blank", "chrome-error://chromewebdata/"])(
    "何も読み込めていない（%s）なら、空のページを返さず失敗する",
    async (url) => {
      pageScript.url = url;
      await expect(browserFetch(ORIGIN)).rejects.toThrow(/navigation failed/);
    }
  );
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

  beforeEach(() => {
    routeHandler = null;
  });

  test.each([...BLOCKED, ...PORT_BLOCKED, "http://unresolvable.test/"])(
    "%s は中断する",
    async (url) => {
      expect(await judge(url)).toEqual(["abort"]);
    }
  );

  test.each([...ALLOWED, "data:text/plain,x"])("%s は通す", async (url) => {
    expect(await judge(url)).toEqual(["continue"]);
  });

  test("CDP 接続でも中断する", async () => {
    process.env.PROXY_BROWSER_CDP_URL = "ws://cdp.test/";
    try {
      expect(await judge(PORT_BLOCKED[0])).toEqual(["abort"]);
      expect(await judge(BLOCKED[0])).toEqual(["abort"]);
      expect(mockLaunch).not.toHaveBeenCalled();
    } finally {
      delete process.env.PROXY_BROWSER_CDP_URL;
    }
  });

  test("PROXY_ALLOWED_PORTS で許可したポートは通す", async () => {
    process.env.PROXY_ALLOWED_PORTS = "8080";
    expect(await judge(PORT_BLOCKED[0])).toEqual(["continue"]);
  });

  test("最初の URL が遮断対象なら、ブラウザを使わず SsrfBlockedError を投げる", async () => {
    await expect(browserFetch("http://[::1]/")).rejects.toBeInstanceOf(
      SsrfBlockedError
    );
    expect(routeHandler).toBeNull();
  });
});

/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §サブドメインによる origin 分離（#156）
// 中継先 A・B を別のサブドメインに割り当てたときの、ルートの振る舞いを確かめる。上流の取得だけを
// 差し替え、割り当て・セッション・jar・ヘッダーは実物を通す。
import { NextRequest } from "next/server";

jest.mock("@/lib/proxy/fetch", () => ({
  ...jest.requireActual("@/lib/proxy/fetch"),
  proxyFetch: jest.fn(),
}));
jest.mock("@/lib/proxy/browserFetch", () => ({
  ...jest.requireActual("@/lib/proxy/browserFetch"),
  browserFetch: jest.fn(),
}));

import {
  GET as browseGet,
  POST as browsePost,
} from "@/app/browse/[...slug]/route";
import { GET as legacyGet, POST as legacyPost } from "@/app/browse/route";
import {
  GET as assetGet,
  POST as assetPost,
} from "@/app/api/proxy/[...slug]/route";
import { GET as legacyAssetGet } from "@/app/api/proxy/route";
import { GET as unlockGet, POST as unlockPost } from "@/app/unlock/route";
import { isolationLabel } from "@/lib/proxy/isolation";
import { proxyFetch } from "@/lib/proxy/fetch";
import { browserFetch } from "@/lib/proxy/browserFetch";

const mockProxyFetch = proxyFetch as jest.MockedFunction<typeof proxyFetch>;
const mockBrowserFetch = browserFetch as jest.MockedFunction<
  typeof browserFetch
>;

const hostOf = (origin: string) => `${isolationLabel(origin)}.proxy.example`;
const A = "https://a.example";
const B = "https://b.example";
const HOME = "home.proxy.example";

const OWN = { "sec-fetch-site": "same-origin" };
const LINK = {
  "sec-fetch-site": "same-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
};
const FETCH = {
  "sec-fetch-site": "same-site",
  "sec-fetch-mode": "no-cors",
  "sec-fetch-dest": "empty",
};
const IFRAME = { ...LINK, "sec-fetch-dest": "iframe" };

let ipSeq = 0;
function request(
  host: string,
  path: string,
  headers: Record<string, string> = OWN,
  init: { method?: string; body?: string } = {}
) {
  return new NextRequest(`https://${host}${path}`, {
    ...init,
    headers: {
      host,
      "x-real-ip": `198.51.100.${++ipSeq}`,
      ...headers,
    },
  });
}

// 上流の応答を 1 回分だけ用意する。
function upstream(
  body: string,
  {
    url,
    headers = {},
    setCookie,
    status = 200,
    redirect,
  }: {
    url: string;
    headers?: Record<string, string>;
    setCookie?: string;
    status?: number;
    redirect?: { url: string; status: number };
  }
) {
  const h = new Headers({ "content-type": "text/html", ...headers });
  if (setCookie) h.append("set-cookie", setCookie);
  return {
    response: new Response(status === 302 ? null : body, {
      status,
      headers: h,
    }),
    finalUrl: url,
    ...(redirect ? { redirect } : {}),
  };
}

const sentCookie = (call = mockProxyFetch.mock.calls.at(-1)) =>
  (call?.[1]?.headers as Record<string, string> | undefined)?.cookie;

// B にログインし、セッション Cookie を返す。
async function loginToB(value = "secret"): Promise<string> {
  mockProxyFetch.mockResolvedValueOnce(
    upstream("ok", { url: `${B}/login`, setCookie: `sid=${value}` })
  );
  const res = await browseGet(
    request(hostOf(B), "/browse/https/b.example/login")
  );
  return res.headers.getSetCookie()[0].split(";")[0];
}

const ENV = [
  "PROXY_ISOLATION_ORIGIN",
  "PROXY_TRUSTED_IP_HEADER",
  "PROXY_AUTH_TOKEN",
  "PROXY_BROWSER_MODE",
  "PROXY_BROWSER_AUTO_PROMOTE",
];
const saved = ENV.map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  mockProxyFetch.mockReset();
  mockBrowserFetch.mockReset();
  for (const name of ENV) delete process.env[name];
  process.env.PROXY_ISOLATION_ORIGIN = "https://proxy.example";
  process.env.PROXY_TRUSTED_IP_HEADER = "x-real-ip";
});
afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("サブドメインへの割り当て", () => {
  const TARGET = "/browse/https/b.example/p?q=1";
  const EXPECTED = `https://${hostOf(B)}${TARGET}`;

  test.each([hostOf(A), HOME, "proxy.example", "127.0.0.1:3000"])(
    "%s に届いた B へのページ遷移は、中継せずに B のサブドメインへ送る",
    async (host) => {
      for (const res of [
        await browseGet(request(host, TARGET)),
        await browsePost(
          request(host, TARGET, OWN, { method: "POST", body: "x=1" })
        ),
        await legacyPost(
          request(
            host,
            `/browse?url=${encodeURIComponent(`${B}/p?q=1`)}`,
            OWN,
            {
              method: "POST",
              body: "x=1",
            }
          )
        ),
        legacyGet(
          request(host, `/browse?url=${encodeURIComponent(`${B}/p?q=1`)}`)
        ),
      ]) {
        expect(res.status).toBe(307);
        expect(res.headers.get("location")).toBe(EXPECTED);
      }
      expect(mockProxyFetch).not.toHaveBeenCalled();
    }
  );

  test("割り当てたサブドメインでは中継する", async () => {
    mockProxyFetch.mockResolvedValueOnce(
      upstream("<html><head></head><body>B</body></html>", { url: `${B}/` })
    );
    const res = await browseGet(request(hostOf(B), "/browse/https/b.example/"));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`href="https://${HOME}/"`);
    expect(html).toContain("strip(String(v))");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("origin-agent-cluster")).toBe("?1");
  });

  test("転送を、レート制限とループ検出に数えない", async () => {
    for (let i = 0; i < 70; i++) {
      const req = request(hostOf(A), "/browse/https/b.example/same", {
        ...OWN,
        "x-real-ip": "192.0.2.77",
      });
      expect((await browseGet(req)).status).toBe(307);
    }
  });

  test.each([HOME, "proxy.example", "www.proxy.example"])(
    "%s では素材を中継しない",
    async (host) => {
      const res = await assetGet(
        request(host, "/api/proxy/https/evil.example/x.html")
      );
      expect(res.status).toBe(404);
      const legacy = await legacyAssetGet(
        request(host, "/api/proxy?url=https%3A%2F%2Fevil.example%2Fx.html")
      );
      expect(legacy.status).toBe(404);
      expect(mockProxyFetch).not.toHaveBeenCalled();
    }
  );

  test("プロキシ自身を中継先にできない", async () => {
    for (const target of ["proxy.example", HOME, hostOf(B)]) {
      const origin = `https://${target}`;
      const page = await browseGet(
        request(hostOf(origin), `/browse/https/${target}/`)
      );
      const asset = await assetGet(
        request(hostOf(A), `/api/proxy/https/${target}/`)
      );
      expect([page.status, asset.status]).toEqual([403, 403]);
    }
    expect(mockProxyFetch).not.toHaveBeenCalled();
  });

  test("設定が不正なら、分離なしで動かさずに 500 を返す", async () => {
    process.env.PROXY_ISOLATION_ORIGIN = "http://proxy.example";
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const host = hostOf(B);
    const results = [
      await browseGet(request(host, "/browse/https/b.example/")),
      legacyGet(request(host, "/browse?url=https%3A%2F%2Fb.example%2F")),
      await assetGet(request(host, "/api/proxy/https/b.example/x.png")),
    ];
    spy.mockRestore();
    expect(results.map((r) => r.status)).toEqual([500, 500, 500]);
    expect(mockProxyFetch).not.toHaveBeenCalled();
  });
});

describe("ほかのサイトから B のセッションを使えない", () => {
  const PAGE = "/browse/https/b.example/account";
  const ASSET = "/api/proxy/https/b.example/account";

  test("セッション Cookie は __Host-Http- で、B 自身の要求には jar の Cookie が付く", async () => {
    const cookie = await loginToB();
    expect(cookie).toMatch(/^__Host-Http-pxy_sid=/);
    for (const [handler, path] of [
      [browseGet, PAGE],
      [assetGet, ASSET],
    ] as const) {
      mockProxyFetch.mockResolvedValueOnce(
        upstream("me", { url: `${B}/account` })
      );
      await handler(request(hostOf(B), path, { ...OWN, cookie }));
      expect(sentCookie()).toBe("sid=secret");
    }
  });

  test("A のサブドメインの /api/proxy からは、A のセッションしか使われない", async () => {
    await loginToB();
    mockProxyFetch.mockResolvedValueOnce(
      upstream("x", { url: `${B}/account` })
    );
    await assetGet(
      request(hostOf(A), ASSET, {
        ...OWN,
        cookie: "__Host-Http-pxy_sid=a-session",
      })
    );
    expect(sentCookie()).toBeUndefined();
  });

  test.each([
    ["ページへの fetch", browseGet, PAGE, FETCH, "GET"],
    ["ページへの fetch POST", browsePost, PAGE, FETCH, "POST"],
    ["ページの iframe", browseGet, PAGE, IFRAME, "GET"],
    ["素材への fetch", assetGet, ASSET, FETCH, "GET"],
    ["素材への fetch POST", assetPost, ASSET, FETCH, "POST"],
  ] as const)(
    "%s では、Cookie を送らず、応答の Cookie で上書きもしない",
    async (_label, handler, path, headers, method) => {
      const cookie = await loginToB();
      mockProxyFetch.mockResolvedValueOnce(
        upstream("x", { url: `${B}/account`, setCookie: "sid=attacker" })
      );
      const res = await handler(
        request(hostOf(B), path, { ...headers, cookie }, { method })
      );
      expect(res.status).toBe(200);
      expect(sentCookie()).toBeUndefined();
      expect(res.headers.getSetCookie()).toEqual([]);

      mockProxyFetch.mockResolvedValueOnce(
        upstream("me", { url: `${B}/account` })
      );
      await browseGet(request(hostOf(B), PAGE, { ...OWN, cookie }));
      expect(sentCookie()).toBe("sid=secret");
    }
  );

  test("リンクでの遷移には付き、フォーム POST には付かない", async () => {
    const cookie = await loginToB();
    mockProxyFetch.mockResolvedValueOnce(
      upstream("x", { url: `${B}/account` })
    );
    await browseGet(request(hostOf(B), PAGE, { ...LINK, cookie }));
    expect(sentCookie()).toBe("sid=secret");

    mockProxyFetch.mockResolvedValueOnce(
      upstream("x", { url: `${B}/account` })
    );
    await browsePost(
      request(hostOf(B), PAGE, { ...LINK, cookie }, { method: "POST" })
    );
    expect(sentCookie()).toBeUndefined();
  });

  test.each(["on", "promote"])(
    "ブラウザティア（%s）にも、iframe からの要求では Cookie を渡さない",
    async (mode) => {
      const cookie = await loginToB();
      const path = `/browse/https/b.example/browser-${mode}`;
      const url = `${B}/browser-${mode}`;
      if (mode === "on") process.env.PROXY_BROWSER_MODE = "on";
      else process.env.PROXY_BROWSER_AUTO_PROMOTE = "1";
      const challenge = () =>
        upstream("<html><title>Just a moment...</title></html>", {
          url,
          status: 403,
        });
      mockProxyFetch.mockImplementation(async () => challenge());
      mockBrowserFetch.mockImplementation(async () => upstream("x", { url }));

      await browseGet(request(hostOf(B), path, { ...IFRAME, cookie }));
      expect(mockBrowserFetch).toHaveBeenCalledTimes(1);
      expect(mockBrowserFetch.mock.calls[0][1]?.cookies).toEqual([]);
    }
  );

  test("ブラウザティアは、B 自身の要求では Cookie を受け取る", async () => {
    const cookie = await loginToB();
    process.env.PROXY_BROWSER_MODE = "on";
    mockBrowserFetch.mockResolvedValueOnce(
      upstream("x", { url: `${B}/account` })
    );
    await browseGet(request(hostOf(B), PAGE, { ...OWN, cookie }));
    expect(mockBrowserFetch.mock.calls[0][1]?.cookies).toMatchObject([
      { name: "sid", value: "secret" },
    ]);
  });
});

describe("別の origin の内容を A のサブドメインで出さない", () => {
  const PATH = "/browse/https/a.example/go";
  const DEST = `https://${hostOf(B)}/browse/https/b.example/landing`;

  test("上流の転送は B のサブドメインへ渡し、転送の応答の Cookie は A に保存する", async () => {
    mockProxyFetch.mockResolvedValueOnce(
      upstream("", {
        url: `${A}/go`,
        status: 302,
        setCookie: "login=1",
        redirect: { url: `${B}/landing`, status: 303 },
      })
    );
    const res = await browseGet(request(hostOf(A), PATH));
    const stop = mockProxyFetch.mock.calls[0][1]?.stopAtRedirect;
    expect(stop?.(`${A}/go`, `${B}/landing`)).toBe(true);
    expect(stop?.(`${A}/go`, `${B}//landing`)).toBe(true);
    expect(stop?.(`${A}/go`, `${A}/landing`)).toBe(false);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(DEST);

    const cookie = res.headers.getSetCookie()[0].split(";")[0];
    mockProxyFetch.mockResolvedValueOnce(upstream("x", { url: `${A}/` }));
    await browseGet(
      request(hostOf(A), "/browse/https/a.example/", { ...OWN, cookie })
    );
    expect(sentCookie()).toBe("login=1");
  });

  test("ブラウザティアが別の origin で終わったら、内容を捨てて転送する", async () => {
    process.env.PROXY_BROWSER_MODE = "on";
    mockBrowserFetch.mockResolvedValueOnce(
      upstream("B の内容", { url: `${B}/landing` })
    );
    const res = await browseGet(request(hostOf(A), PATH));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(DEST);
    expect(await res.text()).toBe("");
  });

  test("自動昇格の後に別の origin で終わったときも転送する", async () => {
    process.env.PROXY_BROWSER_AUTO_PROMOTE = "1";
    mockProxyFetch.mockResolvedValueOnce(
      upstream("<html><title>Just a moment...</title></html>", {
        url: `${A}/promoted`,
        status: 403,
      })
    );
    mockBrowserFetch.mockResolvedValueOnce(
      upstream("B の内容", { url: `${B}/landing` })
    );
    const res = await browseGet(
      request(hostOf(A), "/browse/https/a.example/promoted")
    );
    expect(mockBrowserFetch).toHaveBeenCalled();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(DEST);
  });

  test("素材として開いた第三者の HTML は sandbox に入る", async () => {
    mockProxyFetch.mockResolvedValueOnce(
      upstream("<script>1</script>", {
        url: "https://evil.example/x.html",
        headers: { "service-worker-allowed": "/" },
      })
    );
    const res = await assetGet(
      request(hostOf(A), "/api/proxy/https/evil.example/x.html", LINK)
    );
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.has("service-worker-allowed")).toBe(false);
  });
});

describe("共有トークン認証との組み合わせ", () => {
  const PATH = "/browse/https/b.example/p?q=1";
  beforeEach(() => {
    process.env.PROXY_AUTH_TOKEN = "tok";
  });

  test("解錠画面は、プロキシ自身のホストでだけ出す", async () => {
    const expected = `https://${HOME}/unlock?redirect=${encodeURIComponent(PATH)}`;
    const blocked = await browseGet(request(hostOf(B), PATH));
    const direct = unlockGet(
      request(hostOf(B), `/unlock?redirect=${encodeURIComponent(PATH)}`)
    );
    const posted = await unlockPost(
      request(
        hostOf(B),
        "/unlock",
        { ...OWN, "content-type": "application/x-www-form-urlencoded" },
        {
          method: "POST",
          body: new URLSearchParams({
            token: "tok",
            redirect: PATH,
          }).toString(),
        }
      )
    );
    for (const res of [blocked, direct, posted]) {
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(expected);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(mockProxyFetch).not.toHaveBeenCalled();
    expect(unlockGet(request(HOME, "/unlock")).status).toBe(200);
  });

  test("1 回の解錠で、全サブドメインに効く Cookie を出す", async () => {
    const res = await unlockPost(
      request(
        HOME,
        "/unlock",
        { ...OWN, "content-type": "application/x-www-form-urlencoded" },
        {
          method: "POST",
          body: new URLSearchParams({
            token: "tok",
            redirect: PATH,
          }).toString(),
        }
      )
    );
    expect(res.headers.get("location")).toBe(PATH);
    expect(res.headers.getSetCookie()).toEqual([
      "__pxy_auth=tok; Domain=proxy.example; Secure; HttpOnly; SameSite=Lax; Path=/",
    ]);
  });
});

describe("分離モードを切ったとき（従来の動作）", () => {
  beforeEach(() => {
    delete process.env.PROXY_ISOLATION_ORIGIN;
  });

  test("どのホストでも、Sec-Fetch-* が無くても、jar を使って中継する", async () => {
    mockProxyFetch.mockResolvedValueOnce(
      upstream("<html><head></head><body></body></html>", {
        url: `${B}/`,
        setCookie: "sid=1",
        headers: {
          "cache-control": "public, max-age=60",
          "access-control-allow-origin": "*",
          "x-frame-options": "DENY",
        },
      })
    );
    const res = await browseGet(
      request("localhost:3000", "/browse/https/b.example/", {})
    );
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toEqual({
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=60",
      "content-type": "text/html; charset=utf-8",
      "set-cookie": expect.stringMatching(
        /^__pxy_sid=[\w-]+; HttpOnly; SameSite=Lax; Path=\/$/
      ),
    });
    expect(await res.text()).not.toContain("strip(String(v))");

    const cookie = res.headers.getSetCookie()[0].split(";")[0];
    mockProxyFetch.mockResolvedValueOnce(
      upstream("x", { url: `${B}/x`, headers: { "content-type": "image/png" } })
    );
    const asset = await assetGet(
      request("localhost:3000", "/api/proxy/https/b.example/x", { cookie })
    );
    expect(sentCookie()).toBe("sid=1");
    expect(Object.fromEntries(asset.headers)).toEqual({
      "content-type": "image/png",
    });
  });

  test("?url= は、従来どおり相対パスへ送る", () => {
    const res = legacyGet(
      request("localhost:3000", "/browse?url=https%3A%2F%2Fb.example%2F", {})
    );
    expect(res.headers.get("location")).toBe("/browse/https/b.example/");
  });

  test("解錠画面を、その場で出す", async () => {
    process.env.PROXY_AUTH_TOKEN = "tok";
    const res = await browseGet(
      request("localhost:3000", "/browse/https/b.example/", {})
    );
    expect(res.status).toBe(401);
  });
});

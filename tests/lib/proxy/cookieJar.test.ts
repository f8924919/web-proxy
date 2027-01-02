/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §サイト間 Cookie アイソレーション / §サイト間アイソレーションの構造的制約

import {
  CookieJar,
  SESSION_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  newSessionId,
  buildSessionCookie,
  resolveSession,
  parseSetCookie,
} from "@/lib/proxy/cookieJar";

const ORIGIN_A = "https://a.example";
const ORIGIN_B = "https://b.example";

describe("newSessionId", () => {
  test("不透明な ID を返し、呼び出しごとに異なる", () => {
    const a = newSessionId();
    const b = newSessionId();
    expect(a).toMatch(/[0-9a-f-]{36}/i);
    expect(a).not.toBe(b);
  });
});

describe("buildSessionCookie", () => {
  test("HttpOnly / SameSite=Lax / Path を付け、Secure は付けない", () => {
    expect(buildSessionCookie("sid123", "")).toBe(
      `${SESSION_COOKIE_NAME}=sid123; HttpOnly; SameSite=Lax; Path=/`
    );
  });

  test("HTTPS 用は __Host-Http- の条件を満たす（BASE_PATH があっても Path=/）", () => {
    expect(buildSessionCookie("sid123", "/proxy/3000", true)).toBe(
      "__Host-Http-pxy_sid=sid123; Secure; HttpOnly; SameSite=Lax; Path=/"
    );
  });

  test("BASE_PATH があれば Path に反映する", () => {
    expect(buildSessionCookie("sid123", "/proxy/3000")).toBe(
      `${SESSION_COOKIE_NAME}=sid123; HttpOnly; SameSite=Lax; Path=/proxy/3000`
    );
  });
});

describe("resolveSession", () => {
  const PLAIN = SESSION_COOKIE_NAME;
  const SECURE = SECURE_SESSION_COOKIE_NAME;
  const resolve = (cookie: string | null, https = true) =>
    resolveSession(
      new Headers({
        ...(cookie === null ? {} : { cookie }),
        ...(https ? { "sec-fetch-site": "none" } : {}),
      })
    );
  const issued = (secure: boolean) => ({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    isNew: true,
    secure,
  });

  test("HTTPS では __Host-Http- の付いた名前だけを使う", () => {
    expect(resolve(`theme=dark; ${SECURE}=own`)).toEqual({
      id: "own",
      isNew: false,
      secure: true,
    });
    // JS から書ける名前は、正規の Cookie の有無によらず無視する。
    expect(resolve(`${PLAIN}=planted; ${SECURE}=own`).id).toBe("own");
    expect(resolve(`${PLAIN}=planted`)).toEqual(issued(true));
    expect(resolve(`__Host-pxy_sid=planted`)).toEqual(issued(true));
    expect(resolve(`${SECURE.toUpperCase()}=planted`)).toEqual(issued(true));
  });

  test("HTTP では __pxy_sid を使う", () => {
    expect(resolve(`theme=dark; ${PLAIN}=own`, false)).toEqual({
      id: "own",
      isNew: false,
      secure: false,
    });
    expect(resolve("theme=dark", false)).toEqual(issued(false));
    expect(resolve(null, false)).toEqual(issued(false));
  });

  test("JS が fetch で付けられる X-Forwarded-Proto では、HTTP 用の名前に落とさない", () => {
    const headers = new Headers({
      cookie: `${PLAIN}=planted`,
      "sec-fetch-site": "same-origin",
      "x-forwarded-proto": "http",
    });
    expect(resolveSession(headers)).toEqual(issued(true));
  });

  test("Sec-Fetch-Site が無くても、HTTPS 用の Cookie が届けばそちらを使う", () => {
    expect(resolve(`${PLAIN}=planted; ${SECURE}=own`, false)).toEqual({
      id: "own",
      isNew: false,
      secure: true,
    });
  });

  test.each([
    ["HTTP", PLAIN, false],
    ["HTTPS", SECURE, true],
  ])("%s で同じ名前が複数届いたら、どれも使わない", (_label, name, https) => {
    expect(resolve(`${name}=planted; ${name}=own`, https)).toEqual(
      issued(https)
    );
  });

  test("空の値は、届いていないものとして扱う", () => {
    expect(resolve(`${PLAIN}=`, false)).toEqual(issued(false));
    expect(resolve(`${PLAIN}=; ${PLAIN}=own`, false).id).toBe("own");
  });
});

describe("parseSetCookie", () => {
  test("name=value を取り出し、属性が無ければ expiresAt は null（セッション cookie）", () => {
    expect(parseSetCookie("sid=abc", 1000)).toEqual({
      name: "sid",
      value: "abc",
      expiresAt: null,
      deleted: false,
      httpOnly: false,
      partitioned: false,
      domain: null,
      path: null,
    });
  });

  test("HttpOnly / Partitioned / Domain / Path を、大文字小文字を問わず読む", () => {
    expect(
      parseSetCookie(
        "sid=abc; HTTPONLY; partitioned; Domain=.Example.COM; path=/App",
        1000
      )
    ).toMatchObject({
      httpOnly: true,
      partitioned: true,
      domain: "example.com",
      path: "/App",
    });
  });

  test.each(["sid=abc; Domain=; Path=", "sid=abc; Domain=.; Path=app"])(
    "空や不正な Domain / Path は指定なしとして扱う（%s）",
    (raw) => {
      expect(parseSetCookie(raw, 1000)).toMatchObject({
        domain: null,
        path: null,
      });
    }
  );

  test("Max-Age を相対秒として now からの絶対時刻に変換する", () => {
    expect(parseSetCookie("sid=abc; Max-Age=100", 1000)).toMatchObject({
      name: "sid",
      value: "abc",
      expiresAt: 1000 + 100 * 1000,
      deleted: false,
    });
  });

  test("Max-Age<=0 は削除指示として deleted=true", () => {
    expect(parseSetCookie("sid=abc; Max-Age=0", 1000)?.deleted).toBe(true);
  });

  test("過去の Expires は削除指示として deleted=true", () => {
    const past = "Thu, 01 Jan 1970 00:00:00 GMT";
    expect(parseSetCookie(`sid=abc; Expires=${past}`, 1000)?.deleted).toBe(
      true
    );
  });

  test("Max-Age は Expires より優先する（RFC 6265）", () => {
    const past = "Thu, 01 Jan 1970 00:00:00 GMT";
    const parsed = parseSetCookie(
      `sid=abc; Expires=${past}; Max-Age=100`,
      1000
    );
    expect(parsed?.deleted).toBe(false);
    expect(parsed?.expiresAt).toBe(1000 + 100 * 1000);
  });

  test("name=value の形でなければ null", () => {
    expect(parseSetCookie("Secure; HttpOnly", 1000)).toBeNull();
  });
});

describe("CookieJar", () => {
  test("store した Cookie を同一セッション・同一 origin で復元する", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=aaa; Path=/"], 0);
    expect(jar.cookieHeader("s1", ORIGIN_A, 0)).toBe("sid=aaa");
  });

  test("複数 Cookie を name=value で連結して返す", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["a=1", "b=2"], 0);
    expect(jar.cookieHeader("s1", ORIGIN_A, 0)).toBe("a=1; b=2");
  });

  test("origin が異なれば混在しない", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=aaa"], 0);
    jar.store("s1", ORIGIN_B, ["sid=bbb"], 0);
    expect(jar.cookieHeader("s1", ORIGIN_A, 0)).toBe("sid=aaa");
    expect(jar.cookieHeader("s1", ORIGIN_B, 0)).toBe("sid=bbb");
  });

  test("セッションが異なれば他セッションの Cookie は見えない", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=aaa"], 0);
    expect(jar.cookieHeader("s2", ORIGIN_A, 0)).toBe("");
  });

  test("未知のセッション・origin は空文字を返す", () => {
    const jar = new CookieJar();
    expect(jar.cookieHeader("none", ORIGIN_A, 0)).toBe("");
  });

  test("同名 Cookie は後勝ちで上書きする", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=old"], 0);
    jar.store("s1", ORIGIN_A, ["sid=new"], 0);
    expect(jar.cookieHeader("s1", ORIGIN_A, 0)).toBe("sid=new");
  });

  test("削除指示（Max-Age=0）で当該 Cookie を取り除く", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=aaa"], 0);
    jar.store("s1", ORIGIN_A, ["sid=x; Max-Age=0"], 0);
    expect(jar.cookieHeader("s1", ORIGIN_A, 0)).toBe("");
  });

  test("失効した Cookie は復元時に返さない", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=aaa; Max-Age=100"], 0);
    expect(jar.cookieHeader("s1", ORIGIN_A, 50_000)).toBe("sid=aaa");
    expect(jar.cookieHeader("s1", ORIGIN_A, 100_001)).toBe("");
  });

  test("最終アクセスから TTL を過ぎたセッションは GC で回収する", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["sid=aaa"], 0);
    // TTL（30分）+ GC 間隔を十分に超える時刻で別セッションを store すると GC が走る。
    const farFuture = 60 * 60 * 1000;
    jar.store("s2", ORIGIN_B, ["sid=bbb"], farFuture);
    expect(jar.cookieHeader("s1", ORIGIN_A, farFuture)).toBe("");
    expect(jar.cookieHeader("s2", ORIGIN_B, farFuture)).toBe("sid=bbb");
  });

  // ブラウザティアが同じ Cookie として登録し直すための属性。
  describe("属性つきの読み出し（cookies）", () => {
    const stored = (url: string, setCookie: string) => {
      const jar = new CookieJar();
      jar.store("s1", url, [setCookie], 0);
      return jar.cookies("s1", new URL(url).origin, 0)[0];
    };

    test("値と属性をそのまま返す", () => {
      expect(
        stored(
          "https://www.a.example/x",
          "sid=1; Max-Age=9; HttpOnly; Partitioned; Domain=a.example; Path=/p"
        )
      ).toEqual({
        name: "sid",
        value: "1",
        expiresAt: 9000,
        httpOnly: true,
        partitioned: true,
        domain: "a.example",
        path: "/p",
      });
    });

    test.each([
      ["https://a.example/", "a.example", "a.example"],
      ["https://a.example/", "b.example", null],
      ["https://a.example/", "www.a.example", null],
      ["https://nota.example/", "a.example", null],
      ["https://93.184.216.34/", "93.184.216.34", null],
      ["https://93.184.216.34/", "216.34", null],
      ["https://[2606:4700::1]/", "[2606:4700::1]", null],
    ])("%s が Domain=%s を出したら %p とする", (url, domain, expected) => {
      expect(stored(url, `sid=1; Domain=${domain}`).domain).toBe(expected);
    });

    test.each([
      ["https://a.example", "/"],
      ["https://a.example/login", "/"],
      ["https://a.example/app/login", "/app"],
      ["https://a.example/app/", "/app"],
    ])("Path がなければ、応答した URL（%s）から %s とする", (url, path) => {
      expect(stored(url, "sid=1").path).toBe(path);
    });

    test("失効したものと、別の origin・セッションのものは返さない", () => {
      const jar = new CookieJar();
      jar.store("s1", ORIGIN_A, ["old=1; Max-Age=1", "sid=1"], 0);
      expect(jar.cookies("s1", ORIGIN_A, 1000).map((c) => c.name)).toEqual([
        "sid",
      ]);
      expect(jar.cookies("s1", ORIGIN_B, 0)).toEqual([]);
      expect(jar.cookies("s2", ORIGIN_A, 0)).toEqual([]);
    });
  });

  test("storeMissing は、保持していない名前だけを足す", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["held=new", "expired=1; Max-Age=1"], 0);
    jar.storeMissing(
      "s1",
      `${ORIGIN_A}/app/page`,
      ["held=old", "expired=2", "added=1; HttpOnly", "invalid"],
      1000
    );
    expect(jar.cookieHeader("s1", ORIGIN_A, 1000)).toBe(
      "held=new; expired=2; added=1"
    );
    expect(jar.cookies("s1", ORIGIN_A, 1000)[2]).toMatchObject({
      httpOnly: true,
      path: "/app",
    });
  });

  test("remove は、値が同じものだけを、その origin から取り除く", () => {
    const jar = new CookieJar();
    jar.store("s1", ORIGIN_A, ["gone=1", "updated=2", "keep=3"], 0);
    jar.store("s1", ORIGIN_B, ["gone=1"], 0);
    jar.remove("s1", ORIGIN_A, [
      { name: "gone", value: "1" },
      { name: "updated", value: "1" },
    ]);
    jar.remove("unknown", ORIGIN_A, [{ name: "keep", value: "3" }]);
    expect(jar.cookieHeader("s1", ORIGIN_A, 0)).toBe("updated=2; keep=3");
    expect(jar.cookieHeader("s1", ORIGIN_B, 0)).toBe("gone=1");
  });
});

test("保存する Cookie が無ければセッションを作らず、使用中のものを追い出さない（#156）", () => {
  const jar = new CookieJar();
  const now = 1_000_000;
  jar.store("used", "https://a.example/", ["sid=1"], now);
  for (let i = 0; i < 10_001; i++) {
    jar.store(`empty-${i}`, "https://a.example/", [], now + 1);
  }
  jar.store("other", "https://a.example/", ["sid=2"], now + 2);
  expect(jar.cookieHeader("used", "https://a.example", now + 3)).toBe("sid=1");
});

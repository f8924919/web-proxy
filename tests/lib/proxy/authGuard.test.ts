/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §トークンの誤りの回数制限

import { AUTH_COOKIE_NAME } from "@/lib/proxy/auth";
import { authorizeRelay, WrongTokenLimiter } from "@/lib/proxy/authGuard";

const wrong = (n: number, prefix = "bad") =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("WrongTokenLimiter", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  // 誤ったトークンを 1 つずつ試す。
  const fail = (limiter: WrongTokenLimiter, key: string, tokens: string[]) =>
    tokens.map((token) => limiter.verify(key, [token], "tok"));

  test("誤りが 10 個までは照合し、次からは正しいトークンでも断る", () => {
    const limiter = new WrongTokenLimiter();
    expect(fail(limiter, "ip", wrong(9))).toEqual(Array(9).fill("denied"));
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("ok");
    expect(limiter.verify("ip", ["bad9"], "tok")).toBe("denied");
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("limited");
    expect(limiter.verify("ip", ["bad10"], "tok")).toBe("limited");
  });

  test("ほかのキーは巻き込まない", () => {
    const limiter = new WrongTokenLimiter();
    fail(limiter, "a", wrong(10));
    expect(limiter.verify("b", ["tok"], "tok")).toBe("ok");
  });

  test("正しいトークンが通っても、誤りの数は戻らない", () => {
    const limiter = new WrongTokenLimiter(2);
    fail(limiter, "ip", ["bad0"]);
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("ok");
    fail(limiter, "ip", ["bad1"]);
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("limited");
  });

  test("同じ誤りの繰り返しは 1 つと数える", () => {
    const limiter = new WrongTokenLimiter();
    fail(limiter, "ip", Array(100).fill("old"));
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("ok");
  });

  test("1 つの要求に並べた値は、それぞれ数える", () => {
    const limiter = new WrongTokenLimiter();
    expect(limiter.verify("ip", wrong(10), "tok")).toBe("denied");
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("limited");
    // 1 回で上限を超える並びは、正しい値が混ざっていても照合しない。
    expect(limiter.verify("ip2", [...wrong(10), "tok"], "tok")).toBe("limited");
    // 残りの枠を超える並びも同じ。
    fail(limiter, "ip3", wrong(8));
    expect(limiter.verify("ip3", ["x", "y", "tok"], "tok")).toBe("limited");
  });

  test("正しい値と一緒に届いた誤りは数えない", () => {
    const limiter = new WrongTokenLimiter(2);
    for (const old of wrong(5)) {
      expect(limiter.verify("ip", [old, "tok"], "tok")).toBe("ok");
    }
  });

  test("未提示は誤りに数えない", () => {
    const limiter = new WrongTokenLimiter(1);
    expect(limiter.verify("ip", [], "tok")).toBe("denied");
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("ok");
    expect(limiter.size).toBe(0);
  });

  test("1 分で解ける。制限中の試行では延びない", () => {
    const limiter = new WrongTokenLimiter();
    fail(limiter, "ip", wrong(10));
    jest.advanceTimersByTime(59_000);
    expect(fail(limiter, "ip", wrong(20, "more"))).toEqual(
      Array(20).fill("limited")
    );
    jest.advanceTimersByTime(1_000);
    expect(limiter.verify("ip", ["tok"], "tok")).toBe("ok");
  });

  test("期限の切れたキーは消え、メモリに溜まらない", () => {
    const limiter = new WrongTokenLimiter();
    for (let i = 0; i < 100; i++) fail(limiter, `ip${i}`, ["bad"]);
    expect(limiter.size).toBe(100);
    jest.advanceTimersByTime(61_000);
    fail(limiter, "new", ["bad"]);
    expect(limiter.size).toBe(1);
  });
});

describe("authorizeRelay", () => {
  const ENV = ["PROXY_AUTH_TOKEN", "PROXY_TRUSTED_IP_HEADER"];
  const saved = ENV.map((name) => [name, process.env[name]] as const);
  let ipSeq = 0;
  let ip = "";

  beforeEach(() => {
    process.env.PROXY_AUTH_TOKEN = "tok";
    process.env.PROXY_TRUSTED_IP_HEADER = "x-real-ip";
    ip = `192.0.2.${++ipSeq}`;
  });
  afterAll(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const header = (token: string) =>
    authorizeRelay(new Headers({ "x-real-ip": ip, "x-proxy-token": token }));
  const cookie = (values: string) =>
    authorizeRelay(
      new Headers({
        "x-real-ip": ip,
        cookie: `${AUTH_COOKIE_NAME}=${values}`,
      })
    );

  test("認証が無効なら、何を提示しても通す", () => {
    delete process.env.PROXY_AUTH_TOKEN;
    expect(authorizeRelay(new Headers())).toBe("ok");
    for (const token of wrong(20)) expect(header(token)).toBe("ok");
  });

  test("ヘッダーか Cookie の一致で通し、不一致と未提示は断る", () => {
    expect(header("tok")).toBe("ok");
    expect(cookie("tok")).toBe("ok");
    expect(header("bad")).toBe("denied");
    expect(authorizeRelay(new Headers({ "x-real-ip": ip }))).toBe("denied");
  });

  test.each([
    ["正しい値が後", "old; __pxy_auth=tok", "ok"],
    ["正しい値が先", "tok; __pxy_auth=old", "ok"],
    ["どれも違う", "old; __pxy_auth=older", "denied"],
  ])("同名の Cookie が並んで届く（%s。#156）", (_label, values, expected) => {
    expect(cookie(values)).toBe(expected);
  });

  test("誤ったヘッダーを、正しい Cookie で補わない", () => {
    expect(
      authorizeRelay(
        new Headers({
          "x-real-ip": ip,
          "x-proxy-token": "bad",
          cookie: `${AUTH_COOKIE_NAME}=tok`,
        })
      )
    ).toBe("denied");
  });

  test("ヘッダーの誤りが続いても、解錠済みの Cookie は止めない", () => {
    for (const token of wrong(10)) expect(header(token)).toBe("denied");
    expect(header("tok")).toBe("limited");
    expect(cookie("tok")).toBe("ok");
  });

  test("Cookie の誤りも数える", () => {
    for (const token of wrong(10)) expect(cookie(token)).toBe("denied");
    expect(cookie("tok")).toBe("limited");
  });

  test("PROXY_TRUSTED_IP_HEADER が未設定なら、回数を制限しない", () => {
    delete process.env.PROXY_TRUSTED_IP_HEADER;
    for (const token of wrong(50)) expect(header(token)).toBe("denied");
    expect(header("tok")).toBe("ok");
  });
});

/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §SSRF 対策 / §POST 中継

import {
  isSsrfBlocked,
  firstBlockedAddress,
  decideSsrfLookup,
  findSsrfCause,
  SsrfBlockedError,
  buildProxyRequestInit,
  DEFAULT_USER_AGENT,
  isRedirectStatus,
  resolveRedirectTarget,
  sameOrigin,
  stripCredentialHeaders,
  nextRedirectMethod,
  maxBufferBytesFromEnv,
  readTextWithLimit,
  resolveCharset,
  BodyTooLargeError,
} from "@/lib/proxy/fetch";

describe("isSsrfBlocked", () => {
  test.each([
    // --- IPv4 ---
    ["127.0.0.1", "loopback"],
    ["127.0.0.2", "loopback range"],
    ["10.0.0.1", "private class A"],
    ["10.255.255.255", "private class A upper"],
    ["172.16.0.1", "private class B lower"],
    ["172.31.255.255", "private class B upper"],
    ["192.168.0.1", "private class C"],
    ["192.168.255.255", "private class C upper"],
    ["169.254.169.254", "cloud metadata"],
    ["169.254.0.1", "link-local"],
    ["0.0.0.0", "unspecified"],
    // --- IPv4 CGNAT 100.64.0.0/10（#130）---
    ["100.64.0.0", "CGNAT lower"],
    ["100.100.50.1", "CGNAT mid"],
    ["100.127.255.255", "CGNAT upper"],
    // --- IPv6（#130）---
    ["::1", "IPv6 loopback"],
    ["::", "IPv6 unspecified"],
    ["fe80::1", "IPv6 link-local"],
    ["febf:ffff::1", "IPv6 link-local upper (fe80::/10)"],
    ["fc00::1", "IPv6 ULA fc00::/7 lower"],
    ["fd12:3456:789a::1", "IPv6 ULA fd00 range"],
    // --- IPv4-mapped IPv6（#130）---
    ["::ffff:127.0.0.1", "IPv4-mapped loopback (dotted)"],
    ["::ffff:169.254.169.254", "IPv4-mapped cloud metadata (dotted)"],
    ["::ffff:7f00:1", "IPv4-mapped loopback (hex)"],
    // --- 表記ゆれ（#374）---
    ["0:0:0:0:0:0:0:1", "IPv6 loopback (expanded)"],
    ["FE80::1%eth0", "IPv6 link-local with zone, upper case"],
    ["0:0:0:0:0:ffff:7f00:1", "IPv4-mapped loopback (expanded)"],
    // --- 対象の IPv4 を埋め込む形（#374）。名前解決はドット、URL は 16 進で届く ---
    ["::127.0.0.1", "IPv4-compatible (dotted)"],
    ["::7f00:1", "IPv4-compatible (hex)"],
    ["::ffff:0:127.0.0.1", "IPv4-translated / SIIT (dotted)"],
    ["::ffff:0:7f00:1", "IPv4-translated / SIIT (hex)"],
    ["64:ff9b::10.0.0.1", "NAT64 (dotted)"],
    ["64:ff9b::a9fe:a9fe", "NAT64 metadata (hex)"],
    ["2002:7f00:1::", "6to4 loopback"],
    ["2002:c0a8:101::1", "6to4 private"],
    ["2001:0:a00:1::f7f7:f7f7", "Teredo: server only (10.0.0.1)"],
    ["2001:0:808:808::80ff:fffe", "Teredo: client only (127.0.0.1)"],
    // --- 公開ユニキャスト 2000::/3 の外（#374）---
    ["64:ff9b:1::808:808", "local-use NAT64 64:ff9b:1::/48"],
    ["100::1", "discard-only"],
    ["fc::1", "reserved 00fc::"],
    ["fe8::1", "reserved 0fe8::"],
    ["1fff:ffff::1", "just below 2000::/3"],
    ["4000::1", "just above 2000::/3"],
    ["5f00::1", "SRv6 SID"],
    ["fec0::1", "site-local fec0::/10"],
    ["ff02::1", "multicast"],
    // --- 文書用（#374）---
    ["2001:db8::1", "documentation 2001:db8::/32"],
    ["2001:db8:ffff::1", "documentation upper"],
    ["3fff::1", "documentation 3fff::/20 lower"],
    ["3fff:fff::1", "documentation 3fff::/20 upper"],
  ])("returns true for %s (%s)", (ip) => {
    expect(isSsrfBlocked(ip)).toBe(true);
  });

  test.each([
    // --- IPv4 ---
    ["1.1.1.1", "public DNS"],
    ["8.8.8.8", "Google DNS"],
    ["93.184.216.34", "example.com"],
    ["172.15.255.255", "just below private class B"],
    ["172.32.0.0", "just above private class B"],
    ["11.0.0.0", "just above private class A"],
    ["192.169.0.0", "just above private class C"],
    ["100.63.255.255", "just below CGNAT"],
    ["100.128.0.0", "just above CGNAT"],
    // --- IPv6 ---
    ["2606:4700:4700::1111", "Cloudflare public IPv6"],
    ["2001:4860:4860::8888", "Google public IPv6"],
    ["2000::1", "2000::/3 lower"],
    ["3fff:1000::1", "just above documentation 3fff::/20"],
    ["2001:db7::1", "just below documentation 2001:db8::/32"],
    ["2001:db9::1", "just above documentation 2001:db8::/32"],
    // --- IPv4-mapped public ---
    ["::ffff:8.8.8.8", "IPv4-mapped public (dotted)"],
    ["::ffff:808:808", "IPv4-mapped public (hex)"],
    // --- 公開の IPv4 を埋め込む形（DNS64 の網では公開サイトがこの形に解決される・#374）---
    ["64:ff9b::8.8.8.8", "NAT64 public (dotted)"],
    ["64:ff9b::808:808", "NAT64 public (hex)"],
    ["::8.8.8.8", "IPv4-compatible public"],
    ["::ffff:0:808:808", "IPv4-translated public"],
    ["2002:808:808::1", "6to4 public"],
    ["2001:0:808:808::f7f7:f7f7", "Teredo: server and client public"],
  ])("returns false for %s (%s)", (ip) => {
    expect(isSsrfBlocked(ip)).toBe(false);
  });
});

describe("firstBlockedAddress（IP ピン留め検査・#129）", () => {
  // 仕様: docs/spec/features/proxy.md §DNS リバインディング / TOCTOU 対策（IP ピン留め）
  test("全アドレスが公開なら null（接続許可）", () => {
    expect(
      firstBlockedAddress([
        { address: "93.184.216.34" },
        { address: "2606:4700:4700::1111" },
      ])
    ).toBeNull();
  });

  test("1 つでもブロック対象（dual-stack の AAAA が ::1）なら、その IP を返す", () => {
    expect(
      firstBlockedAddress([
        { address: "93.184.216.34" }, // 公開 A
        { address: "::1" }, // 危険な AAAA
      ])
    ).toBe("::1");
  });

  test("IPv4 がプライベートなら、その IP を返す", () => {
    expect(firstBlockedAddress([{ address: "127.0.0.1" }])).toBe("127.0.0.1");
  });

  test("空配列は null（呼び出し側が解決失敗として扱う）", () => {
    expect(firstBlockedAddress([])).toBeNull();
  });
});

describe("decideSsrfLookup（connect.lookup ピン留め判定・#129）", () => {
  // 仕様: docs/spec/features/proxy.md §DNS リバインディング / TOCTOU 対策（IP ピン留め）
  // connect.lookup は接続時に呼ばれる。ここで解決された IP がブロック対象なら、
  // 事前検査を通過していても（= リバインディングで応答 IP がすり替わっても）遮断する。

  test("リバインディング: 接続時の解決がループバックなら blocked（事前検査が公開でも遮断）", () => {
    // 事前検査時は公開 IP だったホストが、接続時の再解決で 127.0.0.1 を返すケース。
    expect(
      decideSsrfLookup([{ address: "127.0.0.1", family: 4 }], true)
    ).toEqual({ kind: "blocked", address: "127.0.0.1" });
  });

  test("dual-stack で AAAA が ::1 なら blocked（全件検査）", () => {
    expect(
      decideSsrfLookup(
        [
          { address: "93.184.216.34", family: 4 },
          { address: "::1", family: 6 },
        ],
        true
      )
    ).toEqual({ kind: "blocked", address: "::1" });
  });

  test("all=true: 全件が公開なら検査済み配列をそのまま返す（再解決せず接続＝ピン留め）", () => {
    const addrs = [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ];
    expect(decideSsrfLookup(addrs, true)).toEqual({
      kind: "all",
      addresses: addrs,
    });
  });

  test("all=false: 全件が公開なら先頭アドレスを単一形式で返す", () => {
    expect(
      decideSsrfLookup([{ address: "93.184.216.34", family: 4 }], false)
    ).toEqual({ kind: "single", address: "93.184.216.34", family: 4 });
  });

  test("空配列は empty（解決失敗）", () => {
    expect(decideSsrfLookup([], true)).toEqual({ kind: "empty" });
  });
});

describe("findSsrfCause（403 伝播・#129）", () => {
  // undici は connect.lookup の例外を TypeError の cause に包むため、ネスト cause から
  // SsrfBlockedError を取り出せること（→ 呼び出し側が 403 にマップ）を検証する。
  test("ネストした cause 連鎖から SsrfBlockedError を取り出す", () => {
    const ssrf = new SsrfBlockedError("127.0.0.1");
    const wrapped = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect"), { cause: ssrf }),
    });
    expect(findSsrfCause(wrapped)).toBe(ssrf);
  });

  test("SSRF 由来でないエラーは null（502 経路へ）", () => {
    const other = Object.assign(new TypeError("fetch failed"), {
      cause: new Error("ECONNREFUSED"),
    });
    expect(findSsrfCause(other)).toBeNull();
  });

  test("直接 SsrfBlockedError でも取り出せる", () => {
    const ssrf = new SsrfBlockedError("::1");
    expect(findSsrfCause(ssrf)).toBe(ssrf);
  });
});

describe("buildProxyRequestInit", () => {
  test("defaults_to_get_without_body_and_keeps_base_headers", () => {
    const init = buildProxyRequestInit();
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.duplex).toBeUndefined();
    const headers = init.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe(DEFAULT_USER_AGENT);
    expect(headers["Accept-Encoding"]).toBe("identity");
  });

  describe("既定 User-Agent（#41）", () => {
    // 仕様: docs/spec/features/proxy.md §ターゲットへ送る既定 User-Agent
    // process.env を変えるテストは前後で復元する（テストルール）。
    const ORIGINAL_UA = process.env.PROXY_USER_AGENT;
    afterEach(() => {
      if (ORIGINAL_UA === undefined) delete process.env.PROXY_USER_AGENT;
      else process.env.PROXY_USER_AGENT = ORIGINAL_UA;
    });

    test("既定 UA は現代ブラウザ相当（Chrome 系）の文字列である", () => {
      expect(DEFAULT_USER_AGENT).toMatch(/^Mozilla\/5\.0 /);
      expect(DEFAULT_USER_AGENT).toContain("Chrome/");
      expect(DEFAULT_USER_AGENT).not.toContain("web-proxy");
    });

    test("PROXY_USER_AGENT が設定されていれば既定 UA に用いる", () => {
      process.env.PROXY_USER_AGENT = "CustomAgent/9.9";
      const headers = buildProxyRequestInit().headers as Record<string, string>;
      expect(headers["User-Agent"]).toBe("CustomAgent/9.9");
    });

    test("PROXY_USER_AGENT が空文字なら既定 UA にフォールバックする", () => {
      process.env.PROXY_USER_AGENT = "";
      const headers = buildProxyRequestInit().headers as Record<string, string>;
      expect(headers["User-Agent"]).toBe(DEFAULT_USER_AGENT);
    });

    test("呼び出し側が options.headers で渡した User-Agent が優先される", () => {
      process.env.PROXY_USER_AGENT = "EnvAgent/1.0";
      const headers = buildProxyRequestInit({
        headers: { "User-Agent": "CallerAgent/2.0" },
      }).headers as Record<string, string>;
      expect(headers["User-Agent"]).toBe("CallerAgent/2.0");
    });
  });

  describe("ヘッダーのケース非依存マージ（#43）", () => {
    // 仕様: docs/spec/features/proxy.md §ターゲットへ送る既定 User-Agent §呼び出し側の優先
    // HTTP ヘッダー名はケース非依存（RFC 7230）。非 GET 中継の relayRequestHeaders は
    // 受信ヘッダーを小文字キー（user-agent）で返すため、既定の大文字 User-Agent と
    // 二重化させず呼び出し側を後勝ちにする。

    // 同名ヘッダーを大文字小文字を無視して数える。
    const countCaseInsensitive = (
      headers: Record<string, string>,
      name: string
    ) =>
      Object.keys(headers).filter((k) => k.toLowerCase() === name.toLowerCase())
        .length;

    test("小文字 user-agent（relay 由来）が既定 User-Agent を上書きし二重化しない", () => {
      const headers = buildProxyRequestInit({
        method: "POST",
        headers: { "user-agent": "FromRelay/1.0" },
      }).headers as Record<string, string>;
      // 既定の大文字キーは残らず、呼び出し側の値だけが残る。
      expect(countCaseInsensitive(headers, "user-agent")).toBe(1);
      expect(headers["User-Agent"]).toBeUndefined();
      expect(headers["user-agent"]).toBe("FromRelay/1.0");
    });

    test("マージ結果に大文字小文字違いの同名ヘッダーが重複しない", () => {
      const headers = buildProxyRequestInit({
        method: "POST",
        headers: { "user-agent": "R/1", "Content-Type": "text/plain" },
      }).headers as Record<string, string>;
      const lowerKeys = Object.keys(headers).map((k) => k.toLowerCase());
      // 小文字化したキー集合に重複がない（= ケース違いの二重化がない）。
      expect(lowerKeys.length).toBe(new Set(lowerKeys).size);
      expect(countCaseInsensitive(headers, "user-agent")).toBe(1);
    });
  });

  test("forwards_post_method_with_stream_body_and_sets_duplex_half", () => {
    const body = new ReadableStream();
    const init = buildProxyRequestInit({ method: "POST", body });
    expect(init.method).toBe("POST");
    expect(init.body).toBe(body);
    // ReadableStream ボディには duplex: "half" が必須
    expect(init.duplex).toBe("half");
  });

  test("forwards_request_content_type_header_merged_over_base_headers", () => {
    const init = buildProxyRequestInit({
      method: "POST",
      body: "a=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const headers = init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    // 既定ヘッダーは維持される
    expect(headers["Accept-Encoding"]).toBe("identity");
  });

  test("omits_duplex_for_non_stream_body", () => {
    const init = buildProxyRequestInit({ method: "POST", body: "a=1" });
    expect(init.body).toBe("a=1");
    expect(init.duplex).toBeUndefined();
  });

  test("drops_body_for_get_even_if_provided", () => {
    const init = buildProxyRequestInit({ method: "GET", body: "a=1" });
    expect(init.body).toBeUndefined();
    expect(init.duplex).toBeUndefined();
  });
});

// 仕様: docs/spec/features/proxy.md §リダイレクト追従（#26 / #42）
describe("リダイレクト追従のヘルパー（#26）", () => {
  describe("isRedirectStatus", () => {
    test.each([301, 302, 303, 307, 308])("%i はリダイレクト", (s) => {
      expect(isRedirectStatus(s)).toBe(true);
    });
    test.each([200, 204, 304, 400, 500])("%i はリダイレクトでない", (s) => {
      expect(isRedirectStatus(s)).toBe(false);
    });
  });

  describe("resolveRedirectTarget", () => {
    test("相対パスは現在 URL 基準で絶対化される", () => {
      expect(resolveRedirectTarget("/next", "https://a.com/x/y")).toBe(
        "https://a.com/next"
      );
    });
    test("絶対 URL はそのまま採用される", () => {
      expect(resolveRedirectTarget("https://b.com/p", "https://a.com/")).toBe(
        "https://b.com/p"
      );
    });
    test("不正な base では null を返す", () => {
      expect(resolveRedirectTarget("/next", "not a url")).toBeNull();
    });
  });

  describe("sameOrigin", () => {
    test("同一スキーム・ホスト・ポートは true", () => {
      expect(sameOrigin("https://a.com/x", "https://a.com/y")).toBe(true);
    });
    test("既定ポートの明示有無は同一オリジン", () => {
      expect(sameOrigin("https://a.com", "https://a.com:443/z")).toBe(true);
    });
    test("スキーム差は別オリジン", () => {
      expect(sameOrigin("https://a.com", "http://a.com")).toBe(false);
    });
    test("ホスト差は別オリジン", () => {
      expect(sameOrigin("https://a.com", "https://b.com")).toBe(false);
    });
    test("パース不能は安全側で false（別オリジン扱い）", () => {
      expect(sameOrigin("https://a.com", "not a url")).toBe(false);
    });
  });

  describe("stripCredentialHeaders", () => {
    test("Authorization / Cookie をケース非依存で除去し他は残す", () => {
      const stripped = stripCredentialHeaders({
        "User-Agent": "UA",
        Authorization: "Bearer x",
        cookie: "a=1",
        "Accept-Encoding": "identity",
      });
      expect(stripped).toEqual({
        "User-Agent": "UA",
        "Accept-Encoding": "identity",
      });
    });
    test("元のオブジェクトを破壊しない", () => {
      const src = { Cookie: "a=1", "X-Keep": "1" };
      stripCredentialHeaders(src);
      expect(src).toEqual({ Cookie: "a=1", "X-Keep": "1" });
    });
  });

  describe("nextRedirectMethod", () => {
    test.each([
      [301, "POST", false, "GET", false],
      [302, "GET", false, "GET", false],
      [303, "POST", true, "GET", false],
      [307, "POST", true, "POST", true],
      [307, "POST", false, "GET", false], // 再送不可ボディは安全側で GET 降格
      [308, "PUT", true, "PUT", true],
      [308, "GET", false, "GET", false],
    ])(
      "status=%i method=%s replayable=%s -> %s sendBody=%s",
      (status, method, replayable, expMethod, expSend) => {
        expect(
          nextRedirectMethod(
            status as number,
            method as string,
            replayable as boolean
          )
        ).toEqual({ method: expMethod, sendBody: expSend });
      }
    );
  });
});

// #134: 中継本文のサイズ上限（メモリ枯渇 DoS 対策）
describe("maxBufferBytesFromEnv", () => {
  const DEFAULT = 10 * 1024 * 1024;

  test("未設定なら既定 10 MiB", () => {
    expect(maxBufferBytesFromEnv({})).toBe(DEFAULT);
  });

  test("正の整数を設定するとその値", () => {
    expect(maxBufferBytesFromEnv({ PROXY_MAX_BUFFER_BYTES: "1048576" })).toBe(
      1048576
    );
  });

  test.each([["0"], ["-5"], ["abc"], ["1.5"], [""], ["  "]])(
    "不正値 %s は既定値にフォールバックする",
    (raw) => {
      expect(maxBufferBytesFromEnv({ PROXY_MAX_BUFFER_BYTES: raw })).toBe(
        DEFAULT
      );
    }
  );
});

describe("readTextWithLimit（#134）", () => {
  // 指定バイト数を 1 チャンクで流す ReadableStream の Response（Content-Length 無し）。
  const streamResponse = (text: string): Response => {
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
    return new Response(stream);
  };

  test("上限内の本文はそのまま文字列で返す", async () => {
    await expect(
      readTextWithLimit(streamResponse("hello"), 1024)
    ).resolves.toBe("hello");
  });

  test("マルチバイト文字も正しく UTF-8 デコードする", async () => {
    await expect(
      readTextWithLimit(streamResponse("こんにちは"), 1024)
    ).resolves.toBe("こんにちは");
  });

  test("本文が無ければ空文字を返す", async () => {
    await expect(readTextWithLimit(new Response(null), 1024)).resolves.toBe("");
  });

  test("実バイト数が上限を超えたら BodyTooLargeError（Content-Length 無し）", async () => {
    // 100 バイトの本文を上限 10 バイトで読む。
    await expect(
      readTextWithLimit(streamResponse("x".repeat(100)), 10)
    ).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  test("Content-Length が上限超過を宣言していれば読む前に BodyTooLargeError", async () => {
    // body を読まずに早期判定されることを、過大申告した Content-Length で確認する。
    const res = {
      headers: new Headers({ "content-length": "999999" }),
      body: null,
    } as unknown as Response;
    await expect(readTextWithLimit(res, 1024)).rejects.toBeInstanceOf(
      BodyTooLargeError
    );
  });

  test("ちょうど上限サイズは通過する（境界）", async () => {
    await expect(
      readTextWithLimit(streamResponse("x".repeat(10)), 10)
    ).resolves.toBe("x".repeat(10));
  });
});

describe("readTextWithLimit の文字コード追従（#158）", () => {
  // 指定バイト列を 1 チャンクで流す Response（Content-Type 任意）。
  const bytesResponse = (bytes: number[], contentType?: string): Response => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(bytes));
        c.close();
      },
    });
    const headers = new Headers();
    if (contentType) headers.set("content-type", contentType);
    return new Response(stream, { headers });
  };

  // ASCII 文字列をバイト配列へ（meta タグ等のマークアップ部はどの charset でも同一）。
  const ascii = (s: string): number[] =>
    Array.from(s, (ch) => ch.charCodeAt(0));

  // 検証用の既知バイト列（resolveCharset/TextDecoder で確認済み）。
  const EUC_JP_NIHONGO = [0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec]; // "日本語"
  const SJIS_NIHON = [0x93, 0xfa, 0x96, 0x7b]; // "日本"

  test("Content-Type の charset=euc-jp に追従してデコードする", async () => {
    await expect(
      readTextWithLimit(
        bytesResponse(EUC_JP_NIHONGO, "text/html; charset=euc-jp"),
        1024
      )
    ).resolves.toBe("日本語");
  });

  test("Content-Type の charset=Shift_JIS に追従してデコードする（大小無視）", async () => {
    await expect(
      readTextWithLimit(
        bytesResponse(SJIS_NIHON, "text/html; charset=Shift_JIS"),
        1024
      )
    ).resolves.toBe("日本");
  });

  test("ヘッダーに charset が無ければ HTML の <meta charset> を sniff する", async () => {
    const bytes = [
      ...ascii('<!DOCTYPE html><html><head><meta charset="euc-jp"><title>'),
      ...EUC_JP_NIHONGO,
      ...ascii("</title></head></html>"),
    ];
    const out = await readTextWithLimit(
      bytesResponse(bytes, "text/html"),
      4096
    );
    expect(out).toContain("日本語");
  });

  test("ヘッダーに charset が無ければ <meta http-equiv> の charset を sniff する", async () => {
    const bytes = [
      ...ascii(
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><title>'
      ),
      ...SJIS_NIHON,
      ...ascii("</title></head></html>"),
    ];
    const out = await readTextWithLimit(
      bytesResponse(bytes, "text/html"),
      4096
    );
    expect(out).toContain("日本");
  });

  test("meta の属性順が逆（content 先・http-equiv 後）でも charset を sniff する", async () => {
    // 実在する書き方。meta タグ内の charset= を位置非依存で拾えることを固定する。
    const bytes = [
      ...ascii(
        '<html><head><meta content="text/html; charset=Shift_JIS" http-equiv="Content-Type"><title>'
      ),
      ...SJIS_NIHON,
      ...ascii("</title></head></html>"),
    ];
    const out = await readTextWithLimit(
      bytesResponse(bytes, "text/html"),
      4096
    );
    expect(out).toContain("日本");
  });

  test("CSS は先頭の @charset を sniff する", async () => {
    const bytes = [
      ...ascii('@charset "euc-jp";\n/* '),
      ...EUC_JP_NIHONGO,
      ...ascii(" */"),
    ];
    const out = await readTextWithLimit(bytesResponse(bytes, "text/css"), 4096);
    expect(out).toContain("日本語");
  });

  test("ヘッダーの charset を meta sniff より優先する", async () => {
    // ヘッダー euc-jp が正、meta は誤って shift_jis を宣言。ヘッダー優先で正しく読める。
    const bytes = [
      ...ascii('<meta charset="shift_jis"><title>'),
      ...EUC_JP_NIHONGO,
      ...ascii("</title>"),
    ];
    const out = await readTextWithLimit(
      bytesResponse(bytes, "text/html; charset=euc-jp"),
      4096
    );
    expect(out).toContain("日本語");
  });

  test("未知・不正な charset ラベルは UTF-8 にフォールバックする", async () => {
    const utf8 = Array.from(new TextEncoder().encode("こんにちは"));
    await expect(
      readTextWithLimit(
        bytesResponse(utf8, "text/html; charset=x-unknown-bogus"),
        1024
      )
    ).resolves.toBe("こんにちは");
  });

  test("charset 宣言がどこにも無ければ UTF-8 とみなす", async () => {
    const utf8 = Array.from(new TextEncoder().encode("こんにちは"));
    await expect(
      readTextWithLimit(bytesResponse(utf8, "text/html"), 1024)
    ).resolves.toBe("こんにちは");
  });

  test("サイズ上限は charset 追従後もデコード前の生バイトで判定する", async () => {
    // EUC-JP 6 バイトを上限 5 バイトで読むと、デコード前に BodyTooLargeError。
    await expect(
      readTextWithLimit(
        bytesResponse(EUC_JP_NIHONGO, "text/html; charset=euc-jp"),
        5
      )
    ).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe("resolveCharset（#158）", () => {
  const bytes = (s: string): Uint8Array =>
    new Uint8Array(Array.from(s, (ch) => ch.charCodeAt(0)));

  test("Content-Type の charset を抽出する", () => {
    expect(resolveCharset("text/html; charset=euc-jp", bytes(""))).toBe(
      "euc-jp"
    );
  });

  test("charset は前後の空白・引用符を除去し小文字化する", () => {
    expect(resolveCharset('text/html; charset="Shift_JIS" ', bytes(""))).toBe(
      "shift_jis"
    );
  });

  test("ヘッダー charset が無ければ HTML meta を sniff する", () => {
    expect(resolveCharset("text/html", bytes('<meta charset="EUC-JP">'))).toBe(
      "euc-jp"
    );
  });

  test("ヘッダー charset が無ければ CSS @charset を sniff する", () => {
    expect(resolveCharset("text/css", bytes('@charset "shift_jis";'))).toBe(
      "shift_jis"
    );
  });

  test("どこにも宣言が無ければ utf-8 を返す", () => {
    expect(resolveCharset("text/html", bytes("<html></html>"))).toBe("utf-8");
    expect(resolveCharset(null, bytes(""))).toBe("utf-8");
  });
});

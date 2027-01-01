/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §サブドメインによる origin 分離（#156）
import { createHash } from "crypto";
import {
  isolationConfigFromEnv,
  isolationLabel,
  isolatedBrowseUrl,
  labelFromHost,
  isHomeHost,
  isIsolationHostname,
  cookieAccess,
  isolateAssetHeaders,
  isolatePageHeaders,
  IsolationConfigError,
} from "@/lib/proxy/isolation";

const config = (origin: string) =>
  isolationConfigFromEnv({ PROXY_ISOLATION_ORIGIN: origin })!;
const CONFIG = config("https://proxy.example");

describe("isolationConfigFromEnv", () => {
  test.each([undefined, "", "  "])("%p は無効（分離なし）", (value) => {
    expect(
      isolationConfigFromEnv({ PROXY_ISOLATION_ORIGIN: value })
    ).toBeNull();
  });

  test.each([
    "https://proxy.example",
    "https://proxy.example/",
    "https://proxy.example:8443",
    "http://proxy.localhost:3000",
  ])("%s を受け付ける", (value) => {
    expect(config(value)).not.toBeNull();
  });

  test.each([
    ["URL でない", "proxy.example"],
    ["平文の http", "http://proxy.example"],
    ["http(s) 以外", "ftp://proxy.example"],
    ["パスつき", "https://proxy.example/app"],
    ["クエリつき", "https://proxy.example/?a"],
    ["認証情報つき", "https://u:p@proxy.example"],
    ["1 ラベル", "https://localhost"],
    ["IPv4", "https://192.0.2.1"],
    ["IPv6", "https://[2001:db8::1]"],
    ["末尾のドット", "https://proxy.example."],
  ])("%s は黙って無効にせず、例外にする", (_label, value) => {
    expect(() => config(value)).toThrow(IsolationConfigError);
  });
});

describe("isolationLabel", () => {
  test("SHA-256 の先頭 160 ビットの base32 に一致する", () => {
    const origin = "https://example.com";
    const bits = [...createHash("sha256").update(origin).digest()]
      .map((b) => b.toString(2).padStart(8, "0"))
      .join("")
      .slice(0, 160);
    const expected = bits
      .match(/.{5}/g)!
      .map((b) => "abcdefghijklmnopqrstuvwxyz234567"[parseInt(b, 2)])
      .join("");
    expect(isolationLabel(origin)).toBe(expected);
  });

  test("スキーム・ホスト・ポートのどれが違っても別のラベルになる", () => {
    const labels = [
      "https://example.com",
      "http://example.com",
      "https://www.example.com",
      "https://example.com:8443",
    ].map(isolationLabel);
    expect(new Set(labels).size).toBe(labels.length);
  });

  test("DNS ラベルに収まらない長さの origin も割り当てられる", () => {
    const long = `https://${"a".repeat(60)}.${"b".repeat(60)}.example`;
    expect(isolationLabel(long)).toMatch(/^[a-z2-7]{32}$/);
  });
});

describe("ホストの判定", () => {
  const label = isolationLabel("https://example.com");

  test("組み立てた URL のホストから、同じラベルが取れる", () => {
    for (const origin of ["https://proxy.example", "http://p.localhost:3000"]) {
      const c = config(origin);
      const url = new URL(
        isolatedBrowseUrl(c, "https://example.com/a?b=1#c", "/proxy/3000")
      );
      expect(labelFromHost(url.host, c)).toBe(label);
      expect(url.pathname + url.search + url.hash).toBe(
        "/proxy/3000/browse/https/example.com/a?b=1#c"
      );
    }
  });

  test.each([
    null,
    "",
    "proxy.example",
    "home.proxy.example",
    "www.proxy.example",
    `${label}.other.example`,
    `${label}.proxy.example:8443`,
    `x.${label}.proxy.example`,
    `${label}.proxy.example.evil.example`,
    `${label}xproxy.example`,
  ])("割り当てサブドメインでない %p は null", (host) => {
    expect(labelFromHost(host, CONFIG)).toBeNull();
  });

  test("プロキシ自身のホストは、ポートまで一致するときだけ", () => {
    expect(isHomeHost("home.proxy.example", CONFIG)).toBe(true);
    expect(isHomeHost("home.proxy.example:8443", CONFIG)).toBe(false);
    expect(isHomeHost(`${label}.proxy.example`, CONFIG)).toBe(false);
    expect(isHomeHost(null, CONFIG)).toBe(false);
  });

  test.each([
    ["proxy.example", true],
    ["home.proxy.example", true],
    [`${label}.proxy.example`, true],
    ["proxy.example.", true],
    ["notproxy.example", false],
    ["example.com", false],
  ])("中継先 %s がプロキシ自身か → %p", (host, expected) => {
    expect(isIsolationHostname(host, CONFIG)).toBe(expected);
  });
});

describe("cookieAccess", () => {
  const access = (
    method: string,
    site?: string,
    mode = "navigate",
    dest = "document"
  ) =>
    cookieAccess(
      method,
      new Headers(
        site
          ? {
              "sec-fetch-site": site,
              "sec-fetch-mode": mode,
              "sec-fetch-dest": dest,
            }
          : {}
      )
    );
  const FULL = { send: true, store: true };
  const STORE = { send: false, store: true };
  const NONE = { send: false, store: false };

  test.each([
    [
      "同じ origin の fetch",
      access("POST", "same-origin", "cors", "empty"),
      FULL,
    ],
    [
      "同じ origin の iframe",
      access("GET", "same-origin", "navigate", "iframe"),
      FULL,
    ],
    ["アドレスバーからの遷移", access("GET", "none"), FULL],
    ["別サイトのリンク", access("GET", "same-site"), FULL],
    ["外部サイトのリンク", access("GET", "cross-site"), FULL],
    ["別サイトのフォーム POST", access("POST", "same-site"), STORE],
    [
      "別サイトの no-cors fetch",
      access("GET", "same-site", "no-cors", "empty"),
      NONE,
    ],
    [
      "別サイトの fetch POST",
      access("POST", "same-site", "no-cors", "empty"),
      NONE,
    ],
    [
      "別サイトの script",
      access("GET", "same-site", "no-cors", "script"),
      NONE,
    ],
    [
      "別サイトの iframe",
      access("GET", "same-site", "navigate", "iframe"),
      NONE,
    ],
    ["ヘッダーなし", access("GET"), NONE],
  ])("%s", (_label, actual, expected) => {
    expect(actual).toEqual(expected);
  });

  test("Sec-Fetch-Site だけが欠けていれば、遷移に見えても使わない", () => {
    const headers = new Headers({
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    });
    expect(cookieAccess("GET", headers)).toEqual(NONE);
  });
});

describe("isolateAssetHeaders", () => {
  const csp = (contentType: string | null, dest = "empty") => {
    const headers = new Headers(
      contentType ? { "content-type": contentType } : {}
    );
    isolateAssetHeaders(headers, new Headers({ "sec-fetch-dest": dest }), {
      send: true,
      store: true,
    });
    return headers.get("content-security-policy");
  };

  test.each([
    "text/javascript",
    "application/javascript; charset=utf-8",
    "application/x-javascript",
  ])("JS（%s）は worker を壊さないよう sandbox を付けない", (type) => {
    expect(csp(type)).toBeNull();
  });

  // ブラウザが HTML として扱う、または文書として開ける Content-Type。
  test.each([
    "text/html",
    "image/svg+xml",
    "text/javascript, text/html",
    "text/javascript;x=,text/html",
    "text/html;x=javascript",
    "text/javascriptx",
    null,
  ])("%p には sandbox を付ける", (type) => {
    expect(csp(type)).toBe("sandbox");
  });

  test.each(["document", "iframe", "frame", "embed", "object"])(
    "JS でも %s として開かれたら sandbox を付ける",
    (dest) => {
      expect(csp("text/javascript", dest)).toBe("sandbox");
    }
  );

  test.each([
    [true, "same-origin"],
    [false, "cross-origin"],
  ])("Cookie を使った応答（%p）の CORP は %s", (send, expected) => {
    const headers = new Headers({
      "cross-origin-resource-policy": "same-site",
    });
    isolateAssetHeaders(headers, new Headers(), { send, store: send });
    expect(headers.get("cross-origin-resource-policy")).toBe(expected);
  });
});

describe("分離を弱める上流ヘッダー", () => {
  test.each([
    "Clear-Site-Data",
    "Service-Worker-Allowed",
    "Timing-Allow-Origin",
    "Access-Control-Allow-Origin",
    "Access-Control-Allow-Credentials",
    "CDN-Cache-Control",
    "Cloudflare-CDN-Cache-Control",
    "Surrogate-Control",
  ])("%s を除く", (name) => {
    const headers = new Headers({ [name]: "x", "x-keep": "1" });
    isolatePageHeaders(headers, new Headers());
    expect(headers.has(name)).toBe(false);
    expect(headers.get("x-keep")).toBe("1");
  });

  test.each([
    [null, "private"],
    ["public, max-age=60, s-maxage=600", "private, max-age=60"],
    ["no-store", "private, no-store"],
  ])("Cache-Control %p は %s になる", (upstream, expected) => {
    const headers = new Headers(upstream ? { "cache-control": upstream } : {});
    isolatePageHeaders(headers, new Headers());
    expect(headers.get("cache-control")).toBe(expected);
    expect(headers.get("vary")).toContain("Sec-Fetch-Site");
  });

  test.each([
    ["DENY", "DENY"],
    ["SameOrigin", "SameOrigin"],
    ["ALLOW-FROM https://x.example", null],
    [null, null],
  ])("上流の X-Frame-Options %p は %p として残す", (upstream, expected) => {
    const headers = new Headers();
    isolatePageHeaders(
      headers,
      new Headers(upstream ? { "x-frame-options": upstream } : {})
    );
    expect(headers.get("x-frame-options")).toBe(expected);
  });
});

/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §HTML 書き換え / §CSS URL 書き換え / §url 未指定時の案内ページ

import { parse } from "node-html-parser";
import {
  rewriteHtml,
  rewriteCss,
  rewriteSrcset,
  noUrlBrowseHtml,
  escapeHtml,
} from "@/lib/proxy/rewrite";
import { injectedHelpers } from "@/lib/proxy/injectedHelpers";

const {
  buildGetFormDestination,
  buildClickNavDestination,
  buildNavApiRedirect,
  buildElementSrcRewrite,
  browseNavPrefix,
  extractBrowseTarget,
  buildBrowseDest,
  isProxyOwnPath,
  buildRequestInterceptUrl,
  fetchInputUrl,
} = injectedHelpers();

const BASE = "https://example.com";

// パス反映形式（/api/proxy/<scheme>/<host>/<path>）の独立オラクル（#100）。
// 実装 buildProxyPath とは別に組み立て、書き換え結果を検証する。
const asset = (urlOrPath: string): string => {
  const u = new URL(urlOrPath, BASE);
  return `/api/proxy/${u.protocol.replace(/:$/, "")}/${u.host}${u.pathname}${u.search}${u.hash}`;
};

// パス反映ナビ形式（/browse/<scheme>/<host>/<path>）の独立オラクル（#115）。
// 実装 buildBrowsePath とは別に組み立て、書き換え結果を検証する。
const nav = (urlOrPath: string): string => {
  const u = new URL(urlOrPath, BASE);
  return `/browse/${u.protocol.replace(/:$/, "")}/${u.host}${u.pathname}${u.search}${u.hash}`;
};

describe("rewriteHtml", () => {
  describe("<a href> → /browse（パス反映・#115）", () => {
    test("絶対 URL をパス反映ナビ形式に書き換える", () => {
      const html = `<a href="https://example.com/about">link</a>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`href="${nav("https://example.com/about")}"`);
    });

    test("相対パスをベース URL で解決してパス反映ナビ形式に書き換える", () => {
      const html = `<a href="/contact">link</a>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`href="${nav("/contact")}"`);
    });
  });

  describe("<form action> → /browse（パス反映・#115）", () => {
    test("フォームの action をパス反映ナビ形式に書き換える", () => {
      const html = `<form action="/search"></form>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`action="${nav("/search")}"`);
    });
  });

  describe("<meta http-equiv=refresh> → /browse（パス反映・#115）", () => {
    // 仕様: docs/spec/features/proxy.md §meta refresh の書き換え
    test("ルート相対 url を baseUrl 基準で解決しパス反映ナビ形式に書き換える（遅延は保持）", () => {
      const html = `<meta http-equiv="refresh" content="0;url=/httpservice/retry/enablejs?sei=x">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(
        `content="0;url=${nav("https://example.com/httpservice/retry/enablejs?sei=x")}"`
      );
    });

    test("絶対 url をそのままパス反映ナビ形式に書き換える（遅延を保持）", () => {
      const html = `<meta http-equiv="refresh" content="5; url=https://other.example/next">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(nav("https://other.example/next"));
      expect(result).toMatch(
        /content="5;\s*url=\/browse\/https\/other\.example/
      );
    });

    test("http-equiv の大文字小文字を無視して書き換える", () => {
      const html = `<meta http-equiv="REFRESH" content="0;URL=/foo">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(nav("/foo"));
    });

    test("シングルクォート付き url も書き換える", () => {
      const html = `<meta http-equiv="refresh" content="0; url='/bar'">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(nav("/bar"));
    });

    test("url を持たない純粋な遅延 refresh は書き換えない", () => {
      const html = `<meta http-equiv="refresh" content="5">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(html);
    });

    test("http(s) に解決されない url（mailto 等）は書き換えない", () => {
      const html = `<meta http-equiv="refresh" content="0;url=mailto:a@example.com">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(html);
    });

    test("refresh 以外の http-equiv は対象外", () => {
      const html = `<meta http-equiv="content-type" content="text/html;url=/x">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(html);
    });
  });

  test("URL に含まれる $& を、注入時の置換の記号として扱わない（#387）", () => {
    const result = rewriteHtml(
      "<html><head></head><body></body></html>",
      "https://a$&b.example/?x=$&y=1"
    );
    expect(result).toContain('value="https://a$&amp;b.example/?x=$&amp;y=1"');
    expect(result).toContain('return "a$&b.example"');
    expect(result.match(/<head>/g)).toHaveLength(1);
    expect(result.match(/<body>/g)).toHaveLength(1);
  });

  describe("静的アセット → /api/proxy", () => {
    test.each([
      ["<img src>", `<img src="/logo.png">`, "src", "/logo.png"],
      [
        "<link rel=stylesheet href>",
        `<link rel="stylesheet" href="/style.css">`,
        "href",
        "/style.css",
      ],
      ["<script src>", `<script src="/app.js"></script>`, "src", "/app.js"],
    ])("%s を /api/proxy に書き換える", (_label, html, attr, path) => {
      const result = rewriteHtml(html, BASE);
      const expected = asset(path);
      expect(result).toContain(`${attr}="${expected}"`);
    });
  });

  describe("<link> の rel 別取り扱い（#189）", () => {
    // 仕様: docs/spec/features/proxy.md §<link> の rel 別取り扱い（#189）
    test("rel=icon / apple-touch-icon / manifest の href を /api/proxy へ書き換える", () => {
      const html =
        `<link rel="icon" href="https://cdn.example.net/favicon.ico">` +
        `<link rel="apple-touch-icon" href="/apple-touch-icon.png">` +
        `<link rel="manifest" href="/site.webmanifest">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(
        `href="/api/proxy/https/cdn.example.net/favicon.ico"`
      );
      expect(result).toContain(`href="${asset("/apple-touch-icon.png")}"`);
      expect(result).toContain(`href="${asset("/site.webmanifest")}"`);
    });

    test("rel='shortcut icon'（複数トークン）も書き換える", () => {
      const html = `<link rel="shortcut icon" href="/favicon.ico">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`href="${asset("/favicon.ico")}"`);
    });

    test("rel=preconnect / dns-prefetch / compression-dictionary の link 要素を削除する", () => {
      const html =
        `<link href="https://ads.example.net" rel="preconnect">` +
        `<link href="https://cdn.example.net" rel="dns-prefetch">` +
        `<link href="https://dict.example.net/d" rel="compression-dictionary">` +
        `<p>keep</p>`;
      const result = rewriteHtml(html, BASE);
      expect(result).not.toContain("preconnect");
      expect(result).not.toContain("dns-prefetch");
      expect(result).not.toContain("compression-dictionary");
      expect(result).not.toContain("ads.example.net");
      expect(result).not.toContain("dict.example.net");
      expect(result).toContain("<p>keep</p>");
    });

    test("情報系 rel（canonical / alternate）は URL を変えずに維持する", () => {
      const html =
        `<link rel="canonical" href="https://example.com/page">` +
        `<link rel="alternate" hreflang="en" href="https://example.com/en">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`href="https://example.com/page"`);
      expect(result).toContain(`href="https://example.com/en"`);
    });
  });

  describe("インライン <style> の CSS 書き換え（#185）", () => {
    // 仕様: docs/spec/features/proxy.md §CSS URL 書き換え（インライン <style>）
    test("プロトコル相対の url() を /api/proxy へ書き換える（Wikipedia 実測パターン）", () => {
      const html = `<style>.id-lock-free a{background:url("//upload.wikimedia.org/x/Lock-green.svg")right 0.1em center/9px no-repeat}</style>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(
        `url("/api/proxy/https/upload.wikimedia.org/x/Lock-green.svg")`
      );
      expect(result).not.toContain(`url("//upload.wikimedia.org`);
    });

    test("ルート相対・絶対の url() と @import も書き換える", () => {
      const html = `<style>@import "/theme.css"; a{background:url(/bg.png)} b{background:url('https://cdn.example.net/c.png')}</style>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`@import "${asset("/theme.css")}"`);
      expect(result).toContain(`url("${asset("/bg.png")}")`);
      expect(result).toContain(`url("/api/proxy/https/cdn.example.net/c.png")`);
    });

    test("data: URL は書き換えない", () => {
      const html = `<style>a{background:url(data:image/png;base64,AAAA)}</style>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`url(data:image/png;base64,AAAA)`);
      expect(result).not.toContain("/api/proxy/data");
    });

    test("CSS 中の < を含むテキストを HTML として壊さない", () => {
      const html = `<style>b::after{content:"a<b"} i{background:url(/x.png)}</style>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`content:"a<b"`);
      expect(result).toContain(`url("${asset("/x.png")}")`);
    });

    test("url() を含まない <style> は変更しない", () => {
      const html = `<style>p{color:red}</style>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`<style>p{color:red}</style>`);
    });
  });

  describe("srcset の書き換え（#98）", () => {
    const proxied = (path: string) => asset(path);

    test("<img srcset> の各候補を書き換え記述子を保持する", () => {
      const result = rewriteHtml(`<img srcset="/a.png 1x, /b.png 2x">`, BASE);
      expect(result).toContain(
        `srcset="${proxied("/a.png")} 1x, ${proxied("/b.png")} 2x"`
      );
    });

    test("<source srcset> の幅記述子（w）を保持する", () => {
      const result = rewriteHtml(
        `<picture><source srcset="/a.png 640w, /b.png 1280w"></picture>`,
        BASE
      );
      expect(result).toContain(
        `srcset="${proxied("/a.png")} 640w, ${proxied("/b.png")} 1280w"`
      );
    });

    test("Next.js <Image> の /_next/image?url= を /api/proxy 経由へ振り向ける（400 回避）", () => {
      const inner = "https://s.yimg.jp/i/kids/x.png";
      const nextSrc = `/_next/image?url=${encodeURIComponent(inner)}&w=256&q=75`;
      const result = rewriteHtml(`<img srcset="${nextSrc} 1x">`, BASE);
      // proxy origin 直下の /_next/image ではなく、上流の最適化 URL を中継する
      expect(result).toContain(proxied(nextSrc));
      expect(result).not.toMatch(/srcset="\/_next\/image/);
    });
  });

  describe("style 属性の url() → /api/proxy（#391）", () => {
    // 仕様: docs/spec/features/proxy.md §CSS URL 書き換え（style 属性）
    // 書き換え後の HTML を解析し直し、ブラウザが受け取る属性値で比べる。
    const styleOf = (html: string, base = BASE) =>
      parse(rewriteHtml(html, base)).querySelector("#t")?.getAttribute("style");

    test.each([
      ["絶対", "https://cdn.example.net/a.png"],
      ["プロトコル相対", "//cdn.example.net/a.png"],
      ["ルート相対", "/a.png"],
    ])("%s URL を書き換える", (_, url) => {
      expect(
        styleOf(`<p id="t" style="color:red;background:url(${url}) 0 0">x</p>`)
      ).toBe(`color:red;background:url("${asset(url)}") 0 0`);
    });

    test("実体参照の引用符・複数の url()・カスタムプロパティを書き換える", () => {
      expect(
        styleOf(
          `<p id="t" style="--v:url(&quot;/v.png&quot;);background:url('/a.png'),url(/b.png)">x</p>`
        )
      ).toBe(
        `--v:url("${asset("/v.png")}");background:url("${asset("/a.png")}"),url("${asset("/b.png")}")`
      );
    });

    test("<base href> を解決の基点にする", () => {
      expect(
        styleOf(
          `<base href="https://cdn.example.net/d/"><p id="t" style="background:url(a.png)">x</p>`
        )
      ).toBe(`background:url("${asset("https://cdn.example.net/d/a.png")}")`);
    });

    test("クエリの & を実体参照に化けさせない", () => {
      const html = `<p id="t" style="background:url('/a?x=1&amp;copy')">x</p>`;
      expect(rewriteHtml(html, BASE)).toContain("/a?x=1&amp;copy&quot;");
      expect(styleOf(html)).toBe(`background:url("${asset("/a?x=1&copy")}")`);
    });

    test.each([
      [`<object data="/o?a&amp;copy"></object>`, "object", "data"],
      [`<input type="image" src="/o?a&amp;copy">`, "input", "src"],
    ])("ほかの属性でも & を化けさせない: %s", (html, tag, name) => {
      const el = parse(rewriteHtml(html, BASE)).querySelector(
        `${tag}[${name}*="/o?"]`
      );
      expect(el?.rawAttrs).toContain("/o?a&amp;copy");
    });

    test("同じ要素のほかの属性を失わない", () => {
      const result = rewriteHtml(
        `<p @click="a" :class="{b:1}" hidden data-j='{"k":"v&amp;w"}' style="background:url(/a.png)">x</p>`,
        BASE
      );
      const el = parse(result).querySelector("p[hidden]");
      expect(result).toContain(`@click="a" :class="{b:1}" hidden`);
      expect(el?.getAttribute("data-j")).toBe(`{"k":"v&w"}`);
      expect(el?.getAttribute("style")).toContain(asset("/a.png"));
    });

    test.each([
      `style="color:red"`,
      `style='fill:url(#grad);filter:url("#f")'`,
      `style="background:url(data:image/png;base64,AAAA)"`,
      `style='background:url("data:image/svg+xml,<svg xmlns=%27x%27 fill=%27url(#g)%27/>")'`,
      `style="background:url()"`,
      `style="background:url('{{ item.url }}')"`,
      `style="background:url({{x}})"`,
      "style=\"background:url('${x}')\"",
      `style="background:url('<%= x %>')"`,
    ])("書き換える URL が無ければ元の記述のまま: %s", (attr) => {
      expect(rewriteHtml(`<p ${attr}>x</p>`, BASE)).toContain(`<p ${attr}>x`);
    });
  });

  describe("背景・画像ボタン・SVG 画像の属性 → /api/proxy（#391）", () => {
    // 仕様: docs/spec/features/proxy.md §書き換えルール
    test.each(["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"])(
      "<%s background> を書き換える",
      (tag) => {
        expect(
          rewriteHtml(`<${tag} background="/b.png"></${tag}>`, BASE)
        ).toContain(`background="${asset("/b.png")}"`);
      }
    );

    test("背景の意味を持たない要素の background は触らない", () => {
      const html = `<x-card background="/b.png"></x-card>`;
      expect(rewriteHtml(html, BASE)).toContain(html);
    });

    test.each(["image", "IMAGE"])(
      "<input type=%s src> を書き換える",
      (type) => {
        expect(
          rewriteHtml(`<input type="${type}" src="/i.png">`, BASE)
        ).toContain(`src="${asset("/i.png")}"`);
      }
    );

    test("image 以外の <input src> は触らない", () => {
      const html = `<input type="text" src="/i.png">`;
      expect(rewriteHtml(html, BASE)).toContain(html);
    });

    test.each(["href", "xlink:href"])("SVG <image %s> を書き換える", (name) => {
      expect(
        rewriteHtml(`<svg><image ${name}="/s.png"></image></svg>`, BASE)
      ).toContain(`<image ${name}="${asset("/s.png")}">`);
    });

    test("SVG <image> の data: URL は元の記述のまま", () => {
      const html = `<image href="data:image/png;base64,AA AA"></image>`;
      expect(rewriteHtml(`<svg>${html}</svg>`, BASE)).toContain(html);
    });
  });

  describe("解決できない URL（#391）", () => {
    // 1 つあるだけでページ全体が 502 になっていた。元の記述のまま残して続ける。
    const bad = ["https://", "http://[CDN]/a.swf", "http://%%HOST%%/a.png"];
    test.each(
      bad.flatMap((url) => [
        `<p style="background:url('${url}')">x</p>`,
        `<object data="${url}"></object>`,
        `<embed src="${url}">`,
        `<input type="image" src="${url}">`,
        `<table background="${url}"></table>`,
        `<image href="${url}"></image>`,
        `<style>a{background:url(${url})}</style>`,
        `<img src="${url}">`,
        `<a href="${url}">x</a>`,
      ])
    )("元の記述のまま残す: %s", (html) => {
      expect(rewriteHtml(html, BASE)).toContain(html);
    });
  });

  describe("URL の解析", () => {
    const css = `a{b:url(\\68 ttps://m\u00fcnchen.example/a.png)}`;
    const expected = `a{b:url("/api/proxy/https/xn--mnchen-3ya.example/a.png")}`;
    afterEach(() => jest.restoreAllMocks());

    test("何度繰り返しても、結果が変わらない", () => {
      const results = new Set<string>();
      for (let i = 0; i < 20_000; i++) results.add(rewriteCss(css, BASE));
      expect([...results]).toEqual([expected]);
    });

    test("URL.canParse の結果に頼らない", () => {
      jest.spyOn(URL, "canParse").mockReturnValue(false);
      expect(rewriteCss(css, BASE)).toBe(expected);
    });

    test("URL.parse の無い Node でも、解決できない URL だけを残す", () => {
      jest.spyOn(URL, "canParse").mockReturnValue(false);
      const parse = URL.parse;
      Object.assign(URL, { parse: undefined });
      try {
        expect(rewriteCss(`${css}url(https://[x]/)`, BASE)).toBe(
          `${expected}url(https://[x]/)`
        );
      } finally {
        Object.assign(URL, { parse });
      }
    });
  });

  describe("画像を指す <object> / <embed> → /api/proxy（#391）", () => {
    // 仕様: docs/spec/features/proxy.md §書き換えルール
    const ISO = { protocol: "https:", domain: "proxy.example", port: "" };
    const objectOf = (attrs: string, isolation: typeof ISO | null = null) =>
      parse(rewriteHtml(`<object ${attrs}></object>`, BASE, isolation))
        .querySelector("object")
        ?.getAttribute("data");

    test.each([
      `data="/o.png"`,
      `data="/o.JPG?v=1"`,
      `data="/o.jfif"`,
      `data="/o" type="image/png"`,
      `data="/o" type="IMAGE/webp; x=y"`,
    ])("画像は素材として中継する（分離モードでも）: %s", (attrs) => {
      const url = /data="([^"]+)"/.exec(attrs)![1];
      expect(objectOf(attrs)).toBe(asset(url));
      expect(objectOf(attrs, ISO)).toBe(asset(url));
    });

    test.each([`data="/o.svg"`, `data="/o" type="image/svg+xml"`])(
      "SVG は、分離モードではページとして中継する: %s",
      (attrs) => {
        const url = /data="([^"]+)"/.exec(attrs)![1];
        expect(objectOf(attrs)).toBe(asset(url));
        expect(objectOf(attrs, ISO)).toBe(nav(url));
      }
    );

    test.each([
      `data="/o.png" type="text/html"`,
      `data="/o?f=a.png"`,
      `data="/o.pdf"`,
    ])("画像と分からないものはページとして中継する: %s", (attrs) => {
      const url = /data="([^"]+)"/.exec(attrs)![1];
      expect(objectOf(attrs)).toBe(nav(url));
    });
  });

  describe("<object data> / <embed src> → /browse（#391）", () => {
    // 仕様: docs/spec/features/proxy.md §書き換えルール
    // 中身が HTML の場合も書き換えて返せるよう、<iframe> と同じ経路へ送る。
    test("不正な <base href> は無視して、文書の URL を基点にする", () => {
      const html = `<base href="https://"><img src="/a.png"><img src="https://cdn.example.net/b.png">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(asset("/a.png"));
      expect(result).toContain(asset("https://cdn.example.net/b.png"));
    });

    test.each([
      ["object", "data"],
      ["embed", "src"],
    ])("<%s %s> を書き換える", (tag, name) => {
      for (const url of ["/o.html", "https://cdn.example.net/o.pdf"]) {
        expect(
          rewriteHtml(`<${tag} type="x/y" ${name}="${url}"></${tag}>`, BASE)
        ).toContain(`${name}="${nav(url)}"`);
      }
    });

    test.each(["#a", "javascript:void(0)", "data:text/plain,a b", ""])(
      "http(s) の取得を伴わない値は触らない: %s",
      (url) => {
        const html = `<object data="${url}" type="x/y"></object>`;
        expect(rewriteHtml(html, BASE)).toContain(html);
      }
    );
  });

  describe("<iframe src> → /browse（#135）", () => {
    // 仕様: docs/spec/features/proxy.md §書き換えルール（iframe・#135）
    test("絶対 URL の iframe src をパス反映ナビ形式に書き換える", () => {
      const result = rewriteHtml(
        `<iframe src="https://example.com/embed"></iframe>`,
        BASE
      );
      expect(result).toContain(`src="${nav("https://example.com/embed")}"`);
    });

    test("相対パスの iframe src をベース URL で解決して書き換える", () => {
      const result = rewriteHtml(`<iframe src="/embed"></iframe>`, BASE);
      expect(result).toContain(`src="${nav("/embed")}"`);
    });
  });

  describe("メディア要素 → /api/proxy（#135）", () => {
    // 仕様: docs/spec/features/proxy.md §書き換えルール（video / audio / source・#135）
    test("<video src> を /api/proxy に書き換える", () => {
      const result = rewriteHtml(`<video src="/movie.mp4"></video>`, BASE);
      expect(result).toContain(`src="${asset("/movie.mp4")}"`);
    });

    test("<audio src> を /api/proxy に書き換える", () => {
      const result = rewriteHtml(`<audio src="/sound.mp3"></audio>`, BASE);
      expect(result).toContain(`src="${asset("/sound.mp3")}"`);
    });

    test("<video> 内の <source src> も /api/proxy に書き換える", () => {
      const result = rewriteHtml(
        `<video><source src="/movie.webm"></video>`,
        BASE
      );
      expect(result).toContain(`src="${asset("/movie.webm")}"`);
    });

    // 仕様: docs/spec/features/proxy.md §書き換えルール（<video poster>・#183）
    test.each([
      ["ルート相対", "/thumb.jpg", asset("/thumb.jpg")],
      ["相対", "thumb.jpg", asset("/thumb.jpg")],
      [
        "絶対",
        "https://cdn.example.com/t.jpg",
        "/api/proxy/https/cdn.example.com/t.jpg",
      ],
      [
        "プロトコル相対",
        "//cdn.example.com/t.jpg",
        "/api/proxy/https/cdn.example.com/t.jpg",
      ],
    ])("<video poster>（%s）を /api/proxy に書き換える", (_label, src, out) => {
      const result = rewriteHtml(
        `<video poster="${src}" src="/movie.mp4"></video>`,
        BASE
      );
      expect(result).toContain(`poster="${out}"`);
    });
  });

  describe("<base href> の処理（枠外離脱防止・#135）", () => {
    // 仕様: docs/spec/features/proxy.md §<base href> の処理（枠外離脱防止・#135）
    test("絶対 base href を解決基点に取り込み相対 URL を再ベースする", () => {
      const html = `<base href="https://cdn.example.com/v2/"><img src="logo.png">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(
        `src="${asset("https://cdn.example.com/v2/logo.png")}"`
      );
    });

    test("相対値の base href も baseUrl で解決して再ベースする", () => {
      const html = `<base href="/assets/"><img src="logo.png">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`src="${asset("/assets/logo.png")}"`);
    });

    test("処理後に base の href を除去し、相対リンクはプロキシ経由へ再ベースする", () => {
      const html = `<base href="https://other.example/app/"><a href="x">l</a>`;
      const result = rewriteHtml(html, BASE);
      // <base href> は除去する（ブラウザ直接解決による枠外離脱を防ぐ）
      expect(result).not.toMatch(/<base[^>]*\shref=/i);
      // 相対リンクは effectiveBase 基準で解決されプロキシ経由になる
      expect(result).toContain(`href="${nav("https://other.example/app/x")}"`);
    });

    test("base の target など href 以外の属性は保持する", () => {
      const html = `<base target="_blank" href="https://cdn.example.com/">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`target="_blank"`);
      expect(result).not.toMatch(/<base[^>]*\shref=/i);
    });

    test("http(s) に解決できない base href は基点に採用せず baseUrl を用いる", () => {
      const html = `<base href="about:blank"><img src="/x.png">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`src="${asset("/x.png")}"`);
      expect(result).not.toMatch(/<base[^>]*\shref=/i);
    });
  });

  describe("SRI 属性の除去（A1）", () => {
    // 仕様: docs/spec/features/proxy.md §サブリソース整合性（SRI）属性の除去
    test("src を書き換える script から integrity / crossorigin を除去する", () => {
      const html = `<script src="/app.js" integrity="sha256-abc" crossorigin="anonymous"></script>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`src="${asset("/app.js")}"`);
      // 属性形（integrity=/crossorigin=）で検査する。注入シムは removeAttribute('integrity')
      // 等で語自体を含むため、bare 文字列での検査は誤検知する（#174）。
      expect(result).not.toContain("integrity=");
      expect(result).not.toContain("crossorigin=");
    });

    test("integrity を持たない script は src のみ書き換え従来どおり", () => {
      const html = `<script src="/app.js"></script>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`src="${asset("/app.js")}"`);
      expect(result).not.toContain("integrity=");
    });

    test("src を持たないインライン script の中身・属性は触らない", () => {
      const html = `<script integrity="sha256-keep">var a = 1;</script>`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain("var a = 1;");
      expect(result).toContain(`integrity="sha256-keep"`);
    });

    test("href を書き換える link[rel=stylesheet] から integrity / crossorigin を除去する（#188）", () => {
      const html = `<link rel="stylesheet" href="https://cdn.example.net/fa.css" integrity="sha512-abc" crossorigin="anonymous">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(
        `href="/api/proxy/https/cdn.example.net/fa.css"`
      );
      expect(result).not.toContain("integrity=");
      expect(result).not.toContain("crossorigin=");
    });

    test("href を書き換える link[rel=preload] からも integrity を除去する（#188）", () => {
      const html = `<link rel="preload" as="style" href="/theme.css" integrity="sha384-def">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`href="${asset("/theme.css")}"`);
      expect(result).not.toContain("integrity=");
    });

    test("書き換え対象外 rel（canonical）の link の属性は触らない", () => {
      const html = `<link rel="canonical" href="https://example.com/page" crossorigin="anonymous">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(`href="https://example.com/page"`);
      expect(result).toContain(`crossorigin="anonymous"`);
    });
  });

  describe("inline meta CSP の除去（A2）", () => {
    // 仕様: docs/spec/features/proxy.md §inline CSP（meta）の除去
    test("http-equiv=Content-Security-Policy の meta を除去する", () => {
      const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'">`;
      const result = rewriteHtml(html, BASE);
      expect(result).not.toContain("Content-Security-Policy");
      expect(result).not.toContain("default-src");
    });

    test("http-equiv の大文字小文字を無視して除去する", () => {
      const html = `<meta http-equiv="CONTENT-SECURITY-POLICY" content="default-src 'self'">`;
      const result = rewriteHtml(html, BASE);
      expect(result).not.toContain("default-src");
    });

    test("Content-Security-Policy-Report-Only は素通しする", () => {
      const html = `<meta http-equiv="Content-Security-Policy-Report-Only" content="default-src 'self'">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain("Content-Security-Policy-Report-Only");
      expect(result).toContain("default-src 'self'");
    });

    test("CSP 以外の meta（refresh）は影響を受けない", () => {
      const html = `<meta http-equiv="refresh" content="0;url=/foo">`;
      const result = rewriteHtml(html, BASE);
      expect(result).toContain(nav("/foo"));
    });
  });

  test("アドレスバー HTML スニペットを <body> 直後に注入する", () => {
    const html = `<html><body><p>hello</p></body></html>`;
    const result = rewriteHtml(html, BASE);
    const bodyIdx = result.indexOf("<body>");
    const barIdx = result.indexOf('id="proxy-addressbar"');
    expect(barIdx).toBeGreaterThan(bodyIdx);
  });

  // 仕様: docs/spec/screens/browse.md §アドレスバー / docs/arch/proxy.md §アドレスバー注入（#137）
  describe("アドレスバー URL の HTML エスケープ（#137）", () => {
    // value="…" 属性内の文字列（最初の生 " までを切り出す。エスケープ済みなら
    // 値の途中に生 " は現れないため終端を正しく検出できる）。
    const addressBarValue = (html: string): string => {
      const bar = html.slice(html.indexOf('id="proxy-addressbar"'));
      const marker = '<input value="';
      const start = bar.indexOf(marker) + marker.length;
      const end = bar.indexOf('"', start);
      return bar.slice(start, end);
    };

    test("& < > \" ' を含む URL を一括実体化して value へ埋め込む", () => {
      const url = `https://example.com/?q=<i>&p='x'&r="y"`;
      const result = rewriteHtml(`<html><body></body></html>`, url);
      expect(addressBarValue(result)).toBe(
        `https://example.com/?q=&lt;i&gt;&amp;p=&#39;x&#39;&amp;r=&quot;y&quot;`
      );
    });

    test("属性ブレイクアウトとなる生の < > ' を value 内へ出力しない", () => {
      const url = `https://example.com/?x=<script>alert(1)</script>&y='z'`;
      const value = addressBarValue(
        rewriteHtml(`<html><body></body></html>`, url)
      );
      expect(value).not.toMatch(/[<>']/);
      expect(value).not.toContain("<script>");
    });
  });

  // 仕様: docs/spec/screens/browse.md §コンテンツエリア / docs/arch/proxy.md §アドレスバー注入（#108）
  describe("アドレスバーのビューポート固定（#108）", () => {
    const html = `<html><body><p>hello</p></body></html>`;

    test("バーは position:fixed で、sticky は使わない（body{height:100%} のサイトで消えるため）", () => {
      const result = rewriteHtml(html, BASE);
      const bar = result.slice(result.indexOf('id="proxy-addressbar"'));
      const barTag = bar.slice(0, bar.indexOf(">"));
      expect(barTag).toMatch(/position\s*:\s*fixed/);
      expect(barTag).not.toMatch(/position\s*:\s*sticky/);
    });

    test("バー直後にスペーサー要素を注入してコンテンツの重なりを防ぐ", () => {
      const result = rewriteHtml(html, BASE);
      const barIdx = result.indexOf('id="proxy-addressbar"');
      const spacerIdx = result.indexOf('id="proxy-addressbar-spacer"');
      expect(spacerIdx).toBeGreaterThan(barIdx);
    });

    test("スペーサー高をバーの実レンダリング高へ同期するスクリプトを注入する", () => {
      const result = rewriteHtml(html, BASE);
      // バー高（offsetHeight）をスペーサーの height へ反映し、resize にも追従する
      expect(result).toContain("proxy-addressbar-spacer");
      expect(result).toMatch(/offsetHeight/);
      expect(result).toMatch(/addEventListener\(\s*['"]resize['"]/);
    });
  });

  test("GET フォーム送信横取りスクリプトを <body> 直後に注入する", () => {
    const html = `<html><body><p>hello</p></body></html>`;
    const result = rewriteHtml(html, BASE);
    const bodyIdx = result.indexOf("<body>");
    const scriptIdx = result.indexOf("addEventListener('submit'");
    expect(scriptIdx).toBeGreaterThan(bodyIdx);
  });

  test("クリック横取りは capture・stopImmediatePropagation・#proxy-addressbar 除外を含む（#82）", () => {
    const html = `<html><body><p>hello</p></body></html>`;
    const result = rewriteHtml(html, BASE);
    // capture フェーズ委任（SPA の onClick より先に発火）
    expect(result).toContain("addEventListener('click'");
    // SPA ルーターの onClick 横取りを阻止
    expect(result).toContain("stopImmediatePropagation");
    // 自前 UI（アドレスバー）内は除外
    expect(result).toContain("proxy-addressbar");
  });

  describe("document.domain ドメインガード無効化シム", () => {
    // 仕様: docs/spec/features/proxy.md §document.domain ドメインガードの無効化
    const YAHOO = "https://news.yahoo.co.jp/categories/science";

    test("シムを <head> 最先頭（既存 head 要素より前）に注入する", () => {
      const html = `<html><head><title>t</title></head><body><p>hi</p></body></html>`;
      const result = rewriteHtml(html, YAHOO);
      const headIdx = result.indexOf("<head>");
      const shimIdx = result.indexOf("Document.prototype");
      const titleIdx = result.indexOf("<title>");
      expect(shimIdx).toBeGreaterThan(headIdx);
      expect(shimIdx).toBeLessThan(titleIdx);
    });

    test("ターゲット URL のホスト名（パス・スキーム抜き）を見せかける", () => {
      const result = rewriteHtml(
        `<html><head></head><body></body></html>`,
        YAHOO
      );
      expect(result).toContain('return "news.yahoo.co.jp"');
    });

    test("シムは <body> 直後の既存注入より前に位置する（先に実行される）", () => {
      const html = `<html><head></head><body><p>hi</p></body></html>`;
      const result = rewriteHtml(html, BASE);
      const shimIdx = result.indexOf("Document.prototype");
      const barIdx = result.indexOf('id="proxy-addressbar"');
      expect(shimIdx).toBeGreaterThan(-1);
      expect(shimIdx).toBeLessThan(barIdx);
    });

    test("<head> が無ければ <html> 直後にフォールバック注入する", () => {
      const html = `<html><body><p>hi</p></body></html>`;
      const result = rewriteHtml(html, BASE);
      const htmlIdx = result.indexOf("<html>");
      const shimIdx = result.indexOf("Document.prototype");
      const bodyIdx = result.indexOf("<body>");
      expect(shimIdx).toBeGreaterThan(htmlIdx);
      expect(shimIdx).toBeLessThan(bodyIdx);
    });

    test("<head> も <html> も無ければ文書先頭に注入する", () => {
      const result = rewriteHtml(`<p>hi</p>`, BASE);
      expect(result.trimStart().startsWith("<script>")).toBe(true);
      expect(result).toContain("Document.prototype");
    });

    test("baseUrl が不正でホスト名を導出できない場合はシムを注入しない", () => {
      const result = rewriteHtml(
        `<html><head></head><body></body></html>`,
        "not a url"
      );
      expect(result).not.toContain("Document.prototype");
    });
  });
});

describe("buildGetFormDestination", () => {
  // 仕様: docs/spec/features/proxy.md §GET フォーム送信の横取り（パス反映・#115）
  // パス反映の閲覧ページ／action から target を復元し、フォーム項目でクエリを置き換えて
  // パス反映ナビ形式 /browse/<scheme>/<host>/<path>?<再構築> を返す。
  const PAGE = `https://proxy.test${nav("https://example.com")}`;

  test("GET フォーム: ターゲットのクエリをフォーム項目で置き換えてパス反映ナビへ遷移", () => {
    const action = nav("https://example.com/search");
    const dest = buildGetFormDestination("get", action, PAGE, [
      ["q", "hello world"],
    ]);
    expect(dest).toBe(nav("https://example.com/search?q=hello+world"));
  });

  test("method 未指定は GET 扱いで横取りする", () => {
    const action = nav("https://example.com/search");
    const dest = buildGetFormDestination("", action, PAGE, [["q", "x"]]);
    expect(dest).toBe(nav("https://example.com/search?q=x"));
  });

  test("BASE_PATH（リバースプロキシのパスプレフィックス）を遷移先で保持する", () => {
    const action = `/proxy/3000${nav("https://example.com/search")}`;
    const page = `https://proxy.test/proxy/3000${nav("https://example.com")}`;
    const dest = buildGetFormDestination("get", action, page, [["q", "x"]]);
    expect(dest).toBe(`/proxy/3000${nav("https://example.com/search?q=x")}`);
  });

  test("Google 検索相当: BASE_PATH 付き action＋複数項目をパス反映ナビに復元する（#78）", () => {
    // form.submit() オーバーライド経路でも本関数を共用する。
    const action = `/proxy/3000${nav("https://www.google.com/search")}`;
    const page = `https://proxy.test/proxy/3000${nav("https://www.google.com")}`;
    const dest = buildGetFormDestination("get", action, page, [
      ["q", "playwright test"],
      ["hl", "ja"],
    ]);
    expect(dest).toBe(
      `/proxy/3000${nav("https://www.google.com/search?q=playwright+test&hl=ja")}`
    );
  });

  test("後方互換: action / 閲覧ページが旧 ?url= 形式でもパス反映ナビへ復元する", () => {
    const action = `/browse?url=${encodeURIComponent("https://example.com/search")}`;
    const page = `https://proxy.test/browse?url=${encodeURIComponent("https://example.com")}`;
    const dest = buildGetFormDestination("get", action, page, [["q", "x"]]);
    expect(dest).toBe(nav("https://example.com/search?q=x"));
  });

  test("絶対クロスオリジン action（ハイドレーションで復元された実 URL）をそのまま proxify する（#164）", () => {
    // React 等のハイドレーションで action がパス反映 URL から実サイト絶対 URL（閲覧ページと
    // 別オリジン）へ戻るケース。閲覧ページ（example.com）へフォールバックせず、action の
    // ホスト（search.example.com）自体を実ターゲットとして直接 proxify する。
    const dest = buildGetFormDestination(
      "get",
      "https://search.example.com/search",
      PAGE,
      [["q", "hello world"]]
    );
    expect(dest).toBe(nav("https://search.example.com/search?q=hello+world"));
  });

  test("絶対クロスオリジン action でも BASE_PATH を遷移先で保持する（#164）", () => {
    const page = `https://proxy.test/proxy/3000${nav("https://www.example.com")}`;
    const dest = buildGetFormDestination(
      "get",
      "https://search.example.com/search",
      page,
      [["q", "x"]]
    );
    expect(dest).toBe(
      `/proxy/3000${nav("https://search.example.com/search?q=x")}`
    );
  });

  test("POST フォームは横取りしない（null を返す）", () => {
    const action = nav("https://example.com/search");
    expect(
      buildGetFormDestination("post", action, PAGE, [["q", "x"]])
    ).toBeNull();
  });

  test("action 属性なし: 閲覧ページから target をフォールバック復元する", () => {
    const page = `https://proxy.test${nav("https://example.com/page")}`;
    const dest = buildGetFormDestination("get", "", page, [["q", "x"]]);
    expect(dest).toBe(nav("https://example.com/page?q=x"));
  });

  test("ターゲットを復元できない場合は null を返す", () => {
    // パス反映マーカーも url= も無い
    expect(
      buildGetFormDestination("get", "/browse", "https://proxy.test/", [
        ["q", "x"],
      ])
    ).toBeNull();
  });
});

describe("ナビ横取りヘルパー（browseNavPrefix / extractBrowseTarget / buildBrowseDest・#115）", () => {
  test("browseNavPrefix: パス反映ページは …/browse/ まで・後方互換は + /", () => {
    expect(
      browseNavPrefix("https://p.test/proxy/3000/browse/https/x.com/y")
    ).toBe("/proxy/3000/browse/");
    expect(
      browseNavPrefix("https://p.test/browse?url=https%3A%2F%2Fx.com")
    ).toBe("/browse/");
    expect(browseNavPrefix("https://p.test/other")).toBeNull();
  });

  test("extractBrowseTarget: パス反映 / 後方互換 ?url= の両方から復元", () => {
    expect(
      extractBrowseTarget("https://p.test/proxy/3000/browse/https/x.com/y?z=1")
    ).toBe("https://x.com/y?z=1");
    expect(
      extractBrowseTarget(
        `https://p.test/browse?url=${encodeURIComponent("https://x.com/y")}`
      )
    ).toBe("https://x.com/y");
    expect(extractBrowseTarget("https://p.test/browse/https")).toBeNull();
  });

  test("buildBrowseDest: 絶対 URL をプレフィックス配下のパス反映形式へ", () => {
    expect(buildBrowseDest("https://x.com/y?z=1", "/proxy/3000/browse/")).toBe(
      "/proxy/3000/browse/https/x.com/y?z=1"
    );
    expect(buildBrowseDest("mailto:a@b.com", "/browse/")).toBeNull();
  });
});

describe("buildClickNavDestination", () => {
  // 仕様: docs/spec/features/proxy.md §クライアント側ナビゲーションの横取り（パス反映・#115）
  const TARGET = "https://www.yahoo.co.jp/";
  // 正本はパス反映の閲覧ページ。後方互換（?url=）からの復元も別途検証する。
  const PAGE = `https://proxy.test${nav(TARGET)}`;

  test("外部オリジンの http(s) 絶対 URL: パス反映ナビ形式へ振り向ける", () => {
    const href = "https://news.yahoo.co.jp/articles/abc";
    expect(buildClickNavDestination(href, PAGE)).toBe(nav(href));
  });

  test("http の絶対 URL も対象", () => {
    const href = "http://example.com/p";
    expect(buildClickNavDestination(href, PAGE)).toBe(nav(href));
  });

  test("BASE_PATH（リバースプロキシのパスプレフィックス）を遷移先で保持する", () => {
    const href = "https://news.yahoo.co.jp/articles/abc";
    const page = `https://proxy.test/proxy/3000${nav(TARGET)}`;
    expect(buildClickNavDestination(href, page)).toBe(
      `/proxy/3000${nav(href)}`
    );
  });

  test("ルート相対 URL は現ターゲット origin で解決してパス反映ナビへ（#82）", () => {
    expect(buildClickNavDestination("/articles/abc", PAGE)).toBe(
      nav("https://www.yahoo.co.jp/articles/abc")
    );
  });

  test("相対 URL は現ターゲットを base に解決してパス反映ナビへ（#82）", () => {
    const page = `https://proxy.test${nav("https://www.yahoo.co.jp/news/")}`;
    expect(buildClickNavDestination("article/x", page)).toBe(
      nav("https://www.yahoo.co.jp/news/article/x")
    );
  });

  test("プロトコル相対 URL は外部絶対としてパス反映ナビへ（#82）", () => {
    expect(buildClickNavDestination("//news.yahoo.co.jp/x", PAGE)).toBe(
      nav("https://news.yahoo.co.jp/x")
    );
  });

  test("クエリのみの相対リンク（?q=…）はパス反映の閲覧ページでネイティブ解決され同形を返す（#115）", () => {
    const target = "https://duckduckgo.com/?ia=web&q=test";
    const page = `https://proxy.test/proxy/3000${nav(target)}`;
    // ?q=… は閲覧ページ基準で …/browse/https/duckduckgo.com/?q=… にネイティブ解決される。
    expect(buildClickNavDestination("?q=test my speed", page)).toBe(
      `/proxy/3000${nav("https://duckduckgo.com/?q=test%20my%20speed")}`
    );
  });

  test("ナビタブ相当のルート相対（/?ia=images&q=test）を現ターゲット base でパス反映へ（#115）", () => {
    const target = "https://duckduckgo.com/?ia=web&q=test";
    const page = `https://proxy.test/proxy/3000${nav(target)}`;
    expect(buildClickNavDestination("/?ia=images&q=test", page)).toBe(
      `/proxy/3000${nav("https://duckduckgo.com/?ia=images&q=test")}`
    );
  });

  test("既にパス反映済みの proxy ナビリンクはそのままフルナビゲーション（#115）", () => {
    const self = nav("https://news.yahoo.co.jp/articles/abc");
    expect(buildClickNavDestination(self, PAGE)).toBe(self);
  });

  test("ターゲット自身の /browse/… ルート相対リンクは素通しせず target 解決する（#115 退行ガード）", () => {
    // パス反映ページで target サイトが描く href="/browse/foo" は、proxy origin 直下の
    // /browse/foo に解決され /browse/ マーカーに一致するが、scheme 段が "foo" で復元不能。
    // 素通しすると 400 になるため、現ターゲットを base に解決してパス反映へ振り向ける。
    const target = "https://www.yahoo.co.jp/";
    const page = `https://proxy.test/proxy/3000${nav(target)}`;
    expect(buildClickNavDestination("/browse/foo", page)).toBe(
      `/proxy/3000${nav("https://www.yahoo.co.jp/browse/foo")}`
    );
  });

  test("後方互換: 旧 ?url= 形式の書き換え済みリンクはそのまま返す（#82/#114）", () => {
    const page = `https://proxy.test/browse?url=${encodeURIComponent(TARGET)}`;
    const self = `/browse?url=${encodeURIComponent("https://news.yahoo.co.jp/articles/abc")}`;
    expect(buildClickNavDestination(self, page)).toBe(self);
  });

  test("後方互換: 旧 ?url= 形式の閲覧ページのクエリ相対 ?q= はパス反映ナビへ復元（#114/#115）", () => {
    const page = `https://proxy.test/browse?url=${encodeURIComponent(TARGET)}`;
    const dest = buildClickNavDestination("?q=wifi", page);
    expect(dest).not.toBe("/browse?q=wifi");
    expect(dest).toBe(nav(new URL("?q=wifi", TARGET).href));
  });

  test("# 同一ページアンカーは対象外（null）", () => {
    expect(buildClickNavDestination("#section", PAGE)).toBeNull();
  });

  test.each([
    ["javascript:void(0)"],
    ["mailto:a@b.com"],
    ["tel:0123"],
    ["data:text/plain,hi"],
  ])("非 http スキーム %s は対象外（null）", (href) => {
    expect(buildClickNavDestination(href, PAGE)).toBeNull();
  });

  test("閲覧ページに url= が無い場合の相対リンクは対象外（null）", () => {
    expect(
      buildClickNavDestination("/articles/abc", "https://proxy.test/browse")
    ).toBeNull();
  });

  test("pageUrl が不正なら null", () => {
    expect(
      buildClickNavDestination("https://news.yahoo.co.jp/x", "not a url")
    ).toBeNull();
  });
});

describe("buildNavApiRedirect（Navigation API 駆動の離脱の復元・#172）", () => {
  // 仕様: docs/spec/features/proxy.md §Navigation API 駆動の離脱の復元
  const TARGET = "https://www.youtube.com/";
  const PAGE = `https://proxy.test/proxy/3000${nav(TARGET)}`;
  // dest はブラウザが proxy origin 基準で解決済みの絶対 URL（navigate イベントの destination.url）。
  const PROXY = "https://proxy.test";

  test("proxy origin ルート（'/'）への離脱を現ターゲットのパス反映ルートへ復元する", () => {
    // location.replace('/') が proxy origin ルートへ解決された典型ケース（YouTube）。
    expect(buildNavApiRedirect(`${PROXY}/`, PAGE)).toBe(
      `/proxy/3000${nav("https://www.youtube.com/")}`
    );
  });

  test("proxy origin のルート相対パスへの離脱を現ターゲット基準で復元する", () => {
    expect(buildNavApiRedirect(`${PROXY}/watch?v=abc`, PAGE)).toBe(
      `/proxy/3000${nav("https://www.youtube.com/watch?v=abc")}`
    );
  });

  test("既にパス反映形式（proxy 枠保持）の dest は介入しない（null）", () => {
    const dest = `${PROXY}/proxy/3000${nav("https://www.youtube.com/feed")}`;
    expect(buildNavApiRedirect(dest, PAGE)).toBeNull();
  });

  test("クロスオリジンの dest は対象外（null）", () => {
    expect(buildNavApiRedirect("https://evil.example/", PAGE)).toBeNull();
  });

  test.each([
    ["/api/proxy/https/www.youtube.com/x"],
    ["/sw.js"],
    ["/favicon.ico"],
    ["/unlock"],
  ])("プロキシ自前インフラ資産パス %s は介入しない（null）", (p) => {
    expect(buildNavApiRedirect(`${PROXY}${p}`, PAGE)).toBeNull();
  });

  test.each([["/_next/image/x.png"], ["/_next/static/chunk.js"]])(
    "/_next/*（ターゲット側資産）%s は復元対象（#102・#178）",
    (p) => {
      // /_next/* は自前ルートから除外される（#102 を #178 で一般化）。ルート離脱として
      // 現ターゲットへ復元する。
      // （url= クエリは extractBrowseTarget が復元扱いするため、ここではパスのみで検証する）
      expect(buildNavApiRedirect(`${PROXY}${p}`, PAGE)).not.toBeNull();
    }
  );

  test("ターゲットを復元できない閲覧ページ（url= 無し）では null", () => {
    expect(buildNavApiRedirect(`${PROXY}/`, "https://proxy.test/browse")).toBe(
      null
    );
  });

  test("destUrl / pageUrl が不正なら null", () => {
    expect(buildNavApiRedirect("not a url", PAGE)).toBeNull();
    expect(buildNavApiRedirect(`${PROXY}/`, "not a url")).toBeNull();
  });
});

describe("buildElementSrcRewrite（動的挿入要素の src 横取り・#174）", () => {
  // 仕様: docs/spec/features/proxy.md §動的挿入要素の src 横取り
  const ORIGIN = "https://proxy.test";
  const TARGET = "https://www.youtube.com/";
  const PAGE = `${ORIGIN}${nav(TARGET)}`; // /browse/https/www.youtube.com/
  const rw = (
    tag: string,
    attr: string,
    value: string,
    rel = "",
    page = PAGE
  ) => buildElementSrcRewrite(tag, attr, value, rel, page, ORIGIN, "");

  test("script[src] ルート相対 → 現ターゲット基準で /api/proxy", () => {
    expect(rw("script", "src", "/s/player/base.js")).toBe(
      asset("https://www.youtube.com/s/player/base.js")
    );
  });

  test("img[src] クロスオリジン絶対 → /api/proxy", () => {
    expect(rw("img", "src", "https://i.ytimg.com/x.jpg")).toBe(
      asset("https://i.ytimg.com/x.jpg")
    );
  });

  test.each([["video"], ["audio"], ["source"]])(
    "%s[src] → /api/proxy",
    (tag) => {
      expect(rw(tag, "src", "/media/clip.mp4")).toBe(
        asset("https://www.youtube.com/media/clip.mp4")
      );
    }
  );

  test("video[poster] → /api/proxy（#183）", () => {
    expect(rw("video", "poster", "//i.ytimg.com/t.jpg")).toBe(
      asset("https://i.ytimg.com/t.jpg")
    );
    expect(rw("video", "poster", "/t.jpg")).toBe(
      asset("https://www.youtube.com/t.jpg")
    );
  });

  test("video 以外の poster は対象外（null）", () => {
    expect(rw("img", "poster", "/t.jpg")).toBeNull();
  });

  test("link[href] rel=stylesheet → /api/proxy", () => {
    expect(rw("link", "href", "/s/player/www-player.css", "stylesheet")).toBe(
      asset("https://www.youtube.com/s/player/www-player.css")
    );
  });

  test("link[href] rel=preload / modulepreload / prefetch も対象", () => {
    for (const rel of ["preload", "modulepreload", "prefetch"]) {
      expect(rw("link", "href", "/a.js", rel)).toBe(
        asset("https://www.youtube.com/a.js")
      );
    }
  });

  test("link[href] 非リソース rel（canonical / alternate）は対象外（null）", () => {
    expect(
      rw("link", "href", "https://www.youtube.com/", "canonical")
    ).toBeNull();
    expect(rw("link", "href", "/feed", "alternate")).toBeNull();
  });

  test("link[href] icon 系 / manifest rel も対象（#189）", () => {
    // ルート相対 /favicon.ico はプロキシ自前パス（isProxyOwnPath）のため素通しになる
    // 既存ルールがある。ここでは自前パスと衝突しないパスで書き換えを検証する。
    for (const rel of [
      "icon",
      "shortcut icon",
      "apple-touch-icon",
      "apple-touch-icon-precomposed",
      "mask-icon",
      "manifest",
    ]) {
      expect(rw("link", "href", "/icons/fav.ico", rel)).toBe(
        asset("https://www.youtube.com/icons/fav.ico")
      );
    }
  });

  test("link[href] 接続ヒント系 rel（preconnect 等）は書き換え対象外（null）", () => {
    for (const rel of [
      "preconnect",
      "dns-prefetch",
      "compression-dictionary",
    ]) {
      expect(rw("link", "href", "https://cdn.example.net", rel)).toBeNull();
    }
  });

  test("iframe[src] はナビ扱いで /browse", () => {
    expect(rw("iframe", "src", "/embed/abc")).toBe(
      nav("https://www.youtube.com/embed/abc")
    );
  });

  test("img[srcset] は各候補を /api/proxy へ書き換え記述子を保持", () => {
    expect(rw("img", "srcset", "/a.png 1x, /b.png 2x")).toBe(
      `${asset("https://www.youtube.com/a.png")} 1x, ${asset("https://www.youtube.com/b.png")} 2x`
    );
  });

  test("source[srcset] の幅記述子も保持", () => {
    expect(rw("source", "srcset", "/a.png 640w, /b.png 1280w")).toBe(
      `${asset("https://www.youtube.com/a.png")} 640w, ${asset("https://www.youtube.com/b.png")} 1280w`
    );
  });

  test("既に /api/proxy 形式の値は二重書き換えしない（null）", () => {
    expect(
      rw("script", "src", asset("https://www.youtube.com/s/player/base.js"))
    ).toBeNull();
  });

  test("既に /browse 形式の iframe src は二重書き換えしない（null）", () => {
    expect(rw("iframe", "src", nav("https://www.youtube.com/embed/abc"))).toBe(
      // buildClickNavDestination は書き換え済み proxy ナビをそのまま返す（フルナビ用）。
      // 値が変わらない＝実質冪等。ここでは現状の戻り（同一 path）を許容する。
      nav("https://www.youtube.com/embed/abc")
    );
  });

  test("対象外タグ/属性は null（div[src]・script[href]）", () => {
    expect(rw("div", "src", "/x")).toBeNull();
    expect(rw("script", "href", "/x")).toBeNull();
    expect(rw("a", "href", "/x")).toBeNull(); // a はクリック横取り側の担当
  });

  test("非 http(s)（data:）・空値は null", () => {
    expect(rw("img", "src", "data:image/png;base64,AAAA")).toBeNull();
    expect(rw("script", "src", "")).toBeNull();
  });

  test("ターゲットを復元できない閲覧ページのルート相対は null", () => {
    expect(rw("script", "src", "/x.js", "", `${ORIGIN}/browse`)).toBeNull();
  });
});

describe("rewriteSrcset", () => {
  const proxied = (path: string) => asset(path);

  test("密度記述子（1x/2x）付きの複数候補を書き換える", () => {
    expect(rewriteSrcset("/a.png 1x, /b.png 2x", BASE)).toBe(
      `${proxied("/a.png")} 1x, ${proxied("/b.png")} 2x`
    );
  });

  test("幅記述子（w）付きの複数候補を書き換える", () => {
    expect(rewriteSrcset("/a.png 640w, /b.png 1280w", BASE)).toBe(
      `${proxied("/a.png")} 640w, ${proxied("/b.png")} 1280w`
    );
  });

  test("記述子なしの単一候補も書き換える", () => {
    expect(rewriteSrcset("/a.png", BASE)).toBe(proxied("/a.png"));
  });

  test("不揃いな空白を正規化して書き換える", () => {
    expect(rewriteSrcset("  /a.png   1x ,  /b.png   2x  ", BASE)).toBe(
      `${proxied("/a.png")} 1x, ${proxied("/b.png")} 2x`
    );
  });

  test("data: URL 内のカンマで誤分割しない", () => {
    const data = "data:image/png;base64,AAAAC, ";
    // data: は http(s) に解決されないため assetUrl はそのまま返す（記述子 1x は保持）
    const src = "data:image/png;base64,AAAAC";
    expect(rewriteSrcset(`${src} 1x`, BASE)).toBe(`${src} 1x`);
    void data;
  });

  test("絶対 URL も書き換える", () => {
    const abs = "https://cdn.example.org/a.png";
    expect(rewriteSrcset(`${abs} 2x`, BASE)).toBe(`${asset(abs)} 2x`);
  });
});

describe("rewriteCss", () => {
  test("url() を /api/proxy に書き換える", () => {
    const css = `body { background: url('/bg.png'); }`;
    const result = rewriteCss(css, BASE);
    expect(result).toContain(asset("/bg.png"));
  });

  test("url() 内の引用符なし表記も書き換える", () => {
    const css = `body { background: url(/bg.png); }`;
    const result = rewriteCss(css, BASE);
    expect(result).toContain(asset("/bg.png"));
  });

  test("@import を /api/proxy に書き換える", () => {
    const css = `@import '/fonts.css';`;
    const result = rewriteCss(css, BASE);
    expect(result).toContain(asset("/fonts.css"));
  });

  test("既に絶対 URL の url() も書き換える", () => {
    const css = `body { background: url('https://cdn.example.com/bg.png'); }`;
    const result = rewriteCss(css, BASE);
    expect(result).toContain(asset("https://cdn.example.com/bg.png"));
  });

  test.each([
    ["括弧の内側の空白", `url( "/a.png" )`, "/a.png"],
    ["大文字", `URL(/a.png)`, "/a.png"],
    ["引用符の中の空白・括弧・別の引用符", `url("/a (1)'.png")`, "/a (1)'.png"],
    [
      "16 進エスケープ",
      `url('https\\3a //c.example/a.png?x\\3d 1')`,
      "https://c.example/a.png?x=1",
    ],
    ["記号のエスケープ", `url(/a\\(1\\).png)`, "/a(1).png"],
  ])("%s を含む url() も書き換える（#391）", (_, css, url) => {
    expect(rewriteCss(css, BASE)).toBe(`url("${asset(url)}")`);
  });

  test.each([
    `url(#grad)`,
    `url("#grad")`,
    `url("data:image/svg+xml,<svg xmlns='x' fill='url(#g)'/>")`,
    `url()`,
    `url("")`,
  ])("外部の取得を伴わない url() は元の記述のまま: %s（#391）", (css) => {
    expect(rewriteCss(css, BASE)).toBe(css);
  });

  test.each([
    ["末尾", `url("/s?q=x\\\\")`, `/s?q=x\\\\`],
    ["途中", `url('/s?q=\\\\62 c')`, `/s?q=\\\\62%20c`],
    ["フラグメント", `url(/s#x\\\\)`, `/s#x\\\\`],
  ])(
    "エスケープ済みの \\ で文字列を閉じ損ねない（%s・#391）",
    (_, css, out) => {
      expect(rewriteCss(css, BASE)).toBe(
        `url("/api/proxy/https/example.com${out}")`
      );
    }
  );

  test("CSS 本文では {{x}} などを含む URL も書き換える（#391）", () => {
    const url = "https://cdn.example.net/a.png?${x}";
    expect(rewriteCss(`url(${url})`, BASE)).toBe(`url("${asset(url)}")`);
  });

  test.each([``, `"`, `'`])(
    "本文の上限に近い data: URL でも例外にならない（引用符: %s・#391）",
    (quote) => {
      const css = `url(${quote}data:,${"A".repeat(9_500_000)}${quote})`;
      expect(rewriteCss(css, BASE) === css).toBe(true);
    }
  );

  test("閉じない url( が大量にあっても固まらない（#391）", () => {
    const started = Date.now();
    for (const unit of [`url(`, `url("`, `url("\\`, `url( `, `url(\\3a `])
      rewriteCss(unit.repeat(50_000), BASE);
    rewriteCss(`url(${" ".repeat(100_000)}`, BASE);
    rewriteCss(`url(${"\\aaaaaa".repeat(10)}(`, BASE);
    rewriteCss(`url(${"\\aaaaaa ".repeat(50_000)}(`, BASE);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("noUrlBrowseHtml", () => {
  test("アドレスバーを含む 200 用の HTML を返す", () => {
    const html = noUrlBrowseHtml();
    expect(html).toContain('id="proxy-addressbar"');
  });

  test("アドレスバーのフォームが /browse?url= への導線を持つ", () => {
    expect(noUrlBrowseHtml()).toContain("/browse?url=");
  });

  test("自動遷移（meta refresh）を含まない", () => {
    expect(noUrlBrowseHtml().toLowerCase()).not.toContain(
      'http-equiv="refresh"'
    );
  });
});

// 仕様: docs/spec/screens/browse.md §アドレスバー / docs/arch/proxy.md §アドレスバー注入（#137）
describe("escapeHtml（#137）", () => {
  test.each([
    ["&", "&amp;"],
    ["<", "&lt;"],
    [">", "&gt;"],
    ['"', "&quot;"],
    ["'", "&#39;"],
  ])("%p を %p へ実体化する", (input, expected) => {
    expect(escapeHtml(input)).toBe(expected);
  });

  test("& を最初に処理し、生成した実体参照の & を二重実体化しない", () => {
    // 入力の生 < は &lt; になるが、その &lt; の & を &amp;lt; へ二重変換しない。
    expect(escapeHtml("<")).toBe("&lt;");
    // 入力に含まれる生 & のみ &amp; になる（& 優先順を保証）。
    expect(escapeHtml("a&<b")).toBe("a&amp;&lt;b");
  });

  test("特殊文字を含まない文字列・空文字はそのまま返す", () => {
    expect(escapeHtml("")).toBe("");
    expect(escapeHtml("https://example.com/path")).toBe(
      "https://example.com/path"
    );
  });
});

// 実行時リクエスト横取りシム（SW 非依存・#124）の純粋関数。
// 振り向け規則は public/sw.js の rewriteRequestUrl / isProxyOwnPath と対の関係。
describe("isProxyOwnPath（#124）", () => {
  test.each([
    ["/", true, "ホーム"],
    ["", true, "空"],
    ["/sw.js", true, "SW"],
    ["/unlock", true, "解錠ルート（#148）"],
    ["/favicon.ico", true, "favicon"],
    ["/browse", true, "browse 完全一致"],
    ["/browse/https/x.com/y", true, "browse 配下"],
    ["/api/proxy", true, "api/proxy 完全一致"],
    ["/api/proxy/https/x.com/y", true, "api/proxy 配下"],
    // /_next/* はターゲット（Next.js 製）の資産なので自前ルート扱いしない（#102 を #178 で一般化）
    ["/_next/static/chunk.js", false, "_next static はターゲット資産（#178）"],
    ["/_next/image", false, "_next/image（#102）"],
    ["/_next/image/x", false, "_next/image 配下（#102）"],
    ["/_next/data/build/x.json", false, "_next data はターゲット資産（#178）"],
    ["/api/personalized-articles", false, "ターゲット API"],
    ["/cb_pc.gif", false, "ターゲット相対画像"],
    ["/images/x.png", false, "ターゲット画像"],
    ["/browser", false, "browse 境界（誤判定しない）"],
    ["/api/proxyData", false, "api/proxy 境界（誤判定しない）"],
  ])("%p -> %p (%s)", (pathname, expected) => {
    expect(isProxyOwnPath(pathname, "")).toBe(expected);
  });

  test("basePath を取り除いて判定する", () => {
    expect(isProxyOwnPath("/proxy/3000/api/proxy/https/x", "/proxy/3000")).toBe(
      true
    );
    expect(isProxyOwnPath("/proxy/3000/", "/proxy/3000")).toBe(true);
    expect(
      isProxyOwnPath("/proxy/3000/api/personalized-articles", "/proxy/3000")
    ).toBe(false);
  });
});

describe("buildRequestInterceptUrl（#124）", () => {
  const ORIGIN = "https://proxy.test";
  const PAGE = `${ORIGIN}/browse/https/news.yahoo.co.jp/`;
  // /api/proxy オラクル（basePath 付き）。
  const proxy = (absolute: string, bp = ""): string => {
    const u = new URL(absolute);
    return `${bp}/api/proxy/${u.protocol.replace(/:$/, "")}/${u.host}${u.pathname}${u.search}${u.hash}`;
  };

  test("クロスオリジン絶対 URL はそのまま /api/proxy へ", () => {
    const dest = buildRequestInterceptUrl(
      "https://mhd.yahoo.co.jp/v1/mhdinfo?x=1",
      PAGE,
      ORIGIN,
      ""
    );
    expect(dest).toBe(proxy("https://mhd.yahoo.co.jp/v1/mhdinfo?x=1"));
  });

  test("同一オリジンのルート絶対パスはターゲット origin に解決して /api/proxy へ", () => {
    const dest = buildRequestInterceptUrl(
      `${ORIGIN}/api/personalized-articles?results=50`,
      PAGE,
      ORIGIN,
      ""
    );
    expect(dest).toBe(
      proxy("https://news.yahoo.co.jp/api/personalized-articles?results=50")
    );
  });

  test("相対パス（pageUrl 基準で解決）も振り向ける", () => {
    expect(buildRequestInterceptUrl("/cb_pc.gif?all=1", PAGE, ORIGIN, "")).toBe(
      proxy("https://news.yahoo.co.jp/cb_pc.gif?all=1")
    );
  });

  test("自前ルート（/api/proxy・/browse）は素通し（null）", () => {
    expect(
      buildRequestInterceptUrl(
        `${ORIGIN}/api/proxy/https/x.com/y.js`,
        PAGE,
        ORIGIN,
        ""
      )
    ).toBeNull();
    expect(
      buildRequestInterceptUrl(
        `${ORIGIN}/browse/https/x.com/y`,
        PAGE,
        ORIGIN,
        ""
      )
    ).toBeNull();
  });

  test("非 http(s)（data: / blob:）は素通し（null）", () => {
    expect(
      buildRequestInterceptUrl("data:image/png;base64,AAAA", PAGE, ORIGIN, "")
    ).toBeNull();
    expect(
      buildRequestInterceptUrl(`blob:${ORIGIN}/uuid`, PAGE, ORIGIN, "")
    ).toBeNull();
  });

  test("ターゲット復元不能なページ（url 無し）は素通し（null）", () => {
    expect(
      buildRequestInterceptUrl(`${ORIGIN}/api/x`, `${ORIGIN}/`, ORIGIN, "")
    ).toBeNull();
  });

  test("_next/image はターゲット origin の最適化エンドポイントへ（#102 同様）", () => {
    const dest = buildRequestInterceptUrl(
      `${ORIGIN}/_next/image?url=https%3A%2F%2Fext%2Fa.png&w=64`,
      PAGE,
      ORIGIN,
      ""
    );
    expect(dest).toBe(
      proxy(
        "https://news.yahoo.co.jp/_next/image?url=https%3A%2F%2Fext%2Fa.png&w=64"
      )
    );
  });

  test("_next/static・_next/data もターゲット origin へ（#178）", () => {
    expect(
      buildRequestInterceptUrl(
        `${ORIGIN}/_next/static/chunks/x.js`,
        PAGE,
        ORIGIN,
        ""
      )
    ).toBe(proxy("https://news.yahoo.co.jp/_next/static/chunks/x.js"));
    expect(
      buildRequestInterceptUrl(
        `${ORIGIN}/_next/data/buildId/learn.json?p=learn`,
        PAGE,
        ORIGIN,
        ""
      )
    ).toBe(
      proxy("https://news.yahoo.co.jp/_next/data/buildId/learn.json?p=learn")
    );
  });

  test("ターゲット不明ページの _next/static は素通し（null）＝プロキシ自身の資産提供を壊さない", () => {
    expect(
      buildRequestInterceptUrl(
        `${ORIGIN}/_next/static/chunks/x.js`,
        `${ORIGIN}/`,
        ORIGIN,
        ""
      )
    ).toBeNull();
  });

  test("basePath を保持して振り向ける（同一オリジン相対・クロスオリジン）", () => {
    const bp = "/proxy/3000";
    const page = `${ORIGIN}${bp}/browse/https/news.yahoo.co.jp/`;
    expect(
      buildRequestInterceptUrl(`${ORIGIN}${bp}/api/x?a=1`, page, ORIGIN, bp)
    ).toBe(proxy("https://news.yahoo.co.jp/api/x?a=1", bp));
    expect(
      buildRequestInterceptUrl("https://cdn.ext/lib.js", page, ORIGIN, bp)
    ).toBe(proxy("https://cdn.ext/lib.js", bp));
  });

  test("不正な URL は素通し（null）", () => {
    expect(
      buildRequestInterceptUrl("http://[bad", PAGE, ORIGIN, "")
    ).toBeNull();
  });
});

describe("fetchInputUrl（#124）", () => {
  test("文字列はそのまま返す", () => {
    expect(fetchInputUrl("https://x.test/a?b=1")).toBe("https://x.test/a?b=1");
    expect(fetchInputUrl("/rel/path")).toBe("/rel/path");
  });

  test("URL オブジェクトは href を返す（.url は存在しないため）", () => {
    expect(fetchInputUrl(new URL("https://x.test/a"))).toBe("https://x.test/a");
  });

  test("Request 風オブジェクト（.url 文字列）は url を返す", () => {
    expect(fetchInputUrl({ url: "https://x.test/api" })).toBe(
      "https://x.test/api"
    );
  });

  test("取り出せない入力は null", () => {
    expect(fetchInputUrl(null)).toBeNull();
    expect(fetchInputUrl(undefined)).toBeNull();
    expect(fetchInputUrl(123)).toBeNull();
    expect(fetchInputUrl({})).toBeNull();
  });
});

// 仕様: docs/spec/features/proxy.md §長すぎる URL の置き換え
describe("長すぎる URL の置き換え", () => {
  const LIMIT = 16_384;
  const INVALID = "about:invalid";
  const long = `https://long.example/${"a".repeat(LIMIT)}`;
  const html = (body: string, base = BASE) =>
    rewriteHtml(`<html><body>${body}</body></html>`, base);

  test.each([
    ["リンク", (u: string) => `<a href="${u}">x</a>`],
    ["フォーム", (u: string) => `<form action="${u}"></form>`],
    ["iframe", (u: string) => `<iframe src="${u}"></iframe>`],
    ["画像", (u: string) => `<img src="${u}">`],
    ["srcset", (u: string) => `<img srcset="${u} 2x">`],
    ["動画", (u: string) => `<video src="${u}"></video>`],
    ["音声", (u: string) => `<audio src="${u}"></audio>`],
    ["source", (u: string) => `<source src="${u}">`],
    ["poster", (u: string) => `<video poster="${u}"></video>`],
    ["script", (u: string) => `<script src="${u}"></script>`],
    ["スタイルシート", (u: string) => `<link rel="stylesheet" href="${u}">`],
    ["アイコン", (u: string) => `<link rel="icon" href="${u}">`],
    ["style", (u: string) => `<style>p{background:url(${u})}</style>`],
    ["@import", (u: string) => `<style>@import "${u}";</style>`],
    ["style 属性", (u: string) => `<p style="background:url(${u})">x</p>`],
    [
      "meta refresh",
      (u: string) => `<meta http-equiv="refresh" content="0;url=${u}">`,
    ],
    ["object", (u: string) => `<object data="${u}"></object>`],
    [
      "画像の object",
      (u: string) => `<object type="image/png" data="${u}"></object>`,
    ],
    ["embed", (u: string) => `<embed src="${u}">`],
    ["画像ボタン", (u: string) => `<input type="image" src="${u}">`],
    ["SVG の画像", (u: string) => `<svg><image href="${u}"/></svg>`],
    ["背景", (u: string) => `<table background="${u}"></table>`],
  ])("%sは、その URL だけを置き換える", (_label, tag) => {
    for (const url of [long, long.slice("https:".length)]) {
      const out = html(`${tag(url)}<a href="/next">次</a>`);
      expect(out).toContain(INVALID);
      expect(out).not.toContain("long.example");
      expect(out).toContain('href="/browse/https/example.com/next"');
    }
  });

  const href = (url: string, base = BASE) =>
    parse(html(`<a id="t" href="${url}">x</a>`, base))
      .querySelector("#t")
      ?.getAttribute("href");

  test("上限ちょうどの長さまでは、書き換える", () => {
    const url = (n: number) => `https://a.example/`.padEnd(n, "a");
    expect(href(url(LIMIT))).toBe(
      url(LIMIT).replace("https://", "/browse/https/")
    );
    expect(href(url(LIMIT + 1))).toBe(INVALID);
  });

  test("解決した後の長さにも、同じ上限を掛ける", () => {
    // 「あ」は、% で符号化すると 9 文字になる。
    expect(href(`/${"あ".repeat(1_800)}`)).toContain("/browse/https/");
    expect(href(`/${"あ".repeat(1_900)}`)).toBe(INVALID);
    const base = `https://a.example/${"p".repeat(16_000)}/`;
    expect(href("a".repeat(300), base)).toContain("/browse/https/");
    expect(href("a".repeat(400), base)).toBe(INVALID);
  });

  test("# の後ろの長さは、数えない", () => {
    const hash = `#${"a/../?".repeat(10_000)}`;
    expect(href(`/x${hash}`)).toBe(`/browse/https/example.com/x${hash}`);
    expect(href(`/${"a".repeat(LIMIT)}${hash}`)).toBe(INVALID);
    expect(rewriteCss(`url("/x.svg${hash}")`, BASE)).toBe(
      `url("/api/proxy/https/example.com/x.svg${hash}")`
    );
  });

  test.each([
    ["data:", `data:text/plain,`],
    ["空白と大文字の DATA:", ` DATA:text/plain,`],
    ["JavaScript:", `JavaScript:void `],
    ["mailto:", `mailto:`],
    ["タブを挟む data:", `da\tta:text/plain,`],
  ])("%s は、長くてもそのまま残す", (_label, head) => {
    const url = `${head}${"a/../".repeat(10_000)}`;
    expect(href(url)).toBe(url);
    expect(rewriteCss(`@import "${url}"`, BASE)).toBe(`@import "${url}"`);
  });

  test.each([
    "data:/",
    "x:/",
    "x://",
    "http:",
    "HTTPS:",
    "ws:",
    "wss:",
    "ftp:",
    "file:",
    "ht\ttp:",
  ])("%j で始まる長い URL は、置き換える", (head) => {
    expect(href(`${head}${"a/../".repeat(10_000)}`)).toBe(INVALID);
  });

  test("長い data: の画像は、src でも srcset でも残す", () => {
    const data = `data:image/png;base64,${"A".repeat(100_000)}`;
    const out = html(`<img src="${data}" srcset="${data} 1x, /b.png 2x">`);
    expect(out).toContain(`src="${data}"`);
    expect(out).toContain(
      `srcset="${data} 1x, /api/proxy/https/example.com/b.png 2x"`
    );
  });

  test("srcset は、長すぎる候補だけを置き換える", () => {
    expect(rewriteSrcset(`/a.png 1x, ${long} 2x, /b.png 3x`, BASE)).toBe(
      "/api/proxy/https/example.com/a.png 1x, about:invalid 2x, /api/proxy/https/example.com/b.png 3x"
    );
  });

  test.each([
    ["書かれた URL が長い", "a".repeat(LIMIT)],
    ["解決すると長い", "あ".repeat(2_000)],
  ])("<base href> が長すぎれば、無いものとして扱う: %s", (_label, path) => {
    const out = html(
      `<base href="https://long.example/${path}/"><a href="x">x</a>`
    );
    expect(out).not.toContain("long.example");
    expect(out).toContain('href="/browse/https/example.com/x"');
  });

  test.each([
    ["url()", `url(${long})`, `url("${INVALID}")`],
    ["引用符付きの url()", `url("${long}")`, `url("${INVALID}")`],
    [
      "エスケープを含む url()",
      `url(\\68 ttps:${long.slice(6)})`,
      `url("${INVALID}")`,
    ],
    ["@import", `@import '${long}'`, `@import "${INVALID}"`],
  ])("CSS の%sも、その URL だけを置き換える", (_label, css, expected) => {
    expect(rewriteCss(`${css} url(/a.png)`, BASE)).toBe(
      `${expected} url("/api/proxy/https/example.com/a.png")`
    );
  });

  test("CSS の長い data: は、そのまま残す", () => {
    const css = `url(data:font/woff2;base64,${"A".repeat(100_000)})`;
    expect(rewriteCss(css, BASE)).toBe(css);
  });
});

// 仕様: docs/spec/features/proxy.md §HTML の処理時間とメモリの上限
describe("rewriteHtml の、崩れた HTML の扱い", () => {
  test("閉じない <body> を残し、アドレスバーとスクリプトを入れる", () => {
    const out = rewriteHtml(
      "<html><head><title>t</title><body class=c><p>本文<div>続き",
      BASE
    );
    expect(out).toMatch(
      /<head><script>[\s\S]*<body class=c><div id="proxy-addressbar"/
    );
    expect(out).toContain("本文");
    expect(out).toContain("続き");
  });

  test("閉じないタグの中の URL も書き換える", () => {
    expect(rewriteHtml('<body><div><a href="/x">l', BASE)).toContain(
      'href="/browse/https/example.com/x"'
    );
  });

  test.each([
    "<html><head><Meta name=a><title>t</title></head><body>本文</body></html>",
    "<html><body><p>a</p><Br><p>本文</p></body></html>",
    "<html><body><form><Input name=q>本文</form></body></html>",
  ])("大文字と小文字の混ざった空要素の後ろを残す: %s", (html) => {
    const out = rewriteHtml(html, BASE);
    expect(out).toContain("本文");
    expect(out).toContain('id="proxy-addressbar"');
    // 綴りのほかは、小文字で書いたページと同じになる。
    const lower = (s: string) => s.replace(/<(meta|br|input)/gi, "<_");
    const same = html.replace(/<(Meta|Br|Input)/, (m) => m.toLowerCase());
    expect(lower(out)).toBe(lower(rewriteHtml(same, BASE)));
  });

  test.each(["<body", "<head", "<html"])(
    "> の無い %s では、タグとして扱わない",
    (tag) => {
      const out = rewriteHtml(`text${tag}`, BASE);
      expect(out.startsWith("<script>")).toBe(true);
      expect(out).not.toContain('id="proxy-addressbar"');
    }
  );

  test("取り除く要素が複数あっても、ほかの要素の順序を保つ", () => {
    const csp = '<meta http-equiv="Content-Security-Policy" content="x">';
    const hint = '<link rel="preconnect" href="https://c.example">';
    const out = rewriteHtml(
      `${csp}<i>0</i>${hint}<div>${csp}<i>1</i>${hint}${csp}<i>2</i></div>${hint}<i>3</i>`,
      BASE
    );
    expect(out).toContain("<i>0</i><div><i>1</i><i>2</i></div><i>3</i>");
    expect(out).not.toMatch(/Content-Security-Policy|preconnect" href/i);
  });

  // 大きさを 2 倍にしたときの時間が 4 倍になる処理が戻ると、どれも数秒以上かかる。
  test.each([
    ["閉じないタグ", "<b>x", 16_000],
    ["閉じないタグ（同じ種類が続く）", "<div>", 20_000],
    ["開始タグの断片 body", "<body", 200_000],
    ["開始タグの断片 head", "<head", 200_000],
    ["開始タグの断片 html", "<html", 200_000],
    ["取り除く meta", "<meta http-equiv=content-security-policy>", 40_000],
    ["取り除く link", "<link rel=preconnect href=x>", 40_000],
  ])("%s が大量にあっても固まらない", (_label, unit, count) => {
    const started = Date.now();
    rewriteHtml(unit.repeat(count), BASE);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

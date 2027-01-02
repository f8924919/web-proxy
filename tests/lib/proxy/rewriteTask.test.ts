/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §HTML の処理時間とメモリの上限

import v8 from "node:v8";
import { rewriteCss } from "@/lib/proxy/rewrite";
import { runRewriteTask } from "@/lib/proxy/rewriteTask";

const rewrite = (html: string) =>
  runRewriteTask({
    kind: "rewrite",
    html,
    baseUrl: "https://a.example/",
    isolation: null,
  });

describe("runRewriteTask", () => {
  test("書き換えた HTML を返す", () => {
    expect(rewrite('<a href="/x">l</a>')).toEqual({
      ok: true,
      value: expect.stringContaining('href="/browse/https/a.example/x"'),
    });
  });

  test("自動昇格の判定を返す", () => {
    const promote = (status: number) =>
      runRewriteTask({
        kind: "promote",
        html: "<p>本文</p>",
        status,
        contentType: "text/html",
      });
    expect(promote(403)).toEqual({ ok: true, value: true });
    expect(promote(200)).toEqual({ ok: true, value: false });
  });

  // 長い基点の URL を、リンク、CSS、srcset へ展開させる。
  const base = `<base href="https://a.example/${"p".repeat(4000)}/">`;
  test.each([
    ["リンク", (n: number) => "<a href=x></a>".repeat(n)],
    ["CSS", (n: number) => `<style>${"url(x)".repeat(n)}</style>`],
    ["srcset", (n: number) => `<img srcset="${"x 1x,".repeat(n)}">`],
  ])("書き換えで 16Mi 文字を超えて増える%sを返さない", (_label, body) => {
    expect(rewrite(base + body(5_000))).toMatchObject({
      ok: false,
      reason: "growth",
    });
    expect(rewrite(base + body(3_000))).toMatchObject({ ok: true });
  });

  test("増えすぎて止めた後も、CSS の書き換えは続けられる", () => {
    expect(rewrite(base + "<a href=x></a>".repeat(5_000)).ok).toBe(false);
    expect(rewriteCss("url(/x)", "https://a.example/")).toContain(
      "/api/proxy/"
    );
  });

  test("エスケープで 16Mi 文字を超えて増える属性を返さない", () => {
    const style = (n: number) => `<p style='url(x)${'"'.repeat(n)}'>`;
    expect(rewrite(style(4_000_000))).toMatchObject({ reason: "growth" });
    expect(rewrite(style(1_000_000))).toMatchObject({ ok: true });
  });

  // 1 回の URL の解析は途中で打ち切れないので、解析する前に断る。
  const longHost = `//${"é.".repeat(2000)}x/`;
  test.each([
    ["リンク", `<a href="${longHost}">`],
    ["スキームの付いたリンク", `<a href="HTTP:${longHost}">`],
    ["/ の無いスキームのリンク", `<a href="http:${longHost.slice(2)}">`],
    ["https: のリンク", `<a href="https:${longHost}">`],
    ["ws: のリンク", `<a href="ws:${longHost}">`],
    ["wss: のリンク", `<a href="wss:${longHost}">`],
    ["ftp: のリンク", `<a href="ftp:${longHost}">`],
    ["file: のリンク", `<a href="file:${longHost}">`],
    ["タブを挟むリンク", `<a href="/\t${longHost.slice(1)}">`],
    ["フォーム", `<form action="${longHost}">`],
    ["iframe", `<iframe src="${longHost}">`],
    ["画像", `<img src="${longHost}">`],
    ["srcset", `<img srcset="${longHost} 1x">`],
    ["poster", `<video poster="${longHost}">`],
    ["script", `<script src="${longHost}"></script>`],
    ["link", `<link rel="stylesheet" href="${longHost}">`],
    ["style", `<style>a{b:url(${longHost})}</style>`],
    ["@import", `<style>@import "${longHost}";</style>`],
    ["style 属性", `<p style="b:url(${longHost})">`],
    ["meta refresh", `<meta http-equiv="refresh" content="0;url=${longHost}">`],
    ["base", `<base href="${longHost}">`],
    ["object", `<object data="${longHost}">`],
    ["SVG の画像", `<svg><image href="${longHost}"/></svg>`],
  ])("変換の要る長いホストの%sを断る", (_label, html) => {
    expect(rewrite(`<html><body>${html}</body></html>`)).toMatchObject({
      ok: false,
      reason: "cost",
    });
  });

  const link = (url: string) => `<a href="${url}">x</a>`;
  const style = (url: string) => `<style>a{b:url(${url})}</style>`;
  test.each([
    ["リンク", link, "/b/.."],
    ["リンク（%2e）", link, "/b/%2E."],
    ["リンク（\\）", link, "\\b\\.%2e"],
    ["リンク（タブ）", link, "/b/.&#9;."],
    ["style", style, "/b/.."],
  ])("長さの割に手間のかかる、.. を含む%sを断る", (_label, tag, up) => {
    const long = `/${"é".repeat(100_000)}${up.repeat(10_000)}`;
    expect(rewrite(tag(long))).toMatchObject({ reason: "cost" });
    const shorter = `/${"é".repeat(40_000)}${up.repeat(5_000)}`;
    expect(rewrite(tag(shorter))).toMatchObject({ ok: true });
    expect(rewrite(tag(`/${"é".repeat(200_000)}`))).toMatchObject({ ok: true });
  });

  test(".. を含む URL の上限は、長さで決まる", () => {
    // 長さ × (長さ + 基点の長さ) ÷ 240 が 5,000 万を超えるのは、約 109,500 文字から。
    const url = (n: number) => link(`/../${"a".repeat(n - 4)}`);
    expect(rewrite(url(109_000))).toMatchObject({ ok: true });
    expect(rewrite(url(110_000))).toMatchObject({ reason: "cost" });
  });

  test.each([
    ["SVG", `<img src="data:image/svg+xml;utf8,LONG">`],
    ["HTML", `<iframe src=" data:text/html,LONG"></iframe>`],
    ["スクリプト", `<script src="DATA:text/javascript,LONG"></script>`],
    ["javascript:", `<a href="javascript:LONG">x</a>`],
  ])("埋め込みの%sは、.. を含んでいても断らない", (_label, html) => {
    const long = "<p>Loading... ../a/../b</p>".repeat(10_000);
    expect(rewrite(html.replace("LONG", long))).toMatchObject({ ok: true });
  });

  test.each(["data:/", "x:/", "file:", "https:", "HTTP:", "da\tta:/"])(
    "%s で始まり、.. で戻る長い URL を断る",
    (scheme) => {
      const long = `${scheme}${"a".repeat(100_000)}${"/b/..".repeat(5_000)}`;
      expect(rewrite(link(long))).toMatchObject({ reason: "cost" });
    }
  );

  test("長い基点から戻る URL を断る", () => {
    const html = (n: number) =>
      `<base href="/${"p/".repeat(200_000)}"><a href="${"../".repeat(n)}">`;
    expect(rewrite(html(15_000))).toMatchObject({ reason: "cost" });
    expect(rewrite(html(1_000))).toMatchObject({ ok: true });
  });

  test("ホストの上限は、URL ごとに数える", () => {
    const link = (host: string) => `<a href="//${host}/">x</a>`;
    // 100 × 長さ + 6 × 長さの 2 乗が 5,000 万を超えるのは、2,879 文字から。
    const max = "é.".repeat(1439);
    expect(rewrite(link(max).repeat(3))).toMatchObject({ ok: true });
    expect(rewrite(link(`${max}x`))).toMatchObject({ reason: "cost" });
    expect(rewrite(link("日本語.example").repeat(5000)).ok).toBe(true);
  });

  test.each([
    ["javascript:", `javascript:f('${"日本語 %40 ".repeat(1000)}')`],
    ["mailto:", `mailto:${"a@example.com,".repeat(1000)}`],
    ["パス", `/${"日本語".repeat(1000)}`],
    ["\\ の後ろのパス", `//a.example\\${"日本語".repeat(1000)}`],
    ["クエリ", `?q=${"日本語".repeat(1000)}`],
    ["ASCII だけのホスト", `//${"a.".repeat(2000)}example/`],
  ])("変換の要るホストの無い長いリンクは断らない: %s", (_label, href) => {
    expect(rewrite(`<a href="${href}">x</a>`)).toMatchObject({ ok: true });
  });

  test("空きメモリが足りなければ、つなげる前に止める", () => {
    jest.spyOn(v8, "getHeapStatistics").mockReturnValueOnce({
      ...v8.getHeapStatistics(),
      heap_size_limit: 1000,
      used_heap_size: 900,
    });
    expect(rewrite("<p>x</p>".repeat(10))).toMatchObject({ reason: "memory" });
  });

  test("処理の中の例外を、結果として返す", () => {
    expect(rewrite(null as unknown as string)).toEqual({
      ok: false,
      reason: "error",
      message: expect.stringContaining("TypeError"),
    });
  });
});

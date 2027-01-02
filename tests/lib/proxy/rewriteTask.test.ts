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

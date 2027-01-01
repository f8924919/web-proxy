/** @jest-environment jsdom */
// 仕様: docs/spec/features/proxy.md §サブドメインによる origin 分離（#156）
// 注入したシムが、ページの JS の書く Cookie から Domain を落とすことを確かめる。
import { rewriteHtml, stripCookieDomain } from "@/lib/proxy/rewrite";
import { isolationConfigFromEnv } from "@/lib/proxy/isolation";

describe("stripCookieDomain", () => {
  test.each([
    ["t=1; domain=proxy.example", "t=1"],
    ["t=1;Domain = .proxy.example; path=/", "t=1; path=/"],
    ["t=1; path=/; DOMAIN=a; domain=b", "t=1; path=/"],
    ["t=1; domain", "t=1"],
    ["domain=value; path=/", "domain=value; path=/"],
    ["t=domain=x; path=/", "t=domain=x; path=/"],
    ["t=1; path=/domain=x", "t=1; path=/domain=x"],
  ])("%s → %s", (input, expected) => {
    expect(stripCookieDomain(input)).toBe(expected);
  });
});

test("document.cookie と cookieStore への書き込みに効き、読み取りは変えない", () => {
  const native = Object.getOwnPropertyDescriptor(Document.prototype, "cookie")!;
  const written: string[] = [];
  Object.defineProperty(Document.prototype, "cookie", {
    configurable: true,
    enumerable: true,
    get: () => "seen=1",
    set: (v: string) => written.push(v),
  });
  const stored: unknown[] = [];
  class CookieStore {
    set(...args: unknown[]) {
      stored.push(args);
    }
    delete(...args: unknown[]) {
      stored.push(args);
    }
  }
  Object.assign(window, { CookieStore });

  const html = rewriteHtml(
    "<html><head></head><body></body></html>",
    "https://b.example/",
    isolationConfigFromEnv({ PROXY_ISOLATION_ORIGIN: "https://proxy.example" })
  );
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = [...doc.querySelectorAll("script")]
    .map((el) => el.textContent!)
    .find((code) => code.includes("CookieStore"))!;
  eval(script);

  document.cookie = "tok=SECRET; domain=proxy.example; path=/";
  const store = new CookieStore();
  store.set({ name: "a", value: "1", domain: "proxy.example" });
  store.set("b", "2");
  store.delete({ name: "a", domain: "proxy.example" });

  expect(written).toEqual(["tok=SECRET; path=/"]);
  expect(stored).toEqual([
    [{ name: "a", value: "1" }],
    ["b", "2"],
    [{ name: "a" }],
  ]);
  expect(document.cookie).toBe("seen=1");
  Object.defineProperty(Document.prototype, "cookie", native);
});

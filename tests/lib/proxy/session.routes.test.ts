/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §サイト間 Cookie アイソレーション
//
// 中継したページの JS が植え付けたセッション ID に、利用者のログインが入らないこと。名前の選び方は
// cookieJar.test.ts で確かめる。ここでは、/browse と /api/proxy の両方がそれを通ることを見る。
// JS からの書き込みをブラウザが拒むことは、実ブラウザでしか確かめられない。

import { NextRequest } from "next/server";

jest.mock("@/lib/proxy/fetch", () => ({
  ...jest.requireActual("@/lib/proxy/fetch"),
  proxyFetch: jest.fn(),
}));

import {
  GET as browse,
  POST as browsePost,
} from "@/app/browse/[...slug]/route";
import { GET as asset } from "@/app/api/proxy/[...slug]/route";
import { proxyFetch } from "@/lib/proxy/fetch";

const mockProxyFetch = proxyFetch as jest.MockedFunction<typeof proxyFetch>;
const ENV = ["PROXY_AUTH_TOKEN", "PROXY_ISOLATION_ORIGIN"];
const saved = ENV.map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  mockProxyFetch.mockReset();
});
afterAll(() => {
  for (const [name, value] of saved) {
    if (value !== undefined) process.env[name] = value;
  }
});

const ROUTES = {
  browse: [browse, "/browse", "GET"],
  "browse POST": [browsePost, "/browse", "POST"],
  asset: [asset, "/api/proxy", "GET"],
} as const;

// 同じページを続けて開くとループ検出が働くため、要求ごとにパスを変える。
let pathSeq = 0;

// 中継先へ送った Cookie と、利用者へ発行した Cookie を返す。setCookie は中継先の応答に付ける。
async function relay(
  route: keyof typeof ROUTES,
  https: boolean,
  cookie: string,
  setCookie?: string
) {
  const [handler, prefix, method] = ROUTES[route];
  mockProxyFetch.mockImplementationOnce(async (url) => ({
    response: new Response("ok", {
      headers: {
        "content-type": "text/plain",
        ...(setCookie ? { "set-cookie": setCookie } : {}),
      },
    }),
    finalUrl: url,
  }));
  const res = await handler(
    new NextRequest(
      `http://proxy.test${prefix}/https/bank.example/${++pathSeq}`,
      {
        method,
        headers: { cookie, ...(https ? { "sec-fetch-site": "none" } : {}) },
      }
    )
  );
  const sent = mockProxyFetch.mock.calls.at(-1)?.[1]?.headers as
    Record<string, string> | undefined;
  return { sent: sent?.cookie, issued: res.headers.getSetCookie() };
}
const pair = (setCookie: string) => setCookie.split(";")[0];

describe.each([
  ["HTTPS", true, "__Host-Http-pxy_sid"],
  ["HTTP", false, "__pxy_sid"],
])("%s でのセッションの植え付け", (_label, https, name) => {
  test.each(Object.keys(ROUTES) as (keyof typeof ROUTES)[])(
    "%s: 植え付けた ID では、利用者のログインを使えない",
    async (route) => {
      const first = await relay("browse", https, "");
      const own = pair(first.issued[0]);
      expect(own).toMatch(new RegExp(`^${name}=`));
      // 攻撃者が、自分で発行を受けた ID を植え付ける。長い Path の Cookie は先に届く。
      const attacker = pair((await relay("browse", false, "")).issued[0]);
      const cookie = `${attacker}; ${own}`;

      const login = await relay(route, https, cookie, "auth=secret");
      for (const id of [attacker, attacker.replace("__pxy_sid", name)]) {
        for (const secure of [true, false]) {
          expect((await relay("browse", secure, id)).sent).toBeUndefined();
        }
      }

      if (https) {
        // 利用者自身のセッションは、植え付けに影響されない。
        expect(login.issued).toEqual([]);
        expect((await relay("asset", https, cookie)).sent).toBe("auth=secret");
      } else {
        // どれが正規か分からないので、新しい ID を発行し直す。
        expect(login.issued).toEqual([
          expect.stringMatching(/^__pxy_sid=[\w-]+; HttpOnly/),
        ]);
      }
    }
  );

  test("どの経路で発行しても、/browse と /api/proxy が同じセッションを使う", async () => {
    const routes = Object.keys(ROUTES) as (keyof typeof ROUTES)[];
    for (const first of routes) {
      const login = await relay(first, https, "", "auth=secret");
      expect(login.issued).toEqual([
        expect.stringMatching(new RegExp(`^${name}=`)),
      ]);
      for (const route of routes) {
        const res = await relay(route, https, pair(login.issued[0]));
        expect(res).toEqual({ sent: "auth=secret", issued: [] });
      }
    }
  });
});

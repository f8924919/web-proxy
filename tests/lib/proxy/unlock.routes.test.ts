/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §認証 / 接続元許可制（任意・#148）/ §トークンの誤りの回数制限
//
// トークンを確かめる 3 つの経路（/unlock・/browse・/api/proxy）が、本文の上限と誤りの回数制限を
// 応答へ写すこと。判定そのものは formBody.test.ts / authGuard.test.ts で確かめる。

import { NextRequest } from "next/server";

jest.mock("@/lib/proxy/fetch", () => ({
  ...jest.requireActual("@/lib/proxy/fetch"),
  proxyFetch: jest.fn(),
}));

import { GET as unlockForm, POST as unlock } from "@/app/unlock/route";
import { GET as browse } from "@/app/browse/[...slug]/route";
import { GET as asset } from "@/app/api/proxy/[...slug]/route";
import { proxyFetch } from "@/lib/proxy/fetch";
import { MAX_FORM_BYTES } from "@/lib/proxy/formBody";

const mockProxyFetch = proxyFetch as jest.MockedFunction<typeof proxyFetch>;
const ENV = [
  "PROXY_AUTH_TOKEN",
  "PROXY_TRUSTED_IP_HEADER",
  "PROXY_ISOLATION_ORIGIN",
];
const saved = ENV.map((name) => [name, process.env[name]] as const);
let ipSeq = 0;
let ip = "";

beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  process.env.PROXY_AUTH_TOKEN = "tok";
  process.env.PROXY_TRUSTED_IP_HEADER = "x-real-ip";
  ip = `203.0.113.${++ipSeq}`;
  mockProxyFetch.mockReset();
  mockProxyFetch.mockImplementation(async (url) => ({
    response: new Response("ok", { headers: { "content-type": "text/plain" } }),
    finalUrl: url,
  }));
});
afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const post = (fields: Record<string, string>) =>
  unlock(
    new NextRequest("http://proxy.test/unlock", {
      method: "POST",
      headers: { "x-real-ip": ip },
      body: new URLSearchParams(fields),
    })
  );
const get = (path: string, headers: Record<string, string>) =>
  new NextRequest(`http://proxy.test${path}`, {
    headers: { "x-real-ip": ip, ...headers },
  });
const browseWith = (headers: Record<string, string>) =>
  browse(get("/browse/https/site.example/", headers));
const assetWith = (headers: Record<string, string>) =>
  asset(get("/api/proxy/https/site.example/a.png", headers));

describe("POST /unlock の本文の上限", () => {
  test.each([
    ["認証が有効", "tok"],
    ["認証が無効", ""],
  ])("%sでも、上限を超えたら 413", async (_label, token) => {
    process.env.PROXY_AUTH_TOKEN = token;
    const res = await post({ token: "tok", pad: "a".repeat(MAX_FORM_BYTES) });
    expect(res.status).toBe(413);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  test("要求ヘッダーの上限いっぱいの閲覧 URL からでも解錠できる", async () => {
    // すべての文字が 3 倍に膨らむ、最も不利な場合。
    const redirect = "/" + "%".repeat(16 * 1024 - 1);
    const res = await post({ token: "tok", redirect });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(redirect);
    expect(res.headers.getSetCookie()).toHaveLength(1);
  });
});

describe("認証が無効なときの /unlock", () => {
  test("フォームを出さず、トークンも確かめずに、戻り先へ送る", async () => {
    delete process.env.PROXY_AUTH_TOKEN;
    const redirect = "/browse/https/site.example/";
    const query = new URLSearchParams({ redirect });
    for (const res of [
      await post({ token: "bad", redirect }),
      unlockForm(get(`/unlock?${query}`, {})),
    ]) {
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(redirect);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });
});

describe("トークンの誤りの回数制限", () => {
  test("PROXY_TRUSTED_IP_HEADER が未設定なら、/unlock の誤りが続いても解錠できる", async () => {
    delete process.env.PROXY_TRUSTED_IP_HEADER;
    for (let i = 0; i < 20; i++) {
      expect((await post({ token: `bad${i}` })).status).toBe(401);
    }
    expect((await post({ token: "tok" })).status).toBe(303);
  });

  test("設定したヘッダーが無い要求は、1 つの枠を共有する", async () => {
    const bare = (token: string) =>
      browse(
        new NextRequest("http://proxy.test/browse/https/site.example/", {
          headers: { "x-proxy-token": token },
        })
      );
    for (let i = 0; i < 10; i++) {
      expect((await bare(`bad${i}`)).status).toBe(401);
    }
    expect((await bare("tok")).status).toBe(429);
    expect((await browseWith({ "x-proxy-token": "tok" })).status).toBe(200);
  });

  test("/unlock は 10 個までは 401、次からは正しいトークンでも 429", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await post({ token: `bad${i}` })).status).toBe(401);
    }
    const res = await post({ token: "tok" });
    expect(res.status).toBe(429);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    await expect(res.text()).resolves.toContain("試行回数が多すぎます");
  });

  test("/unlock の誤りが続いても、解錠済みの利用者の閲覧は止めない", async () => {
    for (let i = 0; i < 11; i++) await post({ token: `bad${i}` });
    const cookie = { cookie: "__pxy_auth=tok" };
    expect((await browseWith(cookie)).status).toBe(200);
    expect((await assetWith(cookie)).status).toBe(200);
    expect((await browseWith({ "x-proxy-token": "tok" })).status).toBe(200);
  });

  test("空のトークンの送信は、誤りに数えない", async () => {
    for (let i = 0; i < 11; i++) {
      expect((await post({ token: "" })).status).toBe(401);
    }
    expect((await post({ token: "tok" })).status).toBe(303);
  });

  test("/browse と /api/proxy は枠を共有し、超えたら中継せずに 429", async () => {
    for (let i = 0; i < 5; i++) {
      const page = await browseWith({ "x-proxy-token": `page${i}` });
      const file = await assetWith({ "x-proxy-token": `file${i}` });
      expect([page.status, file.status]).toEqual([401, 401]);
    }
    const right = { "x-proxy-token": "tok" };
    expect((await browseWith(right)).status).toBe(429);
    expect((await assetWith(right)).status).toBe(429);
    expect(mockProxyFetch).not.toHaveBeenCalled();
  });
});

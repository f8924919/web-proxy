/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §リダイレクト追従 / §サイト間 Cookie アイソレーション
// 中継先の転送を、ルートから fetch まで通して確かめる。差し替えるのは、名前解決と通信だけ。
import { NextRequest } from "next/server";

jest.mock("dns/promises", () => ({
  __esModule: true,
  default: {
    lookup: jest.fn(async (host: string) => [
      { address: host === "internal.test" ? "10.0.0.1" : "93.184.216.34" },
    ]),
  },
}));

import {
  GET as browseGet,
  POST as browsePost,
} from "@/app/browse/[...slug]/route";
import { GET as legacyGet, POST as legacyPost } from "@/app/browse/route";
import {
  GET as assetGet,
  POST as assetPost,
} from "@/app/api/proxy/[...slug]/route";
import { isolationLabel } from "@/lib/proxy/isolation";

const A = "https://a.test";
const B = "https://b.test";

// 中継先の応答。キーは「メソッド URL」。
type Reply = { status?: number; location?: string; setCookie?: string[] };
let site: Record<string, Reply>;
let sent: { url: string; cookie: string; authorization: string }[];

const fetchMock = jest.fn(async (url: string, init: RequestInit) => {
  const headers = new Headers(init.headers);
  sent.push({
    url: `${init.method} ${url}`,
    cookie: headers.get("cookie") ?? "",
    authorization: headers.get("authorization") ?? "",
  });
  const {
    status = 200,
    location,
    setCookie = [],
  } = site[`${init.method} ${url}`] ?? {};
  const reply = new Headers({ "content-type": "text/html" });
  if (location) reply.set("location", location);
  for (const value of setCookie) reply.append("set-cookie", value);
  return new Response(location ? null : "<p>page</p>", {
    status,
    headers: reply,
  });
});

const realFetch = global.fetch;
const ENV = ["PROXY_ISOLATION_ORIGIN", "PROXY_TRUSTED_IP_HEADER"];
const saved = ENV.map((name) => [name, process.env[name]] as const);
beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  process.env.PROXY_TRUSTED_IP_HEADER = "x-real-ip";
  global.fetch = fetchMock as unknown as typeof fetch;
  site = {};
  sent = [];
});
afterAll(() => {
  global.fetch = realFetch;
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// 1 つのブラウザ。プロキシの Cookie を引き継ぎ、転送は追わずに返す。
let ip = 0;
function client(host = "localhost:3000", base: Record<string, string> = {}) {
  let cookie = "";
  const clientIp = `198.51.100.${++ip}`;
  return async (
    method: "GET" | "POST",
    path: string,
    headers: Record<string, string> = {}
  ) => {
    const req = new NextRequest(`http://${host}${path}`, {
      method,
      ...(method === "POST" ? { body: "user=x" } : {}),
      headers: { host, "x-real-ip": clientIp, cookie, ...base, ...headers },
    });
    const routes = path.startsWith("/api/proxy/")
      ? { GET: assetGet, POST: assetPost }
      : path.startsWith("/browse?")
        ? { GET: legacyGet, POST: legacyPost }
        : { GET: browseGet, POST: browsePost };
    const res = await routes[method](req);
    for (const c of res.headers.getSetCookie()) cookie = c.split(";")[0];
    return res;
  };
}
const page = (url: string) => `/browse/${url.replace("://", "/")}`;
const asset = (url: string) => `/api/proxy/${url.replace("://", "/")}`;

// B にログインした状態を作る。
async function loggedInToB(ask: ReturnType<typeof client>) {
  site[`GET ${B}/login`] = { setCookie: ["sid=b"] };
  await ask("GET", page(`${B}/login`));
  sent = [];
}

describe("ページの転送", () => {
  test.each([
    ["別の origin", `${B}/home?x=1#top`],
    ["別のディレクトリ", `${A}/member/`],
    ["同じディレクトリ", `${A}/home`],
  ])("%sへの転送は、追わずにブラウザへ渡す", async (_, location) => {
    site[`GET ${A}/go`] = { status: 302, location };
    const res = await client()("GET", page(`${A}/go`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(page(location));
    expect(sent.map((s) => s.url)).toEqual([`GET ${A}/go`]);
  });

  test("相対 URL の転送先は、応答した URL を基準に解決する", async () => {
    site[`GET ${A}/x/go`] = { status: 302, location: "y/" };
    const res = await client()("GET", page(`${A}/x/go`));
    expect(res.headers.get("location")).toBe(page(`${A}/x/y/`));
  });

  test.each([
    [301, 302],
    [303, 303],
    [307, 307],
    [308, 307],
  ])("%i は %i で渡す", async (status, expected) => {
    site[`POST ${A}/go`] = { status, location: `${B}/` };
    const res = await client()("POST", page(`${A}/go`));
    expect(res.status).toBe(expected);
  });

  test("ログインの応答の Cookie を、転送先への要求に付ける", async () => {
    site[`POST ${A}/login`] = {
      status: 302,
      location: "/member/",
      setCookie: ["sid=new; Path=/; HttpOnly"],
    };
    const ask = client();
    const res = await ask("POST", page(`${A}/login`));
    await ask("GET", res.headers.get("location")!);
    expect(sent.at(-1)).toMatchObject({
      url: `GET ${A}/member/`,
      cookie: "sid=new",
    });
  });

  test("転送先には、転送先で保存した Cookie だけを付ける", async () => {
    const ask = client();
    await loggedInToB(ask);
    site[`GET ${A}/go`] = {
      status: 302,
      location: `${B}/home`,
      setCookie: ["a=1"],
    };
    const res = await ask("GET", page(`${A}/go`));
    await ask("GET", res.headers.get("location")!);
    expect(sent.at(-1)).toMatchObject({
      url: `GET ${B}/home`,
      cookie: "sid=b",
    });
  });

  // Next.js は、ルートより前に // を / にまとめ、読めない %XX を 500 にする。
  test.each([
    ["// を含むパス", `${B}/web/2020/https://c.test/`],
    ["UTF-8 でないパス", `${B}/%93%FA/`],
    ["不正な %", `${B}/x%zz`],
    ["UTF-8 でないクエリ", `${B}/?q=%93%FA`],
    ["長い URL", `${B}/?q=${"x".repeat(9000)}`],
  ])(
    "ブラウザを経由すると変わる URL（%s）は、サーバーが追う",
    async (_, to) => {
      const ask = client();
      await loggedInToB(ask);
      site[`GET ${A}/go`] = { status: 302, location: to };
      const res = await ask("GET", page(`${A}/go`));
      expect(res.status).toBe(200);
      expect(sent.at(-1)).toMatchObject({ url: `GET ${to}`, cookie: "sid=b" });
    }
  );

  test("サーバーが追った先の転送は、またブラウザに渡す", async () => {
    site[`GET ${A}/go`] = { status: 302, location: `${B}//x` };
    site[`GET ${B}//x`] = { status: 302, location: `${B}/home` };
    const res = await client()("GET", page(`${A}/go`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(page(`${B}/home`));
  });

  test("内部のアドレスへの転送は、次の要求で断る", async () => {
    site[`GET ${A}/go`] = { status: 302, location: "http://internal.test/" };
    const ask = client();
    const res = await ask("GET", page(`${A}/go`));
    const next = await ask("GET", res.headers.get("location")!);
    expect(next.status).toBe(403);
    expect(sent).toHaveLength(1);
  });

  test("http(s) でない転送先は、渡さずに断る", async () => {
    site[`GET ${A}/go`] = { status: 302, location: "javascript:alert(1)" };
    const res = await client()("GET", page(`${A}/go`));
    expect(res.status).toBe(403);
    expect(res.headers.has("location")).toBe(false);
  });
});

describe("素材の転送", () => {
  test("追う途中の Cookie を保存し、同じ origin の次の要求に付ける", async () => {
    site[`POST ${A}/api/login`] = {
      status: 302,
      location: "/api/me",
      setCookie: ["sid=new", "old=; Max-Age=0"],
    };
    const ask = client();
    site[`GET ${A}/first`] = { setCookie: ["old=1", "keep=1"] };
    await ask("GET", page(`${A}/first`));
    const res = await ask("POST", asset(`${A}/api/login`));
    expect(res.status).toBe(200);
    expect(sent.map((s) => s.cookie)).toEqual([
      "",
      "old=1; keep=1",
      "keep=1; sid=new",
    ]);
  });

  test("追う途中の応答が消した Cookie は、次の要求に付けない", async () => {
    site[`GET ${A}/login`] = { setCookie: ["sid=1"] };
    site[`POST ${A}/logout`] = {
      status: 302,
      location: "/bye",
      setCookie: ["sid=; Max-Age=0"],
    };
    const ask = client();
    await ask("GET", page(`${A}/login`));
    await ask("POST", asset(`${A}/logout`));
    expect(sent.map((s) => s.cookie)).toEqual(["", "sid=1", ""]);
  });

  test("429 の再試行には、1 回目の途中で変わった Cookie を付ける", async () => {
    site[`GET ${A}/login`] = { setCookie: ["sid=old"] };
    site[`GET ${A}/img`] = {
      status: 302,
      location: "/busy",
      setCookie: ["sid=new"],
    };
    site[`GET ${A}/busy`] = { status: 429 };
    const ask = client();
    await ask("GET", page(`${A}/login`));
    await ask("GET", asset(`${A}/img`));
    const first = sent.filter((s) => s.url === `GET ${A}/img`);
    expect(first.slice(0, 2).map((s) => s.cookie)).toEqual([
      "sid=old",
      "sid=new",
    ]);
  });

  test("別の origin へ移るたびに、その origin の Cookie に替える", async () => {
    const ask = client();
    await loggedInToB(ask);
    site[`GET ${A}/img`] = {
      status: 302,
      location: `${B}/img`,
      setCookie: ["a=1"],
    };
    site[`GET ${B}/img`] = {
      status: 302,
      location: `${A}/end`,
      setCookie: ["b=2"],
    };
    await ask("GET", asset(`${A}/img`), {
      authorization: "Bearer secret",
      referer: `http://localhost:3000${page(`${A}/`)}`,
    });
    expect(sent).toEqual([
      { url: `GET ${A}/img`, cookie: "", authorization: "Bearer secret" },
      { url: `GET ${B}/img`, cookie: "sid=b", authorization: "" },
      { url: `GET ${A}/end`, cookie: "a=1", authorization: "" },
    ]);
    await ask("GET", page(`${B}/`));
    expect(sent.at(-1)?.cookie).toBe("sid=b; b=2");
  });
});

// 分離モード（#156）。同じ origin の中の転送はサーバーが追う。
describe("分離モードの転送", () => {
  const host = `${isolationLabel(A)}.proxy.example`;
  const same = { "sec-fetch-site": "same-origin" };
  const other = {
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  beforeEach(() => {
    process.env.PROXY_ISOLATION_ORIGIN = "https://proxy.example";
    site[`POST ${A}/login`] = {
      status: 302,
      location: "/member/",
      setCookie: ["sid=new"],
    };
  });

  test.each([
    ["パス反映形式", page(`${A}/login`)],
    ["?url= 形式", `/browse?url=${A}/login`],
  ])("追う途中の Cookie を保存し、次の要求に付ける（%s）", async (_, path) => {
    const res = await client(host, same)("POST", path);
    expect(res.status).toBe(200);
    expect(sent.map((s) => s.cookie)).toEqual(["", "sid=new"]);
  });

  test("別のサイトからの POST では、保存だけして送らない", async () => {
    const ask = client(host);
    await ask("POST", page(`${A}/login`), other);
    expect(sent.map((s) => s.cookie)).toEqual(["", ""]);
    await ask("GET", page(`${A}/`), same);
    expect(sent.at(-1)?.cookie).toBe("sid=new");
  });

  test("別のサイトからの fetch では、保存も送信もしない", async () => {
    const ask = client(host);
    site[`GET ${A}/first`] = { setCookie: ["sid=old"] };
    await ask("GET", page(`${A}/first`), same);
    await ask("POST", asset(`${A}/login`), {
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    });
    await ask("GET", page(`${A}/`), same);
    expect(sent.map((s) => s.cookie)).toEqual(["", "", "", "sid=old"]);
  });
});

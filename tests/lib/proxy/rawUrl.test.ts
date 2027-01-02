/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §プロキシ URL スキーム（パス反映）
// 起動時の登録と、ルートまでの受け渡しは tests/artifact/query.test.mjs で確かめる。
import { NextRequest } from "next/server";
import { GET } from "@/app/browse/[...slug]/route";
import { RAW_URL_HEADER, requestSearch } from "@/lib/proxy/rawUrl";

const PATH = "/browse/https/a.test/p";
const request = (raw?: string) =>
  new NextRequest(`http://localhost${PATH}?rebuilt=`, {
    headers: raw === undefined ? {} : { [RAW_URL_HEADER]: raw },
  });

test.each([
  ["届いた形のクエリ", `${PATH}?q=%93%FA&flag`, "?q=%93%FA&flag"],
  ["2 つめ以降の ?", `${PATH}?u=/x?y`, "?u=/x?y"],
  ["クエリなし", PATH, ""],
  ["# より後ろは除く", `${PATH}?a#?b`, "?a"],
  ["# より後ろの ? は拾わない", `${PATH}#a?b`, ""],
  ["写しが無いとき", undefined, "?rebuilt="],
])("requestSearch: %s", (_, raw, expected) => {
  expect(requestSearch(request(raw))).toBe(expected);
});

test("解錠した後の戻り先でも、届いた形のクエリを保つ", async () => {
  const saved = process.env.PROXY_AUTH_TOKEN;
  process.env.PROXY_AUTH_TOKEN = "token";
  try {
    const res = await GET(request(`${PATH}?q=%93%FA&flag`));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain(`value="${PATH}?q=%93%FA&amp;flag"`);
  } finally {
    if (saved === undefined) delete process.env.PROXY_AUTH_TOKEN;
    else process.env.PROXY_AUTH_TOKEN = saved;
  }
});

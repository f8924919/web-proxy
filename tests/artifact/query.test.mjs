// クエリが、届いた形のまま中継先へ渡ることを確かめる。
// 元の URL は、起動時に登録する処理（src/instrumentation.ts）が写す。Next.js のサーバーを通さないと、
// 登録されることも、ルートに渡る URL が変わることも分からない。
// 方針: docs/testing/policy.md §1.5
// 仕様: docs/spec/features/proxy.md §プロキシ URL スキーム（パス反映）
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  assertFreshBuild,
  request,
  startServer,
  stopServers,
  UPSTREAM,
} from "./server.mjs";

let port;
before(async () => {
  assertFreshBuild();
  port = await startServer({ PROXY_TRUSTED_IP_HEADER: "x-real-ip" });
  // 登録は、起動の表示と並行して行われる。最初の要求が返れば、終わっている。
  await request(port, "/", `127.0.0.1:${port}`);
});
after(stopServers);

let seq = 0;
// 中継先が受けた URL とヘッダーを返す。
async function echo(route, search, method = "GET", headers = {}) {
  const res = await request(
    port,
    `${route}/https/${UPSTREAM}/echo/${++seq}${search}`,
    `127.0.0.1:${port}`,
    { "x-real-ip": `192.0.2.${seq}`, ...headers },
    method
  );
  assert.equal(res.status, 200);
  return JSON.parse(res.body);
}
const searchOf = ({ url }) => /\?.*|$/.exec(url)[0];

const QUERIES = {
  "Shift_JIS の値": "?q=%93%FA%96%7B",
  "EUC-JP の値": "?q=%C6%FC%CB%DC",
  "= のない名前": "?flag&x=1",
  "数字の名前と、並び順": "?b=1&2=x&1=y&a=2",
  離れた同じ名前: "?a=1&b=2&a=3",
  "+ と %20": "?x=a+b&y=a%20b",
  符号化されていない記号: "?a[]=1&u=https://x.example/?y=1;z",
  "不正な %": "?x=%&y=%zz",
  "Next.js が使う名前": "?nxtPslug=1",
  空のクエリ: "?",
};
for (const [name, search] of Object.entries(QUERIES)) {
  test(`${name}が、そのまま届く`, async () => {
    assert.equal(searchOf(await echo("/browse", search)), search);
    assert.equal(searchOf(await echo("/api/proxy", search)), search);
  });
}

test("クエリが無ければ、付けない", async () => {
  assert.equal(searchOf(await echo("/browse", "")), "");
});

test("POST でもそのまま届き、内部のヘッダーは中継先へ渡らない", async () => {
  for (const route of ["/browse", "/api/proxy"]) {
    const { url, headers } = await echo(route, "?flag", "POST");
    assert.equal(searchOf({ url }), "?flag");
    assert.ok(!("x-pxy-raw-url" in headers));
  }
});

test("クライアントが送った内部のヘッダーは使わない", async () => {
  const forged = { "x-pxy-raw-url": "/?forged" };
  assert.equal(
    searchOf(await echo("/browse", "?real", "GET", forged)),
    "?real"
  );
});

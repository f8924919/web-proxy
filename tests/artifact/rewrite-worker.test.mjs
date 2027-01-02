// 本番ビルドで、HTML の処理を別スレッドで行い、上限で打ち切り、次の要求へ復帰することを確かめる。
// Jest は別スレッドの入口を読み込めず、ビルドが入口を成果物に含めるかも分からない。
// 方針: docs/testing/policy.md §1.5
// 仕様: docs/spec/features/proxy.md §HTML の処理時間とメモリの上限
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  assertFreshBuild,
  get,
  startServer,
  stopServers,
  UPSTREAM,
} from "./server.mjs";

let seq = 0;
// ページごとにパスと IP を変え、ループ検出とレート制限に掛からないようにする。
const page = (port, query = "", ip = `192.0.2.${++seq}`) =>
  get(
    port,
    `/browse/https/${UPSTREAM}/p${++seq}${query}`,
    `127.0.0.1:${port}`,
    { "x-real-ip": ip }
  );
const generated = (unit, kb, head = "") =>
  `?${new URLSearchParams({ unit, kb, head })}`;
// 自動昇格の判定が、上限の時間では終わらないページ。
const SLOW = generated("<", 64, "<noscript></noscript>");

async function assertServes(port) {
  const res = await page(port);
  assert.equal(res.status, 200);
  assert.match(res.body, /<title>stub upstream<\/title>/);
  assert.match(res.body, /id="proxy-addressbar"/);
}

let plain;
let promoting;
let lowMemory;
let lowTime;

before(async () => {
  assertFreshBuild();
  const env = { PROXY_TRUSTED_IP_HEADER: "x-real-ip" };
  [plain, promoting, lowMemory, lowTime] = await Promise.all([
    startServer(env),
    startServer({ ...env, PROXY_BROWSER_AUTO_PROMOTE: "true" }),
    startServer({ ...env, PROXY_REWRITE_MEMORY_MB: "48" }),
    startServer({
      ...env,
      PROXY_BROWSER_AUTO_PROMOTE: "true",
      PROXY_REWRITE_TIMEOUT_MS: "200",
    }),
  ]);
});

after(stopServers);

test("同じスレッドで、続けて処理する", async () => {
  for (let i = 0; i < 5; i++) await assertServes(plain);
});

// 大きさを 2 倍にしたときの時間が 4 倍になる処理が戻ると、既定の上限で打ち切られる。
for (const [label, unit, kb] of [
  ["閉じないタグ", "<b>x", 64],
  ["閉じないタグ（同じ種類が直接続く）", "<div>", 512],
  ["閉じないタグ（属性に > を含む）", "<a b='>'>", 512],
  ["開始タグの断片", "<body", 1024],
  ["取り除く要素", "<link rel=preconnect href=x>", 1024],
]) {
  test(`${label}が大量にあるページを、上限の時間内に処理する`, async () => {
    const res = await page(plain, generated(unit, kb));
    assert.equal(res.status, 200);
  });
}

test("時間の上限で打ち切り、その間も、ほかの要求に応答する", async () => {
  const slow = page(promoting, SLOW);
  let done = false;
  void slow.then(() => (done = true));
  let slowest = 0;
  let answered = 0;
  while (!done) {
    const started = performance.now();
    await get(promoting, "/", `127.0.0.1:${promoting}`);
    slowest = Math.max(slowest, performance.now() - started);
    answered++;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const res = await slow;
  assert.equal(res.status, 502);
  assert.match(res.body, /上限を超えた/);
  // 打ち切りまでの約 1.1 秒のあいだ、止まっていないこと。
  assert.ok(answered >= 5, `応答 ${answered} 回`);
  assert.ok(slowest < 800, `最も遅い応答 ${Math.round(slowest)}ms`);
  await assertServes(promoting);
});

test("同時に打ち切られても、スレッドを作り直して処理を続ける", async () => {
  const slow = await Promise.all([
    page(promoting, SLOW),
    page(promoting, SLOW),
    page(promoting, SLOW),
  ]);
  assert.deepEqual(
    slow.map((r) => r.status),
    [502, 502, 502]
  );
  for (let i = 0; i < 3; i++) await assertServes(promoting);
});

test("URL の多いページを続けて処理しても、書き換えは漏れない", async () => {
  const css = "a{b:url(\\68 ttps://m\u00fcnchen.example/a.png)}";
  for (let i = 0; i < 4; i++) {
    const { status, body } = await page(plain, generated(css, 256, "<style>"));
    assert.equal(status, 200);
    assert.match(body, /\/api\/proxy\/https\/xn--mnchen-3ya\.example\//);
    assert.doesNotMatch(body, /ttps:\/\/m\u00fcnchen/);
  }
});

// 途中で打ち切れない処理が残ると、502 を返した後もスレッドが塞がり、次のページが 503 になる。
test("ホストの長い URL を断った後も、スレッドは塞がらない", async () => {
  const query = `${generated("é.", 8, '<a href="//')}&tail=x/">x</a>`;
  const res = await Promise.all([page(plain, query), page(plain, query)]);
  assert.deepEqual(
    res.map((r) => r.status),
    [502, 502]
  );
  assert.match(res[0].body, /上限を超えた/);
  await assertServes(plain);
});

const TAIL = '">x</a><a href="/next">y</a>';
for (const [label, query] of [
  ["ホストの長い", generated("é.", 1024, '<a href="//')],
  [".. の多い", `${generated("/b/..", 1024, '<a href="/LONG')}&long=900000`],
]) {
  test(`${label}、長すぎる URL は置き換え、ページは返す`, async () => {
    const url = `${query}&tail=${encodeURIComponent(TAIL)}`;
    const res = await Promise.all([page(plain, url), page(plain, url)]);
    for (const { status, body } of res) {
      assert.equal(status, 200);
      assert.match(body, /<a href="about:invalid">x</);
      assert.match(body, /href="\/browse\/[^"]+\/next"/);
    }
    await assertServes(plain);
  });
}

test("時間の上限を、環境変数で変えられる", async () => {
  const elapsed = async (port) => {
    await assertServes(port);
    const started = performance.now();
    assert.equal((await page(port, SLOW)).status, 502);
    return performance.now() - started;
  };
  assert.ok((await elapsed(promoting)) >= 1000);
  assert.ok((await elapsed(lowTime)) < 900);
});

// 出力をつなげる 1 回の確保でメモリが尽きると、スレッドではなくプロセスが落ちる。
test("書き換えで増えすぎるページでも、サーバーは動き続ける", async () => {
  const head = `<html><head><base href="https://a.example/LONG/"></head><body>`;
  const res = await page(
    plain,
    `${generated("<a href=x></a>", 175, head)}&long=16000`
  );
  assert.equal(res.status, 502);
  assert.match(res.body, /上限を超えた/);
  await assertServes(plain);
});

test("メモリの上限で落ちても、サーバーは動き続ける", async () => {
  const res = await page(lowMemory, generated("<b>x</b>", 4096));
  assert.equal(res.status, 502);
  assert.match(res.body, /上限を超えた/);
  await assertServes(lowMemory);
});

// 本番ビルド（.next）が返すページの注入スクリプトを、jsdom で実際に動かす。
// 埋め込む関数の参照は、サーバー側の最小化でだけ壊れる（#387）。ソースを読む Jest では
// 分からないので、npm run build の後に npm run test:build で確かめる。
// 方針: docs/testing/policy.md §1.5
// 仕様: docs/spec/features/proxy.md §クライアント側ナビゲーションの横取り ほか
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import http from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM, VirtualConsole } from "jsdom";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// 公開アドレスを直接書き、名前解決を起こさない。応答は upstream-stub.mjs が返す。
const UPSTREAM = "1.1.1.1";
const PAGE = `/browse/https/${UPSTREAM}/`;
const ISOLATION_PARENT = "proxy.localhost";

const children = [];

async function startServer(env) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      new URL("./upstream-stub.mjs", import.meta.url).href,
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      "0",
    ],
    {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        PROXY_BROWSER_MODE: "off",
        STUB_UPSTREAM_HOST: UPSTREAM,
        // 手元の .env.local の値を使わせない（空でも、先に設定した側が優先される）。
        PROXY_AUTH_TOKEN: "",
        PROXY_ISOLATION_ORIGIN: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  children.push(child);
  return new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(
      () => reject(new Error(`起動しない:\n${log}`)),
      30_000
    );
    const onData = (chunk) => {
      log += chunk;
      const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(log)?.[1];
      if (!port || !log.includes("Ready")) return;
      clearTimeout(timer);
      resolve(Number(port));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`next start が終了した（${code}）:\n${log}`));
    });
  });
}

// Host を指定するため、fetch ではなく http を使う。
function get(port, path, host) {
  return new Promise((resolve, reject) => {
    http
      .get(
        { host: "127.0.0.1", port, path, headers: { host }, agent: false },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              location: res.headers.location,
              body,
            })
          );
        }
      )
      .on("error", reject);
  });
}

// ページを jsdom で開く。スクリプトの例外は errors に集める。
// jsdom は遷移を実装しないので、そのエラーだけを navigations に数える。
function open(html, url) {
  const errors = [];
  const fetched = [];
  const navigate = [];
  let navigations = 0;
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => {
    if (/navigation/i.test(e.message)) navigations++;
    else errors.push(e.message);
  });
  const { window } = new JSDOM(html, {
    url,
    runScripts: "dangerously",
    virtualConsole,
    beforeParse(w) {
      w.fetch = (u) => {
        fetched.push(String(u));
        return new Promise(() => {});
      };
      w.navigation = { addEventListener: (_type, fn) => navigate.push(fn) };
    },
  });
  return {
    window,
    document: window.document,
    errors,
    fetched,
    navigate,
    navigations: () => navigations,
  };
}

let plain;
let isolated;
// ビルド時の NEXT_PUBLIC_BASE_PATH（.env.local でも決まる）。サーバーが返す絶対 URL から読む。
let bp;

before(async () => {
  // 古いビルドを見て通るのを防ぐ。
  const buildId = `${ROOT}.next/BUILD_ID`;
  assert.ok(existsSync(buildId), "先に npm run build を実行する");
  const builtAt = statSync(buildId).mtimeMs;
  const newer = readdirSync(`${ROOT}src`, { recursive: true }).filter(
    (f) => statSync(`${ROOT}src/${f}`).mtimeMs > builtAt
  );
  assert.deepEqual(
    newer,
    [],
    "ビルドの後に変更されている。npm run build をやり直す"
  );

  const [p, i] = await Promise.all([
    startServer({}),
    startServer({ PROXY_ISOLATION_ORIGIN: `http://${ISOLATION_PARENT}` }),
  ]);

  const moved = await get(i, PAGE, `home.${ISOLATION_PARENT}`);
  assert.equal(moved.status, 307);
  const url = new URL(moved.location);
  assert.ok(url.pathname.endsWith(PAGE), moved.location);
  bp = url.pathname.slice(0, -PAGE.length);

  // 前段のリバースプロキシが BASE_PATH を剥がした後の要求を送る。
  const [res, res2] = await Promise.all([
    get(p, PAGE, `127.0.0.1:${p}`),
    get(i, PAGE, url.host),
  ]);
  plain = { html: res.body, url: `http://127.0.0.1:${p}${bp}${PAGE}` };
  isolated = { html: res2.body, url: url.href };

  // 差し替えた応答を受け取っていること（案内やエラーのページを見ていないこと）。
  for (const page of [plain, isolated]) {
    assert.match(page.html, /<title>stub upstream<\/title>/);
  }
});

after(() => {
  for (const child of children) child.kill();
});

test("fetch の URL をプロキシ経由にする", () => {
  const p = open(plain.html, plain.url);
  p.window.fetch("/api/items?x=1");
  p.window.fetch("https://cdn.example/a.json");
  assert.deepEqual(p.fetched, [
    `${bp}/api/proxy/https/${UPSTREAM}/api/items?x=1`,
    `${bp}/api/proxy/https/cdn.example/a.json`,
  ]);
  assert.deepEqual(p.errors, []);
});

test("JS で追加した要素の URL をプロキシ経由にする", () => {
  const p = open(plain.html, plain.url);
  const attrs = (tag, name, value) => {
    const el = p.document.createElement(tag);
    el.setAttribute(name, value);
    return el.getAttribute(name);
  };
  assert.equal(
    attrs("img", "src", "/a.png"),
    `${bp}/api/proxy/https/${UPSTREAM}/a.png`
  );
  assert.equal(
    attrs("img", "srcset", "/a.png 1x, https://cdn.example/b.png 2x"),
    `${bp}/api/proxy/https/${UPSTREAM}/a.png 1x, ${bp}/api/proxy/https/cdn.example/b.png 2x`
  );
  assert.equal(
    attrs("iframe", "src", "https://other.example/x"),
    `${bp}/browse/https/other.example/x`
  );
  assert.deepEqual(p.errors, []);
});

test("JS で追加したリンクのクリックを横取りする", () => {
  const p = open(plain.html, plain.url);
  const a = p.document.createElement("a");
  a.href = "https://other.example/next";
  p.document.body.append(a);
  const click = new p.window.MouseEvent("click", {
    bubbles: true,
    cancelable: true,
  });
  a.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.equal(p.navigations(), 1);
  assert.deepEqual(p.errors, []);
});

test("history.pushState の URL をプロキシ経由にする", () => {
  const p = open(plain.html, plain.url);
  p.window.history.pushState(null, "", "/articles/1?p=2");
  assert.equal(
    p.window.location.pathname + p.window.location.search,
    `${bp}/browse/https/${UPSTREAM}/articles/1?p=2`
  );
  assert.deepEqual(p.errors, []);
});

test("Navigation API の、プロキシを外れる遷移を止める", () => {
  const p = open(plain.html, plain.url);
  assert.equal(p.navigate.length, 1);
  let prevented = false;
  p.navigate[0]({
    canIntercept: true,
    cancelable: true,
    destination: { url: new URL("/outside", plain.url).href },
    preventDefault: () => (prevented = true),
  });
  assert.equal(prevented, true);
  assert.deepEqual(p.errors, []);
});

test("GET フォームの送信を横取りする", () => {
  const p = open(plain.html, plain.url);
  const submit = new p.window.Event("submit", {
    bubbles: true,
    cancelable: true,
  });
  p.document.querySelector('form[action*="search"]').dispatchEvent(submit);
  assert.equal(submit.defaultPrevented, true);
  assert.equal(p.navigations(), 1);
  assert.deepEqual(p.errors, []);
});

test("分離モードで、ページの JS が書く Cookie から Domain を除く（#156）", () => {
  const p = open(isolated.html, isolated.url);
  p.document.cookie = `tok=1; domain=${ISOLATION_PARENT}; path=/`;
  assert.equal(p.document.cookie, "tok=1");
  assert.match(
    p.window.location.hostname,
    new RegExp(`^[a-z2-7]{32}\\.${ISOLATION_PARENT}$`)
  );
  assert.deepEqual(p.errors, []);
});

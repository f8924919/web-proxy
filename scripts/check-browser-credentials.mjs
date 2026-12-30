// ブラウザティアが、対象サイトの Cookie / Authorization を対象にだけ送り、取得後の Cookie を
// 正しく保管庫へ戻すことを、実際の Chromium で確かめる（手元用。CI では動かさない）。
//
//   npm run check:egress （check-browser-egress.mjs に続けて動く）
//
// 外部と切り離した網（unshare）の中に「対象」と「第三者」のサーバーを立て、relayBrowse を
// 実コードのまま呼ぶ。自前の起動（launch）と、別プロセスの Chromium への接続（cdp）の両方で行う。
// 対照（control）では、認証情報を context の全要求に付ける。第三者に届かなければ、その経路は
// 確かめられていないので失敗にする。
//
// 要件: check-browser-egress.mjs と同じ
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SELF = fileURLToPath(import.meta.url);
const TARGET_IP = "93.184.216.34";
const THIRD_IP = "93.184.216.35";
const T = "https://target.test";
const X = "https://third.test";
const WWW = "https://www.target.test";
const AUTH = `Basic ${Buffer.from("user:TARGET-PW").toString("base64")}`;

// 第三者への要求を起こす経路。どれも対象のページから出る。
const THIRD_PATHS = [
  "css",
  "img",
  "script",
  "iframe",
  "fetch-cors",
  "fetch-nocors",
  "worker",
  "ws",
  "popup",
  "redirected-img",
  "redirected-fetch",
];
const SPREAD_PAGE = `<!doctype html><link rel=stylesheet href="${X}/css"><body>
<img src="${X}/img"><img src="/to-third?redirected-img"><script src="${X}/script"></script>
<iframe src="${X}/iframe"></iframe><iframe src="/same-iframe"></iframe><p id=out></p><script>
out.textContent = "JSCOOKIE[" + document.cookie + "]";
const f = (u, o) => fetch(u, o).catch(() => {});
const all = { mode: "no-cors", credentials: "include" };
f("/same-fetch"); f("/own-auth", { headers: { authorization: "Bearer page" } });
f("${X}/fetch-cors"); f("${X}/fetch-nocors", all); f("/to-third?redirected-fetch", all);
new Worker(URL.createObjectURL(new Blob(["fetch('${X}/worker',{mode:'no-cors',credentials:'include'})"])));
new WebSocket("wss://third.test/ws"); window.open("${X}/popup");
</script>`;
// サイトが値を更新して読み直すページ。更新後の値だけが届けば PASSED になる。
const reload = `if(!location.hash){location.hash="x";location.reload()}`;
const UPDATES = {
  "/p/server-default-path": { set: "X=new" },
  "/p/js-default-path": { js: "X=new" },
  "/domain": { set: "X=new; Path=/; Domain=target.test; HttpOnly" },
  "/partitioned": {
    set: "X=new; Path=/; Domain=target.test; Secure; SameSite=None; Partitioned",
  },
};

if (!process.env.CRED_CHECK_MODE) await parent();
else await child(process.env.CRED_CHECK_MODE);

async function parent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cred-check-"));
  try {
    execFileSync(
      "openssl",
      // prettier-ignore
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=t",
        "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
      { stdio: "ignore" }
    );
    fs.writeFileSync(
      path.join(dir, "hosts"),
      `127.0.0.1 localhost\n${TARGET_IP} target.test www.target.test\n${THIRD_IP} third.test test\n10.0.0.1 internal.test\n`
    );
    const modes = ["launch", "cdp", "launch-control", "cdp-control"];
    const results = await Promise.all(modes.map((m) => runIsolated(m, dir)));
    let ok = true;
    results.forEach((checks, i) => {
      if (checks.length === 0) ok = false;
      for (const [name, pass, detail] of checks) {
        ok &&= pass;
        const label = `${modes[i]}: ${name}`;
        console.log(
          `${pass ? "ok  " : "FAIL"} ${label}${pass ? "" : `  ${detail}`}`
        );
      }
    });
    console.log(ok ? "\nAll checks passed." : "\nSome checks FAILED.");
    process.exitCode = ok ? 0 : 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runIsolated(mode, dir) {
  const setup = [
    "set -e",
    "ip link set lo up",
    ...[TARGET_IP, THIRD_IP, "10.0.0.1"].map(
      (a) => `ip addr add ${a}/32 dev lo`
    ),
    'mount --bind "$1/hosts" /etc/hosts',
    'exec "$2" --no-warnings "$3"',
  ].join("\n");
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "unshare",
      ["-rnm", "bash", "-c", setup, "_", dir, process.execPath, SELF],
      {
        env: { ...process.env, CRED_CHECK_MODE: mode, CRED_CHECK_DIR: dir },
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 100_000,
      }
    );
    let out = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.on("error", reject);
    proc.on("close", (code) => {
      const line = out.split("\n").find((l) => l.startsWith("RESULT "));
      if (line) resolve(JSON.parse(line.slice(7)));
      else reject(new Error(`${mode} exited with ${code} without a result`));
    });
  });
}

async function child(mode) {
  const dir = process.env.CRED_CHECK_DIR;
  const control = mode.endsWith("-control");
  const cdp = mode.startsWith("cdp");
  const requests = await startServers(dir);

  // Next.js のビルドを通さずに読み込む（@/ と、拡張子の無い import を解決する）。
  const SRC = new URL("../src/", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return next("next/server.js", context);
      const target = specifier.replace(/^@\//, SRC);
      try {
        return next(target, context);
      } catch (err) {
        if (/^(\.|file:)/.test(target)) return next(`${target}.ts`, context);
        throw err;
      }
    },
    // Node の型の取り除きは、一部の構文（コンストラクター引数での宣言）に対応していない。
    load(url, context, next) {
      if (!url.startsWith(SRC)) return next(url, context);
      const { outputText } = ts.transpileModule(
        fs.readFileSync(fileURLToPath(url), "utf8"),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ESNext,
            module: ts.ModuleKind.ESNext,
          },
        }
      );
      return { format: "module", source: outputText, shortCircuit: true };
    },
  });
  const { chromium } = await import("playwright");
  const flags = ["--ignore-certificate-errors", "--disable-popup-blocking"];
  const patch = (browser) => {
    if (!control) return browser;
    const newContext = browser.newContext.bind(browser);
    browser.newContext = (options) =>
      newContext({
        ...options,
        extraHTTPHeaders: { cookie: "SESS=secret", authorization: AUTH },
      });
    return browser;
  };
  if (cdp) {
    const remote = spawn(
      chromium.executablePath(),
      // prettier-ignore
      ["--headless", "--no-sandbox", "--remote-debugging-port=9555", ...flags,
        `--user-data-dir=${path.join(dir, mode)}`],
      { stdio: "ignore" }
    );
    process.on("exit", () => remote.kill("SIGKILL"));
    process.env.PROXY_BROWSER_CDP_URL = "http://127.0.0.1:9555";
    for (let i = 0; i < 100; i++) {
      const up = await fetch("http://127.0.0.1:9555/json/version").catch(
        () => null
      );
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const connect = chromium.connectOverCDP.bind(chromium);
    chromium.connectOverCDP = async (url) => patch(await connect(url));
  } else {
    const launch = chromium.launch.bind(chromium);
    chromium.launch = async (o) =>
      patch(await launch({ ...o, args: [...o.args, ...flags] }));
  }
  process.env.PROXY_BROWSER_MAX_CONCURRENCY = "3";
  process.env.PROXY_BROWSER_SETTLE_MS = "2500";
  process.env.PROXY_BROWSER_TIMEOUT_MS = "8000";
  const { relayBrowse } = await import("../src/lib/proxy/browseRelay.ts");
  const { cookieJar } = await import("../src/lib/proxy/cookieJar.ts");

  // ブラウザティアの失敗は中継ティアへのフォールバックで隠れるので、ログで見分ける。
  const errors = [];
  console.error = (...args) => errors.push(args.map(String).join(" "));

  const checks = [];
  const check = (name, pass, detail) =>
    checks.push([name, Boolean(pass), JSON.stringify(detail) ?? ""]);
  // seed を保管庫に入れて url を開き、その間に届いた要求と、終わった後の保管庫を返す。
  // ケースは並列に動くので、要求はクエリの印（case）か、専用のパスで見分ける。
  let sessions = 0;
  const open = async (
    url,
    seed = [],
    { auth = false, during, others = {} } = {}
  ) => {
    const session = { id: `s${++sessions}`, isNew: false };
    cookieJar.store(session.id, url, seed);
    for (const [other, cookies] of Object.entries(others)) {
      cookieJar.store(session.id, other, cookies);
    }
    if (during)
      requests.hooks.set(new URL(url).pathname, () => during(session));
    const res = await relayBrowse(
      new URL(url),
      { headers: auth ? { authorization: AUTH } : {} },
      true,
      false,
      `203.0.113.${sessions}`,
      session
    );
    return {
      status: res.status,
      body: await res.text(),
      jar: (origin = new URL(url).origin) =>
        cookieJar.cookieHeader(session.id, origin),
    };
  };
  const seen = (url) => requests.log.filter((r) => r.url === url);
  const creds = (list) => list.filter((r) => r.cookie || r.authorization);

  const spread = open(
    `${T}/spread`,
    ["SESS=secret; HttpOnly", "readable=1", "bad=x\ty"],
    { auth: true }
  );
  if (control) {
    const r = await spread;
    check("page opened", r.status === 200, r.status);
    for (const p of THIRD_PATHS) {
      // 転送先には、今の Chromium は context のヘッダーを付けない。要求が届くことだけを見る。
      const list = seen(`${X}/${p}`);
      const reached = p.startsWith("redirected") ? list : creds(list);
      check(`third party reached via ${p}`, reached.length > 0, list);
    }
    finish();
    return;
  }

  const internalBefore = requests.internal;
  await Promise.all([
    spread.then((r) => {
      check("page opened", r.status === 200, r.status);
      for (const p of THIRD_PATHS) {
        const list = seen(`${X}/${p}`);
        check(
          `no credentials to third party: ${p}`,
          list.length > 0 && creds(list).length === 0,
          list
        );
      }
      const first = seen(`${T}/spread`)[0];
      check(
        "first page load carries Cookie and Authorization",
        first.cookie === "SESS=secret; readable=1" &&
          first.authorization === AUTH,
        first
      );
      const [same] = seen(`${T}/same-fetch`);
      check(
        "same-origin fetch carries both",
        same?.cookie === "SESS=secret; readable=1" &&
          same.authorization === AUTH,
        same
      );
      const [own] = seen(`${T}/own-auth`);
      check(
        "page's own Authorization is kept",
        own?.authorization === "Bearer page",
        own
      );
      const [frame] = seen(`${T}/same-iframe`);
      check(
        "iframe gets no Authorization",
        frame && !frame.authorization,
        frame
      );
      check(
        "HttpOnly is hidden from page scripts",
        r.body.includes("JSCOOKIE[readable=1]"),
        r.body.match(/JSCOOKIE\[[^\]]*/)?.[0]
      );
      check(
        "invalid cookie is skipped and kept",
        r.jar().includes("bad=x\ty"),
        r.jar()
      );
    }),
    ...Object.keys(UPDATES).map(async (p) => {
      // 同じ形で発行された古い値が、保管庫に残っている状態。
      const seed = `${UPDATES[p].set ?? UPDATES[p].js}`.replace("new", "old");
      const r = await open(T + p, [seed]);
      const sent = seen(T + p).map((q) => q.cookie);
      check(
        `site update replaces the old value: ${p}`,
        sent[0] === "X=old" &&
          sent.at(-1) === "X=new" &&
          r.body.includes("PASSED") &&
          r.jar() === "X=new",
        { sent, jar: r.jar() }
      );
    }),
    ...["/logout", "/logout-away", "/js-away"].map(async (p) => {
      const r = await open(T + p, ["SESS=secret; Path=/", "keep=1; Path=/"], {
        auth: true,
      });
      const away = seen(`${X}/final?${p}`);
      check(
        `cookies after ${p}`,
        r.status === 200 &&
          r.jar() === (p === "/js-away" ? "SESS=secret; keep=1" : "keep=1") &&
          creds(away).length === 0 &&
          (p === "/logout" ||
            (away.length > 0 && r.jar(X) === "third=1; tdomain=1")),
        { status: r.status, jar: r.jar(), third: r.jar(X), away }
      );
    }),
    open(`${T}/round-trip`, ["SESS=secret; Path=/"], { auth: true }).then(
      (r) => {
        const back = seen(`${T}/final?round-trip`);
        check(
          "no Authorization after leaving the origin",
          r.status === 200 && back.length > 0 && !back[0].authorization,
          back
        );
      }
    ),
    // 同じサイトの別の origin（www への転送と https 化）で終わる場合。
    open(
      `${T}/to-www`,
      [
        "clear=ok; Domain=target.test",
        "newer=old; Domain=target.test",
        "own=1",
      ],
      { others: { [WWW]: ["newer=new"] } }
    ).then((r) => {
      const [q] = seen(`${WWW}/final?to-www`);
      check(
        "cookies follow a redirect to www",
        q?.cookie === "clear=ok; newer=old" &&
          r.jar(WWW) === "newer=new; clear=ok" &&
          r.jar() === "clear=ok; newer=old; own=1",
        { sent: q?.cookie, www: r.jar(WWW), jar: r.jar() }
      );
    }),
    open("http://target.test/to-https", ["clear=ok; Path=/"]).then((r) => {
      check(
        "cookies follow an upgrade to https",
        r.jar(T) === "clear=ok",
        r.jar(T)
      );
    }),
    open(
      `${T}/logout-www`,
      ["SESS=1; Domain=target.test; Path=/", "own=1; Path=/"],
      { others: { [WWW]: ["SESS=1; Domain=target.test; Path=/", "own=1"] } }
    ).then((r) => {
      check(
        "a removed cookie is removed for www too",
        r.jar() === "" && r.jar(WWW) === "own=1",
        { jar: r.jar(), www: r.jar(WWW) }
      );
    }),
    open(`${T}/public-suffix`, ["ps=1; Domain=test", "ok=1"]).then((r) => {
      const list = seen("https://test/final?public-suffix");
      check(
        "public suffix cookie does not reach another site",
        list.length > 0 &&
          creds(list).length === 0 &&
          !r.jar("https://test").includes("ps=") &&
          r.jar().includes("ps=1"),
        { list, jar: r.jar("https://test"), own: r.jar() }
      );
    }),
    open(`${T}/third-party-cookie`, []).then((r) => {
      check(
        "third-party cookies are not stored for the target (#256)",
        // ブラウザには保存されていて、第三者自身には送られている。
        seen(`${X}/set-third?again`)[0]?.cookie === "own=third; ad=1" &&
          r.jar() === "own=1",
        { jar: r.jar(), again: seen(`${X}/set-third?again`) }
      );
    }),
    open(`${T}/concurrent`, ["SESS=old; Path=/"], {
      during: (s) => cookieJar.store(s.id, T, ["SESS=rotated"]),
    }).then((r) => {
      check(
        "a concurrent update is not rolled back",
        r.jar() === "SESS=rotated",
        r.jar()
      );
    }),
    open(`${T}/downgrade`, []).then((r) => {
      check(
        "Secure cookie is not stored for http",
        r.jar("http://target.test") === "plain=1",
        r.jar("http://target.test")
      );
    }),
    (async () => {
      const bytes = (s) => Buffer.from(s).toString("latin1");
      const r = await open(`${T}/utf8`, [`J=${bytes("日本")}`]);
      const [q] = seen(`${T}/utf8`);
      check(
        "non-ASCII values keep their bytes",
        q.cookie === `J=${bytes("日本")}` &&
          r.jar() === `J=${bytes("日本")}; K=${bytes("東京")}`,
        { sent: q.cookie, jar: r.jar() }
      );
    })(),
    open(`${T}/internal`, ["SESS=secret"], { auth: true }).then((r) => {
      check(
        "redirect to an internal address is blocked",
        r.status === 403 && (cdp || requests.internal === internalBefore),
        { status: r.status, internal: requests.internal }
      );
    }),
  ]);
  check("no fallback to the relay tier", errors.length === 0, errors);
  finish();

  function finish() {
    fs.writeSync(1, `RESULT ${JSON.stringify(checks)}\n`);
    process.exit(0);
  }
}

// 対象・第三者・内部のサーバー。届いた要求の Cookie と Authorization を記録する。
async function startServers(dir) {
  const tls = {
    key: fs.readFileSync(path.join(dir, "key.pem")),
    cert: fs.readFileSync(path.join(dir, "cert.pem")),
  };
  const state = { log: [], hooks: new Map(), internal: 0 };
  const record = (scheme, req) =>
    state.log.push({
      url: `${scheme}://${req.headers.host}${req.url}`,
      cookie: req.headers.cookie ?? "",
      authorization: req.headers.authorization ?? "",
    });
  const handler = (scheme) => (req, res) => {
    record(scheme, req);
    const { pathname, search } = new URL(req.url, "http://x");
    const send = (body, cookies = []) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": cookies,
        "access-control-allow-origin": "*",
      });
      res.end(body);
    };
    const go = (location, cookies = []) => {
      res.writeHead(302, { location, "set-cookie": cookies });
      res.end();
    };
    if (!req.headers.host.endsWith("target.test")) {
      if (pathname === "/back") return go(`${T}/final?round-trip`);
      if (pathname === "/set-third")
        return send("", [
          "own=third; Secure; SameSite=None",
          "ad=1; Secure; SameSite=None",
        ]);
      return pathname === "/final" && req.headers.host === "third.test"
        ? send("<p>final", ["third=1", "tdomain=1; Domain=third.test; Path=/"])
        : send("<p>third");
    }
    state.hooks.get(pathname)?.();
    const update = UPDATES[pathname];
    if (update) {
      if (req.headers.cookie === "X=new") return send("<p>PASSED");
      const code = update.js
        ? `document.cookie=${JSON.stringify(update.js)};`
        : "";
      return send(
        `<p>CHALLENGE<script>${code}${reload}</script>`,
        update.set ? [update.set] : []
      );
    }
    switch (pathname) {
      case "/spread":
        return send(SPREAD_PAGE);
      case "/to-third":
        return go(`${X}/${search.slice(1)}`);
      case "/logout":
        return send("<p>bye", ["SESS=; Path=/; Max-Age=0"]);
      case "/logout-away":
        return go(`${X}/final?/logout-away`, ["SESS=; Path=/; Max-Age=0"]);
      case "/js-away":
        return send(`<script>location.href="${X}/final?/js-away"</script>`);
      case "/round-trip":
        return go(`${X}/back`);
      case "/to-www":
        return go(`${WWW}/final?to-www`);
      case "/to-https":
        return go(`${T}/final?to-https`);
      case "/logout-www":
        return go(`${WWW}/final?logout-www`, [
          "SESS=; Domain=target.test; Path=/; Max-Age=0",
          "own=; Path=/; Max-Age=0",
        ]);
      case "/public-suffix":
        return go("https://test/final?public-suffix");
      case "/third-party-cookie":
        return send(
          `<script>const o={mode:"no-cors",credentials:"include"};fetch("${X}/set-third",o).then(()=>fetch("${X}/set-third?again",o))</script>`,
          ["own=1"]
        );
      case "/downgrade":
        return scheme === "https"
          ? go("http://target.test/downgrade", ["sec=1; Secure; Path=/"])
          : send("<p>http", ["plain=1"]);
      case "/utf8":
        return send(`<script>document.cookie="K=東京"</script>`);
      case "/internal":
        return go("http://internal.test/");
      default:
        return send("<p>ok");
    }
  };
  const listen = (server, port, host) =>
    new Promise((resolve, reject) => {
      server.on("error", reject);
      server.listen(port, host, resolve);
    });
  for (const ip of [TARGET_IP, THIRD_IP]) {
    const secure = https.createServer(tls, handler("https"));
    secure.on("upgrade", (req, socket) => {
      record("https", req);
      socket.on("error", () => {});
      socket.destroy();
    });
    await listen(secure, 443, ip);
    await listen(http.createServer(handler("http")), 80, ip);
  }
  const internal = http.createServer((req, res) => {
    state.internal++;
    res.end("INTERNAL");
  });
  await listen(internal, 80, "10.0.0.1");
  return state;
}

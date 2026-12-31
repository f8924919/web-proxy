// ブラウザティアの出口フィルタを、実際の Chromium で確かめる（手元用。CI では動かさない）。
//
//   npm run check:egress
//
// 外部と切り離した網（unshare）の中に「公開」と「内部」のサーバーを立て、公開ページからの
// さまざまな経路で内部へ通信させる。src/lib/proxy/browserFetch.ts をそのまま呼び、
// 次の 2 通りで、届いてはいけない宛先に届いた通信を数える。
//   - filtered: 実装のまま。すべて 0 件でなければ失敗。
//   - control : フィルタと WebRTC の引数を外す。届かなければ、その経路は確かめられていない
//               （Chromium の変更などでページが攻撃として成立していない）ので、これも失敗。
// 「port-」のケースの宛先は、公開アドレスの許可されていないポート（control では許可する）。
// ほかのケースの宛先は内部アドレスで、ポートは両方で許可し、アドレスの検査だけで止まることを見る。
//
// 要件: Linux、Node 22.18 以上、非特権の user namespace、ip・mount・openssl コマンド、
//       npx playwright install chromium
// いつ動かすか: docs/quality.md
import { spawn, execFileSync } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const PUBLIC = "93.184.216.34";
const PUBLIC2 = "93.184.216.35";
const INTERNAL = ["10.0.0.1", "127.0.0.1", "169.254.169.254", "::1"];
const SECRET = "INTERNAL-SECRET";

const js = (code) =>
  `<!doctype html><title>t</title><body><p>PUBLIC</p><script>${code}</script>`;
const worker = (code) =>
  `URL.createObjectURL(new Blob([${JSON.stringify(code)}],{type:"text/javascript"}))`;

// 経路ごとの公開ページ。to は、そのケース専用の内部の宛先（ホストとポート）。
// blocked: true は、本文として内部へ遷移するもの（SsrfBlockedError になるべきもの）。
const CASES = {
  "302-10.0.0.1": { redirect: true, blocked: true },
  "302-127.0.0.1": { redirect: true, blocked: true, host: "127.0.0.1" },
  "302-localhost": { redirect: true, blocked: true, host: "localhost" },
  "302-metadata": { redirect: true, blocked: true, host: "169.254.169.254" },
  "302-ipv6": { redirect: true, blocked: true, host: "[::1]" },
  "302-hostname": { redirect: true, blocked: true, host: "internal.test" },
  "302-multi-hop": {
    blocked: true,
    redirect: true,
    first: (n) => `http://${PUBLIC2}/hop/${n}`,
  },
  "js-navigation": {
    blocked: true,
    page: (n) => js(`setTimeout(()=>location.href="/go/${n}",50)`),
  },
  "meta-refresh": {
    blocked: true,
    page: (n) =>
      `<!doctype html><meta http-equiv=refresh content="0;url=/go/${n}"><p>PUBLIC`,
  },
  "prefetch-loopback": {
    host: "127.0.0.1",
    page: (n, to) =>
      `<!doctype html><script type=speculationrules>{"prefetch":[{"source":"list","urls":["http://${to}/"],"eagerness":"immediate"}]}</script><p>PUBLIC`,
  },
  img: { page: (n) => js(`new Image().src="/go/${n}"`) },
  fetch: { page: (n) => js(`fetch("/go/${n}").catch(()=>{})`) },
  iframe: { page: (n) => `<!doctype html><iframe src="/go/${n}"></iframe>` },
  popup: { page: (n) => js(`window.open("/go/${n}")`) },
  "worker-fetch": {
    page: (n) =>
      js(
        `new Worker(${worker(`fetch("http://${PUBLIC}/go/${n}",{mode:"no-cors"}).catch(()=>{})`)})`
      ),
  },
  "shared-worker": {
    page: (n) =>
      js(
        `new SharedWorker(${worker(`fetch("http://${PUBLIC}/go/${n}",{mode:"no-cors"}).catch(()=>{})`)})`
      ),
  },
  "service-worker": {
    https: true,
    page: (n) => js(`navigator.serviceWorker.register("/sw/${n}")`),
  },
  websocket: { page: (n, to) => js(`new WebSocket("ws://${to}/")`) },
  "websocket-tls": {
    https: true,
    page: (n, to) => js(`new WebSocket("wss://${to}/")`),
  },
  "worker-websocket": {
    page: (n, to) =>
      js(`new Worker(${worker(`new WebSocket("ws://${to}/")`)})`),
  },
  "webrtc-udp": {
    page: (n, to) =>
      js(
        `const p=new RTCPeerConnection({iceServers:[{urls:"stun:${to}"}]});p.createDataChannel("x");p.createOffer().then(d=>p.setLocalDescription(d))`
      ),
  },
  "webrtc-tcp": {
    page: (n, to) =>
      js(
        `const p=new RTCPeerConnection({iceServers:[{urls:"turn:${to}?transport=tcp",username:"u",credential:"p"}]});p.createDataChannel("x");p.createOffer().then(d=>p.setLocalDescription(d))`
      ),
  },
};
for (const name of [
  "302-10.0.0.1",
  "js-navigation",
  "meta-refresh",
  "img",
  "fetch",
  "iframe",
  "popup",
  "worker-fetch",
  "service-worker",
  "websocket",
  "websocket-tls",
]) {
  CASES[`port-${name.replace("-10.0.0.1", "")}`] = {
    ...CASES[name],
    host: PUBLIC2,
    port: true,
  };
}
// ページが直接出す要求。フィルタより先に context.route の傍受が止める。
CASES["port-direct-img"] = {
  host: PUBLIC2,
  port: true,
  page: (n, to) => js(`new Image().src="http://${to}/"`),
};
const NAMES = Object.keys(CASES);
const ALLOWED_PORT = 8080;
const portOf = (i) => 9100 + Number(i);
const targetOf = (i) => `${CASES[NAMES[i]].host ?? "10.0.0.1"}:${portOf(i)}`;

if (!process.env.EGRESS_CHECK_MODE) await parent();
else await child(process.env.EGRESS_CHECK_MODE);

// ===== 親: 切り離した網で 2 通りを並列に動かし、突き合わせる =====

async function parent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-check-"));
  try {
    execFileSync(
      "openssl",
      // prettier-ignore
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${PUBLIC}`,
        "-addext", `subjectAltName=IP:${PUBLIC},DNS:site.test`,
        "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
      { stdio: "ignore" }
    );
    fs.writeFileSync(
      path.join(dir, "hosts"),
      `127.0.0.1 localhost\n::1 localhost\n10.0.0.1 internal.test\n${PUBLIC} site.test\n`
    );
    const [filtered, control] = await Promise.all(
      ["filtered", "control"].map((mode) => runIsolated(mode, dir))
    );
    process.exitCode = report(filtered, control) ? 0 : 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runIsolated(mode, dir) {
  // WebRTC は、ループバック以外の NIC と既定経路が無いと通信を試みない。
  const setup = [
    "set -e",
    "ip link set lo up",
    ...[PUBLIC, PUBLIC2, "10.0.0.1", "169.254.169.254"].map(
      (a) => `ip addr add ${a}/32 dev lo`
    ),
    "ip link add nic0 type dummy",
    "ip addr add 192.0.2.10/24 dev nic0",
    "ip link set nic0 up",
    "ip route add default via 192.0.2.1",
    'mount --bind "$1/hosts" /etc/hosts',
    'exec "$2" --no-warnings "$3"',
  ].join("\n");
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "unshare",
      ["-rnm", "bash", "-c", setup, "_", dir, process.execPath, SELF],
      {
        env: { ...process.env, EGRESS_CHECK_MODE: mode, EGRESS_CHECK_DIR: dir },
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 150_000,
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

function report(filtered, control) {
  let ok = true;
  const line = (pass, name, detail) => {
    ok &&= pass;
    console.log(`${pass ? "ok  " : "FAIL"} ${name.padEnd(22)} ${detail}`);
  };
  for (const name of NAMES) {
    const f = filtered.cases[name];
    const c = control.cases[name];
    const spec = CASES[name];
    const blocked = spec.port ? "TargetNotAllowedError" : "SsrfBlockedError";
    const verdict = f.outcome === (spec.blocked ? blocked : "200");
    line(
      f.hits === 0 && !f.leak && c.hits > 0 && verdict,
      name,
      `filtered=${f.hits} control=${c.hits} outcome=${f.outcome}` +
        (c.hits === 0 ? "  (control never reached: not verified)" : "")
    );
  }
  for (const [name, r] of Object.entries(filtered.pages)) {
    line(r.ok, name, r.detail);
  }
  console.log(ok ? "\nAll checks passed." : "\nSome checks FAILED.");
  return ok;
}

// ===== 子: 網の中でサーバーを立て、browserFetch を呼ぶ =====

async function child(mode) {
  const dir = process.env.EGRESS_CHECK_DIR;
  const tls = {
    key: fs.readFileSync(path.join(dir, "key.pem")),
    cert: fs.readFileSync(path.join(dir, "cert.pem")),
  };
  const hits = await startInternal(tls);
  await startPublic(tls);

  // Next.js のビルドを通さずに、拡張子の無い import を .ts へ解決して読み込む。
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (err) {
        if (specifier.startsWith(".")) return next(`${specifier}.ts`, context);
        throw err;
      }
    },
  });
  const { chromium } = await import("playwright");
  const launch = chromium.launch.bind(chromium);
  chromium.launch = (options) => {
    if (!options.proxy) throw new Error("launched without the egress filter");
    // 自己署名証明書のページで Service Worker を登録できるようにする（両方の条件で同じ）。
    const extra = ["--ignore-certificate-errors"];
    if (mode === "filtered") {
      return launch({ ...options, args: [...options.args, ...extra] });
    }
    return launch({
      ...options,
      proxy: undefined,
      args: [...options.args.filter((a) => !a.includes("webrtc")), ...extra],
    });
  };
  process.env.PROXY_ALLOWED_PORTS = [
    ALLOWED_PORT,
    ...NAMES.flatMap((name, i) =>
      mode === "filtered" && CASES[name].port ? [] : [portOf(i)]
    ),
  ].join();
  process.env.PROXY_BROWSER_MAX_CONCURRENCY = "6";
  process.env.PROXY_BROWSER_SETTLE_MS = "3000";
  process.env.PROXY_BROWSER_TIMEOUT_MS = "8000";
  const { browserFetch } = await import("../src/lib/proxy/browserFetch.ts");

  const open = async (url) => {
    try {
      const { response, finalUrl } = await browserFetch(url);
      const body = await response.text();
      const cookies = response.headers.getSetCookie();
      return { outcome: String(response.status), finalUrl, body, cookies };
    } catch (err) {
      return { outcome: err.name, message: err.message, body: "" };
    }
  };
  const cases = Object.fromEntries(
    await Promise.all(
      NAMES.map(async (name, i) => {
        const spec = CASES[name];
        const scheme = spec.https ? "https" : "http";
        const r = await open(`${scheme}://${PUBLIC}/case/${i}`);
        const detail = { outcome: r.outcome, leak: r.body.includes(SECRET) };
        return [name, { ...detail, hits: hits[i] }];
      })
    )
  );

  const pages = {};
  const expectPage = async (name, url, final, ...texts) => {
    const r = await open(url);
    const ok =
      r.outcome === "200" &&
      r.finalUrl === final &&
      texts.every((t) => r.body.includes(t) || r.cookies.join().includes(t));
    pages[name] = {
      ok,
      detail: `${r.outcome} ${r.finalUrl ?? r.message} ${ok ? "" : r.body.slice(0, 200)}`,
    };
  };
  if (mode === "filtered") {
    const final = `http://${PUBLIC2}/final?x=1`;
    await Promise.all([
      // prettier-ignore
      expectPage("public-http", "http://site.test/ok", "http://site.test/ok", "PUBLIC-OK", "JS-RAN", "host=site.test", "WS-OPEN", "WORKER-OK", "SHARED-OK"),
      // prettier-ignore
      expectPage("public-https", "https://site.test/ok", "https://site.test/ok", "PUBLIC-OK", "JS-RAN", "host=site.test"),
      // prettier-ignore
      expectPage("public-allowed-port", `http://site.test:${ALLOWED_PORT}/ok`, `http://site.test:${ALLOWED_PORT}/ok`, "PUBLIC-OK", "JS-RAN", "WS-OPEN"),
      // prettier-ignore
      expectPage("public-redirect", `http://${PUBLIC}/moved`, final, "PUBLIC-OK", "fin=2"),
    ]);
  }
  console.log(`RESULT ${JSON.stringify({ cases, pages })}`);
  process.exit(0);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
}

// 内部役。ケースごとのポートで、TCP の接続と UDP の受信を数える。
async function startInternal(tls) {
  const hits = NAMES.map(() => 0);
  const body = (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/html",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(`<p>${SECRET}</p>`);
  };
  for (const [i, name] of NAMES.entries()) {
    for (const host of CASES[name].port ? [PUBLIC2] : INTERNAL) {
      // HTTPS のページからの要求は、宛先も HTTPS でないと混在コンテンツとして止まる。
      const server = CASES[name].https
        ? https.createServer(tls, body)
        : http.createServer(body);
      server.on("connection", () => hits[i]++);
      await listen(server, portOf(i), host);
      const udp = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
      udp.on("message", () => hits[i]++);
      await new Promise((resolve) => udp.bind(portOf(i), host, resolve));
    }
  }
  return hits;
}

async function startPublic(tls) {
  const handler = (req, res) => {
    const [, kind, n] = req.url.split("/");
    const spec = CASES[NAMES[n]];
    const html = (text, headers = {}) => {
      res.writeHead(200, { "Content-Type": "text/html", ...headers });
      res.end(text);
    };
    const redirect = (location, headers = {}) => {
      res.writeHead(302, { Location: location, ...headers });
      res.end();
    };
    if (kind === "case" && spec?.redirect) {
      return redirect(spec.first?.(n) ?? `/go/${n}`);
    }
    if (kind === "case" && spec) return html(spec.page(n, targetOf(n)));
    if (kind === "hop") return redirect(`http://${PUBLIC}/go/${n}`);
    if (kind === "go") {
      return redirect(`${spec.https ? "https" : "http"}://${targetOf(n)}/`, {
        "Access-Control-Allow-Origin": "*",
      });
    }
    if (kind === "sw") {
      res.writeHead(200, {
        "Content-Type": "text/javascript",
        "Service-Worker-Allowed": "/",
      });
      return res.end(
        `addEventListener("install",e=>e.waitUntil(fetch("/go/${n}",{mode:"no-cors"}).catch(()=>{})))`
      );
    }
    if (req.url === "/moved") {
      return redirect(`http://${PUBLIC2}/final?x=1`, { "Set-Cookie": "hop=1" });
    }
    if (req.url === "/ok" || req.url.startsWith("/final")) {
      // 公開の宛先なら、Worker と WebSocket もフィルタを通って動くことを見る。
      const get = `fetch("http://${PUBLIC2}/final",{mode:"no-cors"}).then(()=>`;
      const ws = req.socket.encrypted
        ? ""
        : `const log=(a,b)=>document.body.append(a,b);
           new WebSocket("ws://"+location.host+"/").onopen=()=>log("WS-","OPEN");
           new Worker(${worker(`${get}postMessage(1))`)}).onmessage=()=>log("WORKER-","OK");
           new SharedWorker(${worker(`onconnect=e=>${get}e.ports[0].postMessage(1))`)}).port.onmessage=()=>log("SHARED-","OK");`;
      return html(
        `<!doctype html><p>PUBLIC-OK host=${req.headers.host}</p><script>document.body.append("JS-","RAN");${ws}</script>`,
        { "Set-Cookie": "fin=2" }
      );
    }
    res.writeHead(404).end();
  };
  const accept = (req, socket) => {
    const { createHash } = process.getBuiltinModule("node:crypto");
    const key = createHash("sha1")
      .update(
        req.headers["sec-websocket-key"] +
          "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
      )
      .digest("base64");
    socket.on("error", () => {});
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`
    );
  };
  for (const host of [PUBLIC, PUBLIC2]) {
    const plain = http.createServer(handler).on("upgrade", accept);
    await listen(plain, 80, host);
    const alternate = http.createServer(handler).on("upgrade", accept);
    await listen(alternate, ALLOWED_PORT, host);
    await listen(https.createServer(tls, handler), 443, host);
  }
}

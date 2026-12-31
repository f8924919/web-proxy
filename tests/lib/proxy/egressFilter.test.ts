/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §SSRF（不弱化）
// テスト方針: docs/testing/policy.md §1.4
//
// 出口フィルタに生の HTTP / CONNECT を送り、接続するか・どこへ接続するかを確かめる。
// 外部のネットワークへは出ない。名前解決は下の表に限り、公開アドレスへの接続は、宛先を記録して
// からテスト内の 127.0.0.1 のサーバーへ付け替える。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";

const HOSTS: Record<string, string[]> = {
  "public.test": ["93.184.216.34"],
  "v6.test": ["2606:4700:4700::1111"],
  "internal.test": ["10.0.0.1"],
  "dual.test": ["93.184.216.34", "::1"],
};
const lookups: string[] = [];
let lookupGate: Promise<void> | null = null;

jest.mock("dns/promises", () => {
  const lookup = async (hostname: string) => {
    lookups.push(hostname);
    await lookupGate;
    const addresses = net.isIP(hostname) ? [hostname] : HOSTS[hostname];
    if (!addresses) throw new Error(`ENOTFOUND ${hostname}`);
    return addresses.map((address) => ({ address, family: net.isIP(address) }));
  };
  return { __esModule: true, default: { lookup }, lookup };
});

import { startEgressFilter, type EgressFilter } from "@/lib/proxy/egressFilter";

// ===== 接続先の付け替え =====

// フィルタがループバック以外へ張った接続の、実際の宛先（検査後のアドレス）。
const dialed: string[] = [];
let originPort = 0;
const realConnect = net.connect.bind(net) as (o: object) => net.Socket;

beforeAll(() => {
  jest.spyOn(net, "connect").mockImplementation(((
    options: net.TcpNetConnectOpts
  ) => {
    if (options.host === "127.0.0.1") return realConnect(options);
    const record = (address: string) =>
      dialed.push(`${address}:${options.port}`);
    if (net.isIP(options.host!)) record(options.host!);
    else {
      options.lookup!(options.host!, { all: true }, (_err, found) => {
        for (const { address } of found as { address: string }[])
          record(address);
      });
    }
    return realConnect({
      host: "127.0.0.1",
      port: originPort,
      signal: options.signal,
    });
  }) as typeof net.connect);
});
afterAll(() => jest.restoreAllMocks());

// ===== 中継先と上流の役 =====

const closers: (() => void)[] = [];
async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => {
    server.close();
    sockets.forEach((s) => s.destroy());
  });
  return (server.address() as net.AddressInfo).port;
}

const originRequests: { url?: string; raw: string[] }[] = [];

beforeAll(async () => {
  originPort = await listen(
    http.createServer((req, res) => {
      originRequests.push({ url: req.url, raw: req.rawHeaders });
      if (req.url === "/switch") {
        req.socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n"
        );
        return;
      }
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        res.writeHead(200, {
          "X-Origin": "1",
          Connection: "X-Hop",
          "X-Hop": 1,
        });
        res.end(`ORIGIN ${req.method} ${body}`);
      });
    })
  );
});
afterAll(() => closers.forEach((close) => close()));

let filter: EgressFilter;
async function start(config?: Parameters<typeof startEgressFilter>[0]) {
  filter = await startEgressFilter(config);
  closers.push(() => filter.close());
}

beforeEach(() => {
  lookups.length = dialed.length = originRequests.length = 0;
  lookupGate = null;
});
afterEach(() => {
  delete process.env.PROXY_ALLOWED_PORTS;
  return filter?.close();
});

// ===== クライアント（Chromium の役） =====

const filterPort = () => Number(new URL(filter.proxy.server).port);
const auth = () =>
  "Basic " +
  Buffer.from(`${filter.proxy.username}:${filter.proxy.password}`).toString(
    "base64"
  );

// 生のバイト列を送り、相手が閉じるか、期待した文字列が来るまでに受け取った全体を返す。
function send(payload: string, until?: string): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    const socket = realConnect({ host: "127.0.0.1", port: filterPort() });
    const done = () => {
      socket.destroy();
      resolve(out);
    };
    socket.on("data", (d) => {
      out += d.toString();
      if (until && out.includes(until)) done();
    });
    socket.on("error", done);
    socket.on("close", done);
    socket.write(payload);
  });
}

const get = (url: string, extra = "") =>
  send(
    `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nProxy-Authorization: ${auth()}\r\n${extra}\r\n`,
    "ORIGIN GET"
  );

// CONNECT の後、トンネルの中で平文の要求を送る（まとめて送り、先行データの扱いも見る）。
const connect = (authority: string) =>
  send(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${auth()}\r\n\r\n` +
      "GET /in-tunnel HTTP/1.1\r\nHost: tunnel\r\n\r\n",
    "ORIGIN GET"
  );

const BLOCKED_HOSTS = [
  "10.0.0.1",
  "127.0.0.1",
  "169.254.169.254",
  "[::1]",
  "[::ffff:127.0.0.1]",
  "internal.test",
  "dual.test",
  "unresolvable.test",
];

// アドレスは公開で、ポートだけが許可されていない宛先を、平文と CONNECT の両方で断る。
async function expectPortsRefused() {
  expect(await get("http://public.test:8080/")).toBe("");
  expect(await get("http://public.test:22/")).toBe("");
  for (const authority of ["public.test:8443", "[2606:4700:4700::1111]:25"]) {
    expect(await connect(authority)).toMatch(/^HTTP\/1\.1 403 /);
  }
  expect(lookups).toEqual([]);
}

describe("上流プロキシなし", () => {
  beforeEach(() => start());

  test.each(BLOCKED_HOSTS)(
    "http://%s/ は、接続せずに切断する",
    async (host) => {
      expect(await get(`http://${host}/`)).toBe("");
      expect(dialed).toEqual([]);
    }
  );

  test.each(BLOCKED_HOSTS)(
    "CONNECT %s:443 は、接続せずに断る",
    async (host) => {
      expect(await connect(`${host}:443`)).toMatch(/^HTTP\/1\.1 (403|502) /);
      expect(dialed).toEqual([]);
    }
  );

  test("許可されていないポートへは接続しない", async () => {
    await expectPortsRefused();
    expect(dialed).toEqual([]);
  });

  test("許可したポートでも、内部のアドレスへは接続しない", async () => {
    process.env.PROXY_ALLOWED_PORTS = "8080";
    expect(await get("http://10.0.0.1:8080/")).toBe("");
    expect(await connect("internal.test:8080")).toMatch(/^HTTP\/1\.1 403 /);
    expect(dialed).toEqual([]);
  });

  test("検査したアドレスへ接続し、名前を解決し直さない", async () => {
    process.env.PROXY_ALLOWED_PORTS = "8080,8443";
    expect(await get("http://public.test:8080/a?b=1")).toContain("ORIGIN GET");
    expect(await connect("v6.test:8443")).toContain("ORIGIN GET");
    expect(dialed).toEqual(["93.184.216.34:8080", "2606:4700:4700::1111:8443"]);
    expect(lookups).toEqual(["public.test", "v6.test"]);
    expect(originRequests.map((r) => r.url)).toEqual(["/a?b=1", "/in-tunnel"]);
  });

  test("接続区間のヘッダーと、フィルタの認証情報を中継先へ渡さない", async () => {
    const out = await get(
      "http://public.test/",
      "X-Keep: 1\r\nProxy-Connection: keep-alive\r\nConnection: X-Drop\r\nX-Drop: 1\r\n"
    );
    const names = originRequests[0].raw.filter((_, i) => i % 2 === 0);
    expect(names).toEqual(expect.arrayContaining(["Host", "X-Keep"]));
    expect(names.join().toLowerCase()).not.toMatch(/proxy-|x-drop/);
    expect(out).toContain("X-Origin: 1");
    expect(out).not.toContain("X-Hop: 1");
  });

  test("中継先が求めていない 101 を返しても、応答を待たせない", async () => {
    expect(await get("http://public.test/switch")).toBe("");
  });

  test("要求の本文を中継する", async () => {
    const out = await send(
      `POST http://public.test/ HTTP/1.1\r\nHost: public.test\r\nProxy-Authorization: ${auth()}\r\nContent-Length: 5\r\n\r\nhello`,
      "hello"
    );
    expect(out).toContain("ORIGIN POST hello");
  });

  test.each([
    ["なし", ""],
    ["誤り", "Proxy-Authorization: Basic eDp5\r\n"],
  ])("認証情報が%sなら、407 を返して接続しない", async (_label, header) => {
    const http1 = `HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n${header}\r\n`;
    for (const line of ["GET http://public.test/", "CONNECT public.test:443"]) {
      const out = await send(`${line} ${http1}`);
      expect(out).toMatch(/^HTTP\/1\.1 407 /);
      expect(out).toMatch(/Proxy-Authenticate: Basic/);
    }
    expect(lookups).toEqual([]);
    expect(dialed).toEqual([]);
  });

  test.each(["public.test", "public.test:0", "public.test:99999", "a b:443"])(
    "不正な CONNECT の宛先 %p には接続しない",
    async (authority) => {
      expect(await connect(authority)).not.toContain(" 200 ");
      expect(dialed).toEqual([]);
    }
  );

  test.each(["/", "https://public.test/", "ftp://public.test/"])(
    "http の絶対形式でない要求 %p は中継しない",
    async (target) => {
      const out = await send(
        `GET ${target} HTTP/1.1\r\nHost: public.test\r\nProxy-Authorization: ${auth()}\r\n\r\n`
      );
      expect(out).toBe("");
      expect(dialed).toEqual([]);
    }
  );

  test("名前解決の間に相手が切断しても落ちず、接続もしない", async () => {
    let open = () => {};
    lookupGate = new Promise((r) => (open = r));
    for (const line of ["GET http://public.test/", "CONNECT public.test:443"]) {
      const socket = realConnect({ host: "127.0.0.1", port: filterPort() });
      const seen = lookups.length;
      socket.write(
        `${line} HTTP/1.1\r\nHost: public.test\r\nProxy-Authorization: ${auth()}\r\n\r\n`
      );
      while (lookups.length === seen)
        await new Promise((r) => setTimeout(r, 5));
      socket.resetAndDestroy();
    }
    await new Promise((r) => setTimeout(r, 50));
    open();
    await new Promise((r) => setTimeout(r, 50));
    expect(dialed).toEqual([]);
    lookupGate = null;
    expect(await get("http://public.test/")).toContain("ORIGIN GET");
  });
});

describe("http の上流プロキシ", () => {
  const seen: { line: string; auth?: string; host?: string }[] = [];
  let port = 0;

  beforeAll(async () => {
    const upstream = http.createServer((req, res) => {
      seen.push({
        line: `${req.method} ${req.url}`,
        auth: req.headers["proxy-authorization"],
        host: req.headers.host,
      });
      res.end("ORIGIN GET via upstream");
    });
    upstream.on("connect", (req, socket: net.Socket) => {
      seen.push({
        line: `CONNECT ${req.url}`,
        auth: req.headers["proxy-authorization"],
      });
      if (req.url!.startsWith("v6.test")) {
        socket.end("HTTP/1.1 407 Nope\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      // 応答とトンネルの中のデータが、同じ塊で届く場合。
      socket.write("HTTP/1.1 200 OK\r\n\r\nORIGIN GET tunnelled");
    });
    port = await listen(upstream);
  });
  beforeEach(async () => {
    seen.length = 0;
    // 上流自身はループバックにいる。設定された上流への接続だけは検査しない。
    await start({
      server: `127.0.0.1:${port}`,
      username: "us:er",
      password: "p@ss",
    });
  });

  const upstreamAuth = "Basic " + Buffer.from("us:er:p@ss").toString("base64");

  test("検査に通った要求を、ホスト名のまま認証付きで渡す", async () => {
    expect(await get("http://public.test/a?b=1")).toContain("via upstream");
    expect(await connect("public.test:443")).toContain("tunnelled");
    expect(seen).toEqual([
      {
        line: "GET http://public.test/a?b=1",
        auth: upstreamAuth,
        host: "public.test",
      },
      { line: "CONNECT public.test:443", auth: upstreamAuth },
    ]);
  });

  test.each(BLOCKED_HOSTS)("%s 宛ては、上流へ渡す前に断る", async (host) => {
    expect(await get(`http://${host}/`)).toBe("");
    expect(await connect(`${host}:443`)).toMatch(/^HTTP\/1\.1 (403|502) /);
    expect(seen).toEqual([]);
  });

  test("許可されていないポート宛ては、上流へ渡す前に断る", async () => {
    await expectPortsRefused();
    expect(seen).toEqual([]);
  });

  test("PROXY_ALLOWED_PORTS で許可したポート宛ては、上流へ渡す", async () => {
    process.env.PROXY_ALLOWED_PORTS = "8080";
    expect(await get("http://public.test:8080/")).toContain("via upstream");
    expect(await connect("public.test:8080")).toContain("tunnelled");
  });

  test("ページから上流自身へは届かない", async () => {
    process.env.PROXY_ALLOWED_PORTS = String(port);
    expect(await get(`http://127.0.0.1:${port}/`)).toBe("");
    expect(seen).toEqual([]);
  });

  test("上流が CONNECT を断ったら 502 にする", async () => {
    expect(await connect("v6.test:443")).toMatch(/^HTTP\/1\.1 502 /);
  });
});

// 証明書の検証を有効にしたまま、上流の名前で照合することを見る。中継先の名前で照合すると、
// 正しい証明書の上流でも失敗し、中継先の証明書を持つ別のサーバーを上流として信じてしまう。
describe("https の上流プロキシ", () => {
  const seen: string[] = [];
  const trusted: Buffer[] = [];
  let spy: jest.SpyInstance;
  let port = 0;
  let impostorPort = 0;

  async function startUpstream(names: string): Promise<number> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-test-"));
    const file = (name: string) => path.join(dir, name);
    try {
      execFileSync(
        "openssl",
        // prettier-ignore
        ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=upstream",
          "-addext", `subjectAltName=${names}`,
          "-keyout", file("key.pem"), "-out", file("cert.pem")],
        { stdio: "ignore" }
      );
      const cert = fs.readFileSync(file("cert.pem"));
      trusted.push(cert);
      const upstream = https.createServer(
        { key: fs.readFileSync(file("key.pem")), cert },
        (req, res) => {
          const { servername } = req.socket as TLSSocket;
          seen.push(`${req.method} ${req.url} sni=${servername}`);
          res.end("ORIGIN GET via upstream");
        }
      );
      upstream.on("connect", (req, socket: TLSSocket) => {
        seen.push(`CONNECT ${req.url} sni=${socket.servername}`);
        socket.write("HTTP/1.1 200 OK\r\n\r\nORIGIN GET tunnelled");
      });
      return await listen(upstream);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  }

  beforeAll(async () => {
    port = await startUpstream("DNS:localhost,IP:127.0.0.1");
    impostorPort = await startUpstream("DNS:public.test");
    // テスト用の証明書を信頼させるだけで、検証は止めない。
    const request = https.request.bind(https) as (
      o: https.RequestOptions
    ) => http.ClientRequest;
    spy = jest
      .spyOn(https, "request")
      .mockImplementation(((options: https.RequestOptions) =>
        request({ ...options, ca: trusted })) as typeof https.request);
  });
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    seen.length = 0;
  });

  test.each(["localhost", "127.0.0.1"])(
    "%s: 平文もトンネルも、TLS の上で渡す",
    async (host) => {
      await start({ server: `https://${host}:${port}` });
      expect(await get("http://public.test/a")).toContain("via upstream");
      expect(await connect("public.test:443")).toContain("tunnelled");
      // SNI に IP は使えないので、IP で指定した上流には送らない。
      const sni = `sni=${net.isIP(host) ? false : host}`;
      expect(seen).toEqual([
        `GET http://public.test/a ${sni}`,
        `CONNECT public.test:443 ${sni}`,
      ]);
    }
  );

  test.each(["localhost", "127.0.0.1"])(
    "%s: 証明書の名前が上流と合わなければ、要求を渡さない",
    async (host) => {
      await start({ server: `https://${host}:${impostorPort}` });
      expect(await get("http://public.test/a")).toBe("");
      expect(await connect("public.test:443")).toMatch(/^HTTP\/1\.1 502 /);
      expect(seen).toEqual([]);
    }
  );

  test.each(BLOCKED_HOSTS)("%s 宛ては、上流へ渡す前に断る", async (host) => {
    await start({ server: `https://localhost:${port}` });
    expect(await get(`http://${host}/`)).toBe("");
    expect(await connect(`${host}:443`)).toMatch(/^HTTP\/1\.1 (403|502) /);
    expect(seen).toEqual([]);
  });

  test("許可されていないポート宛ては、上流へ渡す前に断る", async () => {
    await start({ server: `https://localhost:${port}` });
    await expectPortsRefused();
    expect(seen).toEqual([]);
  });
});

describe("socks5 の上流プロキシ", () => {
  const targets: string[] = [];
  let reply: Buffer[] = [];
  let method = 0;
  let port = 0;
  const ACCEPT_V4 = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);

  beforeAll(async () => {
    port = await listen(
      net.createServer((socket) => {
        let stage = 0;
        socket.on("data", async (d: Buffer) => {
          if (stage === 0) {
            stage = 1;
            socket.write(Buffer.from([5, method]));
          } else if (stage === 1) {
            stage = 2;
            const length = d[4];
            targets.push(
              `${d[3]} ${d.subarray(5, 5 + length)}:${d.readUInt16BE(5 + length)}`
            );
            for (const part of reply) {
              socket.write(part);
              await new Promise((r) => setTimeout(r, 2));
            }
          } else {
            targets.push(d.toString().split("\r\n")[0]);
            socket.end(
              "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nORIGIN GET"
            );
          }
        });
      })
    );
  });
  beforeEach(async () => {
    targets.length = 0;
    method = 0;
    reply = [ACCEPT_V4];
    await start({ server: `socks5://127.0.0.1:${port}` });
  });

  test("http も https も、ホスト名のままトンネルで渡す", async () => {
    expect(await get("http://public.test/a")).toContain("ORIGIN GET");
    expect(await connect("public.test:443")).toContain("ORIGIN GET");
    expect(targets).toEqual([
      "3 public.test:80",
      "GET /a HTTP/1.1",
      "3 public.test:443",
      "GET /in-tunnel HTTP/1.1",
    ]);
  });

  test.each([
    ["1 バイトずつ", [...ACCEPT_V4].map((b) => Buffer.from([b]))],
    ["IPv6 の割り当て", [Buffer.from([5, 0, 0, 4, ...Array(18).fill(7)])]],
    ["ホスト名の割り当て", [Buffer.from([5, 0, 0, 3, 2, 65, 66, 0, 80])]],
  ])("応答が %s でも、続くデータを取り違えない", async (_label, parts) => {
    reply = parts;
    const out = await connect("public.test:443");
    expect(out).toMatch(/Established\r\n\r\nHTTP\/1\.1 200 OK/);
  });

  test("応答と同じ塊で届いたデータを失わない", async () => {
    reply = [Buffer.concat([ACCEPT_V4, Buffer.from("BANNER ORIGIN GET")])];
    expect(await connect("public.test:443")).toContain("BANNER");
  });

  test.each([
    ["接続の拒否", 0, [Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])]],
    ["認証の要求", 255, [ACCEPT_V4]],
  ])("上流からの%sは失敗にする", async (_label, m, parts) => {
    method = m;
    reply = parts;
    expect(await connect("public.test:443")).toMatch(/^HTTP\/1\.1 502 /);
    expect(await get("http://public.test/")).toBe("");
  });

  test.each(BLOCKED_HOSTS)("%s 宛ては、上流へ渡す前に断る", async (host) => {
    expect(await get(`http://${host}/`)).toBe("");
    expect(await connect(`${host}:443`)).toMatch(/^HTTP\/1\.1 (403|502) /);
    expect(targets).toEqual([]);
  });

  test("許可されていないポート宛ては、上流へ渡す前に断る", async () => {
    await expectPortsRefused();
    expect(targets).toEqual([]);
  });
});

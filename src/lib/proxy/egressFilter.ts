// ブラウザティアの出口フィルタ。
// 自前 Chromium の通信を必ず通すローカルの HTTP プロキシ。要求ごとに宛先を解決して検査し、
// 検査に通ったアドレスにだけ接続する。context.route が呼ばれない要求（転送先のホップ・WebSocket・
// 先読みなど）も、接続の段階で遮断するために置く。
// 仕様: docs/spec/features/proxy.md §SSRF（不弱化）
// 実装意図: docs/arch/proxy.md §egressFilter.ts
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import {
  resolveSsrfAllowed,
  SsrfBlockedError,
  TargetNotAllowedError,
} from "./fetch";
import { allowedPortsFromEnv } from "./targetPolicy";
import type { BrowserProxyConfig } from "./browserFetch";

// 接続の確立（上流プロキシとのやり取りを含む）を待つ上限。
const CONNECT_TIMEOUT_MS = 30_000;
// Chromium が受け付けるヘッダーの大きさに合わせる（Node の既定 16 KiB では足りないサイトがある）。
const MAX_HEADER_BYTES = 256 * 1024;

// ===== 上流プロキシの設定（純粋関数） =====

export interface UpstreamProxy {
  protocol: "http:" | "https:" | "socks5:";
  host: string;
  port: number;
  /** http / https の上流へ送る Proxy-Authorization の値。 */
  authorization?: string;
}

const DEFAULT_PORTS = { "http:": 80, "https:": 443, "socks5:": 1080 };

// PROXY_BROWSER_PROXY_* を解釈する。スキームが無ければ http とみなす（Playwright と同じ補完）。
// 扱えない指定は例外にする。黙って上流なしで進むと、意図しない IP から出ていくため。
export function parseUpstreamProxy(config: BrowserProxyConfig): UpstreamProxy {
  const url = new URL(
    /^[a-z][a-z\d+.-]*:\/\//i.test(config.server)
      ? config.server
      : `http://${config.server}`
  );
  const protocol = url.protocol === "socks:" ? "socks5:" : url.protocol;
  if (protocol !== "http:" && protocol !== "https:" && protocol !== "socks5:") {
    throw new Error(`Unsupported upstream proxy scheme: ${url.protocol}`);
  }
  if (!url.hostname) throw new Error("Upstream proxy host is missing");
  const upstream: UpstreamProxy = {
    protocol,
    host: stripBrackets(url.hostname),
    port: url.port ? Number(url.port) : DEFAULT_PORTS[protocol],
  };
  if (config.username) {
    if (protocol === "socks5:") {
      throw new Error("SOCKS5 upstream proxy authentication is not supported");
    }
    upstream.authorization = basicAuth(config.username, config.password ?? "");
  }
  return upstream;
}

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function stripBrackets(host: string): string {
  return host.replace(/^\[(.*)\]$/, "$1");
}

// CONNECT の宛先（host:port / [v6]:port）を分ける。形が違えば null。
export function parseAuthority(
  authority: string | undefined
): { host: string; port: number } | null {
  const m = /^(\[[\da-f:.]+\]|[^\s:/?#@[\]]+):(\d{1,5})$/i.exec(
    authority ?? ""
  );
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: stripBrackets(m[1]), port };
}

// 接続区間ごとのヘッダーと、フィルタ宛ての認証情報を落とす。並びと大文字小文字は保つ。
export function forwardableHeaders(raw: string[]): string[] {
  const dropped = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]);
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() !== "connection") continue;
    for (const name of raw[i + 1].split(",")) {
      dropped.add(name.trim().toLowerCase());
    }
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (!dropped.has(raw[i].toLowerCase())) out.push(raw[i], raw[i + 1]);
  }
  return out;
}

// ===== 接続 =====

function waitForConnect(socket: net.Socket): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      // 使う側がリスナーを付けるまでの間と、使い終えた後の中止を、未処理の例外にしない。
      socket.on("error", () => {});
      resolve(socket);
    });
  });
}

// 宛先のポートとアドレスを検査し、検査に通ったアドレスを返す。上流プロキシ自身には使わない。
async function resolveDestination(host: string, port: number) {
  if (!allowedPortsFromEnv().has(port)) {
    throw new TargetNotAllowedError(`${host}:${port}`);
  }
  return resolveSsrfAllowed(host);
}

// 宛先を検査し、検査で得たアドレスにだけ接続する（再解決しない）。
async function connectDirect(
  host: string,
  port: number,
  signal: AbortSignal
): Promise<net.Socket> {
  const addresses = await resolveDestination(host, port);
  signal.throwIfAborted();
  return waitForConnect(
    net.connect({
      host,
      port,
      signal,
      // host が IP の文字列なら呼ばれないが、その IP 自体が検査済み。
      lookup: (_hostname, options, callback) => {
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
      },
    })
  );
}

// SOCKS5（認証なし）の上流に、宛先への接続を頼む。宛先は Chromium と同じくホスト名で渡す。
async function connectViaSocks5(
  upstream: UpstreamProxy,
  host: string,
  port: number,
  signal: AbortSignal
): Promise<net.Socket> {
  const name = Buffer.from(host);
  if (name.length > 255) throw new Error("SOCKS5 host name is too long");
  const socket = await waitForConnect(
    net.connect({ host: upstream.host, port: upstream.port, signal })
  );
  const reader = createReader(socket);
  try {
    socket.write(Buffer.from([5, 1, 0]));
    const method = await reader.read(2);
    if (method[0] !== 5 || method[1] !== 0) {
      throw new Error("SOCKS5 upstream rejected the authentication method");
    }
    socket.write(
      Buffer.concat([
        Buffer.from([5, 1, 0, 3, name.length]),
        name,
        Buffer.from([port >> 8, port & 255]),
      ])
    );
    const reply = await reader.read(4);
    if (reply[0] !== 5 || reply[1] !== 0) {
      throw new Error(`SOCKS5 upstream refused the connection: ${reply[1]}`);
    }
    // 上流が割り当てたアドレスは使わないが、読み捨てないと本文に混ざる。
    const addressLength =
      reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : (await reader.read(1))[0];
    await reader.read(addressLength + 2);
    reader.release();
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

// ソケットから指定したバイト数ずつ読む。応答が分割されても、続くデータと一緒に届いてもよい。
function createReader(socket: net.Socket) {
  let buffered: Buffer = Buffer.alloc(0);
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    wake?.();
  };
  const onError = (err: Error) => {
    failure ??= err;
    wake?.();
  };
  const onClose = () => onError(new Error("Upstream proxy closed"));
  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("end", onClose);
  socket.on("close", onClose);
  return {
    async read(size: number): Promise<Buffer> {
      while (buffered.length < size) {
        if (failure) throw failure;
        await new Promise<void>((resolve) => (wake = resolve));
      }
      const out = buffered.subarray(0, size);
      buffered = buffered.subarray(size);
      return out;
    },
    release() {
      socket.pause();
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onClose);
      socket.off("close", onClose);
      if (buffered.length > 0) socket.unshift(buffered);
    },
  };
}

// http / https の上流へ要求を送る。
function requestUpstream(
  upstream: UpstreamProxy,
  options: http.RequestOptions
): http.ClientRequest {
  return (upstream.protocol === "https:" ? https : http).request({
    ...options,
    host: upstream.host,
    port: upstream.port,
    // 指定しないと、Node は Host ヘッダー（中継先）の名前で上流の証明書を照合する。
    // IP は SNI に使えないので空にする（照合は host で行われる）。
    servername: net.isIP(upstream.host) ? "" : upstream.host,
    agent: false,
  } as https.RequestOptions);
}

// http / https の上流に CONNECT でトンネルを頼む。
function connectViaHttp(
  upstream: UpstreamProxy,
  authority: string,
  signal: AbortSignal
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = requestUpstream(upstream, {
      method: "CONNECT",
      path: authority,
      headers: {
        Host: authority,
        ...(upstream.authorization
          ? { "Proxy-Authorization": upstream.authorization }
          : {}),
      },
      signal,
    });
    req.on("error", reject);
    req.on("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Upstream proxy answered ${res.statusCode}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

// ===== フィルタ本体 =====

export interface EgressFilter {
  /** chromium.launch の proxy へそのまま渡す設定。 */
  proxy: {
    server: string;
    bypass: string;
    username: string;
    password: string;
  };
  close(): void;
}

// フィルタを 127.0.0.1 の空きポートで起動する。upstream があれば、検査に通った要求だけを
// そこへ渡す。検査を省くのは、設定された上流そのものへの接続だけ（上流の IP を許可リストに足すと、
// ページから上流のホストへ届くようになる）。
export async function startEgressFilter(
  upstreamConfig?: BrowserProxyConfig
): Promise<EgressFilter> {
  const upstream = upstreamConfig && parseUpstreamProxy(upstreamConfig);
  // 同じホストの別プロセスに、出口や上流の認証情報を使わせないための使い捨ての認証情報。
  const username = "egress";
  const password = randomBytes(32).toString("base64url");
  const expectedAuth = basicAuth(username, password);
  const sockets = new Set<net.Socket>();

  async function relayRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    signal: AbortSignal
  ): Promise<http.ClientRequest> {
    const url = new URL(req.url ?? "");
    if (url.protocol !== "http:") throw new Error("Unsupported request target");
    const host = stripBrackets(url.hostname);
    const port = Number(url.port || 80);
    const headers = forwardableHeaders(req.rawHeaders);
    const common = {
      method: req.method,
      headers,
      signal,
      maxHeaderSize: MAX_HEADER_BYTES,
    };
    if (upstream && upstream.protocol !== "socks5:") {
      await resolveDestination(host, port);
      signal.throwIfAborted();
      if (upstream.authorization) {
        headers.push("Proxy-Authorization", upstream.authorization);
      }
      return requestUpstream(upstream, {
        ...common,
        path: `http://${url.host}${url.pathname}${url.search}`,
      });
    }
    const socket = await openTunnel(host, port, signal);
    const outgoing = http.request({
      ...common,
      host,
      port,
      path: `${url.pathname}${url.search}`,
      createConnection: () => socket,
    });
    // SOCKS5 のやり取りの後はソケットが一時停止しており、http は自分では再開しない。
    outgoing.on("socket", () => socket.resume());
    return outgoing;
  }

  async function openTunnel(
    host: string,
    port: number,
    signal: AbortSignal
  ): Promise<net.Socket> {
    if (!upstream) return connectDirect(host, port, signal);
    await resolveDestination(host, port);
    signal.throwIfAborted();
    if (upstream.protocol === "socks5:") {
      return connectViaSocks5(upstream, host, port, signal);
    }
    const authority = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
    return connectViaHttp(upstream, authority, signal);
  }

  const server = http.createServer(
    { maxHeaderSize: MAX_HEADER_BYTES },
    (req, res) => {
      // リスナーは最初の待機より前に付ける。名前解決の間に相手が切断しても例外にしない。
      const { signal, connected, abort } = connectDeadline();
      req.on("error", abort);
      res.on("error", abort);
      res.on("close", abort);
      if (req.headers["proxy-authorization"] !== expectedAuth) {
        res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="egress"' });
        res.end();
        return;
      }
      relayRequest(req, res, signal).then(
        (outgoing) => {
          // 失敗と遮断は、本文のあるエラー応答にせず切断する（ページの内容と取り違えないため）。
          outgoing.on("error", () => res.destroy());
          // 応答のないまま終わった場合（求めていない 101 など）も、相手を待たせない。
          outgoing.on("close", () => {
            if (!res.headersSent) res.destroy();
          });
          outgoing.on("socket", (socket) => {
            if (socket.connecting) socket.once("connect", connected);
            else connected();
          });
          outgoing.on("response", (incoming) => {
            incoming.on("error", () => res.destroy());
            try {
              res.writeHead(
                incoming.statusCode ?? 502,
                incoming.statusMessage,
                forwardableHeaders(incoming.rawHeaders)
              );
            } catch {
              res.destroy();
              return;
            }
            incoming.pipe(res);
          });
          req.pipe(outgoing);
        },
        () => res.destroy()
      );
    }
  );

  server.on("connect", (req, client: Duplex, head: Buffer) => {
    const { signal, connected, abort } = connectDeadline();
    client.on("error", abort);
    client.on("close", abort);
    if (req.headers["proxy-authorization"] !== expectedAuth) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="egress"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
      );
      return;
    }
    const target = parseAuthority(req.url);
    if (!target) {
      client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    openTunnel(target.host, target.port, signal).then(
      (remote) => {
        connected();
        splice(client, remote);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) remote.write(head);
        client.pipe(remote);
        remote.pipe(client);
      },
      (err) => {
        const status =
          err instanceof SsrfBlockedError ? "403 Forbidden" : "502 Bad Gateway";
        client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
      }
    );
  });

  // 解釈できない要求は、既定の 400 応答を書かずに切る。
  server.on("clientError", (_err, socket) => socket.destroy());
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  // このサーバーだけのためにプロセスを生かし続けない。
  server.unref();
  const { port } = server.address() as net.AddressInfo;

  return {
    proxy: {
      server: `http://127.0.0.1:${port}`,
      // Chromium は既定でループバックとリンクローカルをプロキシに通さない。その除外を取り消す。
      bypass: "<-loopback>",
      username,
      password,
    },
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

// 接続の確立までに限った期限。相手が切断したら、確立後でも中止する。
function connectDeadline() {
  const controller = new AbortController();
  const abort = () => {
    clearTimeout(timer);
    controller.abort();
  };
  const timer = setTimeout(abort, CONNECT_TIMEOUT_MS);
  timer.unref();
  return {
    signal: controller.signal,
    connected: () => clearTimeout(timer),
    abort,
  };
}

// 片側が閉じたらもう片側も閉じる。remote が送り終えた分は client へ流し切る。
function splice(client: Duplex, remote: net.Socket): void {
  remote.on("error", () => client.destroy());
  remote.on("close", () => {
    if (remote.readableEnded) client.end();
    else client.destroy();
  });
  client.on("end", () => remote.destroy());
  client.on("close", () => remote.destroy());
}

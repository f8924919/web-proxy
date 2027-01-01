import { createHash } from "crypto";
import { isIP } from "net";
import { buildBrowsePath } from "./browsePath";

// サブドメインによる origin 分離（#151 Phase 2・#156）。中継先の origin ごとに別のサブドメインを
// 割り当て、ブラウザの Same-Origin Policy でサイト間を隔てる。PROXY_ISOLATION_ORIGIN を
// 設定したときだけ有効で、未設定なら従来どおり単一の origin で動く。
// 仕様: docs/spec/features/proxy.md §サブドメインによる origin 分離（#156）

export interface IsolationConfig {
  // サブドメインをぶら下げる親の origin（例 https://proxy.example）。
  protocol: string;
  domain: string;
  port: string;
}

// PROXY_ISOLATION_ORIGIN が設定されているのに使えないことを表す。黙って分離なしで動くと、
// 分離されている前提の運用を裏切るため、呼び出し側は中継を止める。
export class IsolationConfigError extends Error {
  constructor(reason: string) {
    super(`PROXY_ISOLATION_ORIGIN is invalid: ${reason}`);
    this.name = "IsolationConfigError";
  }
}

const LABEL_LENGTH = 32;
const LABEL_PATTERN = /^[a-z2-7]{32}$/;
const MAX_HOSTNAME_LENGTH = 253;

// 未設定・空白のみは null（分離なし）。設定されていて使えない値は IsolationConfigError。
export function isolationConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): IsolationConfig | null {
  const raw = env.PROXY_ISOLATION_ORIGIN?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new IsolationConfigError("not a URL");
  }
  if (url.origin === "null" || url.href !== `${url.origin}/`) {
    throw new IsolationConfigError("must be an origin without path or query");
  }
  const domain = url.hostname;
  // セッション Cookie の __Host- 接頭辞が Secure を要する。平文の http で Secure な Cookie を
  // 受け取れるのは、ブラウザが安全とみなす localhost だけ。
  const isLocal = domain.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
    throw new IsolationConfigError(
      "must use https (http only for *.localhost)"
    );
  }
  // 認証 Cookie の Domain 属性は、1 ラベルのホストや IP アドレスでは受け付けられない。
  if (!domain.includes(".") || domain.endsWith(".") || isIP(domain)) {
    throw new IsolationConfigError(
      "host must be a domain with two or more labels"
    );
  }
  if (domain.length + LABEL_LENGTH + 1 > MAX_HOSTNAME_LENGTH) {
    throw new IsolationConfigError("host is too long");
  }
  return { protocol: url.protocol, domain, port: url.port };
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

// 中継先 origin に割り当てるサブドメインのラベル（SHA-256 の先頭 160 ビットを base32 にした
// 32 文字）。origin をそのまま符号化すると DNS ラベルの上限 63 文字を超えうる。中継先はパスに
// 載っているので、ラベルから origin へ戻せる必要は無い。
export function isolationLabel(targetOrigin: string): string {
  const digest = createHash("sha256").update(targetOrigin).digest();
  let label = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; label.length < LABEL_LENGTH; i++) {
    value = (value << 8) | digest[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      label += BASE32[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return label;
}

// Host ヘッダーが親ドメイン直下の割り当てサブドメインなら、そのラベルを返す。
export function labelFromHost(
  host: string | null,
  config: IsolationConfig
): string | null {
  if (!host) return null;
  let url: URL;
  try {
    url = new URL(`${config.protocol}//${host}`);
  } catch {
    return null;
  }
  const suffix = `.${config.domain}`;
  if (url.port !== config.port || !url.hostname.endsWith(suffix)) return null;
  const label = url.hostname.slice(0, -suffix.length);
  return LABEL_PATTERN.test(label) ? label : null;
}

// 中継先の URL を、その origin に割り当てたサブドメインのブラウズ URL（絶対 URL）にする。
// リバースプロキシは絶対 URL の Location に prefix を付け直さないため、basePath を含める。
export function isolatedBrowseUrl(
  config: IsolationConfig,
  targetUrl: string,
  basePath: string
): string {
  const label = isolationLabel(new URL(targetUrl).origin);
  const port = config.port ? `:${config.port}` : "";
  return `${config.protocol}//${label}.${config.domain}${port}${buildBrowsePath(targetUrl, basePath)}`;
}

// プロキシ自身の画面（解錠・ホーム）を出すホスト。割り当てラベルの形式に当てはまらないので
// 中継先と重ならず、ワイルドカードの DNS と証明書だけで使える。ここでは中継内容を出さない。
// 中継先と同じ origin で解錠画面を出すと、その JS から入力中のトークンを読まれる。
const HOME_LABEL = "home";

export function homeUrl(config: IsolationConfig, path: string): string {
  const port = config.port ? `:${config.port}` : "";
  return `${config.protocol}//${HOME_LABEL}.${config.domain}${port}${path}`;
}

export function isHomeHost(
  host: string | null,
  config: IsolationConfig
): boolean {
  return (
    host !== null && `${config.protocol}//${host}/` === homeUrl(config, "/")
  );
}

// 中継先がプロキシ自身（親ドメインとその配下）か。中継すると自分自身を多重に中継する。
export function isIsolationHostname(
  hostname: string,
  config: IsolationConfig
): boolean {
  const host = hostname.replace(/\.$/, "");
  return host === config.domain || host.endsWith(`.${config.domain}`);
}

export interface CookieAccess {
  // jar の Cookie を中継先へ送ってよい。
  send: boolean;
  // 中継先の Set-Cookie を jar へ保存してよい。
  store: boolean;
}

// 要求に対して jar をどこまで使ってよいかを、Sec-Fetch-* から決める。
// 割り当てサブドメイン同士は same-site なので、SameSite 属性では別のサイトからの要求を止められない。
// ブラウザが SameSite=Lax の Cookie を扱う条件に合わせる:
//  - 同じ origin からの要求・利用者自身の操作: 送る・保存する
//  - 別のサイトからのトップレベル遷移: GET だけ送る。保存はする
//  - それ以外（fetch・素材・iframe）と、ヘッダーが無く区別できないもの: 送らない・保存しない
export function cookieAccess(method: string, headers: Headers): CookieAccess {
  const site = headers.get("sec-fetch-site");
  if (site === "same-origin" || site === "none") {
    return { send: true, store: true };
  }
  const topLevel =
    site !== null &&
    headers.get("sec-fetch-mode") === "navigate" &&
    headers.get("sec-fetch-dest") === "document";
  return { send: topLevel && method === "GET", store: topLevel };
}

// 上流の応答ヘッダーのうち、分離を弱めるもの。
//  - clear-site-data: "cookies" は登録ドメイン全体に効き、ほかのサイトの Cookie も消せる
//  - service-worker-allowed: 中継した第三者の JS を、scope "/" の Service Worker にできる
//  - access-control-* / timing-allow-origin: ほかのサブドメインへ読み取りを許す
//  - *cdn-cache-control / surrogate-control: 下で付ける private を CDN に対して打ち消す
const WEAKENING_HEADER =
  /^(clear-site-data|service-worker-allowed|timing-allow-origin|access-control-.*|.*cdn-cache-control|surrogate-control)$/;

// 分離モードの中継応答に共通のヘッダー処理（headers を書き換える）。
function isolateHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (WEAKENING_HEADER.test(name)) headers.delete(name);
  }
  // 応答は要求元と Cookie で変わる。共有キャッシュに載せず、ブラウザのキャッシュも分ける。
  const directives = (headers.get("cache-control") ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter((d) => d && !/^(public|private|s-maxage)\b/i.test(d));
  headers.set("Cache-Control", ["private", ...directives].join(", "));
  headers.append("Vary", "Sec-Fetch-Site");
}

// ページ（/browse）の応答。上流の X-Frame-Options は、単一の origin では iframe の中継を壊すため
// 除去しているが、分離モードでは中継先と origin が 1 対 1 なので、本来の意味のまま使える。
export function isolatePageHeaders(headers: Headers, upstream: Headers): void {
  isolateHeaders(headers);
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("Origin-Agent-Cluster", "?1");
  const frameOptions = upstream.get("x-frame-options")?.trim() ?? "";
  if (/^(deny|sameorigin)$/i.test(frameOptions)) {
    headers.set("X-Frame-Options", frameOptions);
  }
}

// 値全体が JS の MIME（charset だけ許す）か。"text/javascript, text/html" や
// "text/javascript;x=,text/html" をブラウザは HTML として扱うため、部分一致で判定しない。
const SCRIPT_CONTENT_TYPE =
  /^(text|application)\/(x-)?(javascript|ecmascript)\s*(;\s*charset\s*=\s*"?[\w-]+"?\s*)?$/i;
const EMBEDDING_DESTINATIONS = new Set([
  "document",
  "iframe",
  "frame",
  "embed",
  "object",
  "fencedframe",
]);

// 素材（/api/proxy）の応答。中継先はページと別のサイトでもよいため、文書として直接開かれても
// ページの origin で動かないよう sandbox を付ける。JS は文書として実行されない一方、sandbox を
// 付けると仕様上 worker として起動できなくなるため除く。
export function isolateAssetHeaders(
  headers: Headers,
  request: Headers,
  access: CookieAccess
): void {
  isolateHeaders(headers);
  headers.set(
    "Cross-Origin-Resource-Policy",
    access.send ? "same-origin" : "cross-origin"
  );
  if (
    EMBEDDING_DESTINATIONS.has(request.get("sec-fetch-dest") ?? "") ||
    !SCRIPT_CONTENT_TYPE.test(headers.get("content-type") ?? "")
  ) {
    headers.set("Content-Security-Policy", "sandbox");
  }
}

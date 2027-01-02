// ブラウザバック中継（browser-backed fetch）。
// 特定サイトの /browse GET だけ、初回ナビゲーションをヘッドレスブラウザ（インプロセス
// Playwright）で実行し、JS 解決後の DOM を proxyFetch と同じ {response, finalUrl} 契約で返す。
// あわせてブラウザが取得した Cookie を Set-Cookie 化して返す（セッションウォーミング）。
// 仕様: docs/spec/features/proxy.md §ブラウザバック中継（browser-backed fetch）
// 対応 Issue: #69
import type { Browser, BrowserContext, CDPSession, Page } from "playwright";
import { domainMatches, type StoredCookie } from "./cookieJar";
import { startEgressFilter } from "./egressFilter";
import {
  assertSsrfAllowed,
  DEFAULT_USER_AGENT,
  BodyTooLargeError,
  SsrfBlockedError,
  maxBufferBytesFromEnv,
  sameOrigin,
  type ProxyFetchResult,
  type ProxyRequestOptions,
} from "./fetch";

// ===== 純粋関数（テスト対象） =====

export type BrowserTierMode = "off" | "allowlist" | "on";

export interface BrowserTierConfig {
  mode: BrowserTierMode;
  hosts: string[];
}

// PROXY_BROWSER_HOSTS（カンマ区切り）を正規化したホスト接尾辞配列にする。
// 前後空白除去・小文字化・先頭ドット除去・空要素の除外を行う。
export function parseBrowserHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase().replace(/^\./, ""))
    .filter((h) => h.length > 0);
}

// 環境変数からティアコンフィグを組み立てる。MODE が未設定・不正値のときは、
// HOSTS が非空なら allowlist、空なら off にフォールバックする。
export function browserTierConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): BrowserTierConfig {
  const hosts = parseBrowserHosts(env.PROXY_BROWSER_HOSTS);
  const raw = env.PROXY_BROWSER_MODE?.toLowerCase();
  const mode: BrowserTierMode =
    raw === "on" || raw === "allowlist" || raw === "off"
      ? raw
      : hosts.length > 0
        ? "allowlist"
        : "off";
  return { mode, hosts };
}

// URL とコンフィグからブラウザティアを使うか判定する。
// off→常に false / on→常に true / allowlist→ホスト接尾辞一致時のみ true。
// URL が不正なら false（安全側）。
export function shouldUseBrowser(
  url: string,
  config: BrowserTierConfig
): boolean {
  if (config.mode === "off") return false;
  if (config.mode === "on") return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return config.hosts.some(
    (suffix) => host === suffix || host.endsWith("." + suffix)
  );
}

// ブラウザ実行基盤（バックエンド）。自前 Chromium をインプロセス起動するか、
// 外部ブラウザサービスへ CDP 接続するかを表す。インターフェース契約は不変で、
// getBrowser() の起動方法だけがこれで切り替わる（#71）。
export type BrowserBackend =
  { mode: "launch" } | { mode: "cdp"; endpoint: string };

// 環境変数からブラウザ実行基盤を決める。PROXY_BROWSER_CDP_URL が非空なら外部サービスへ
// connectOverCDP（cdp）、未設定・空白のみなら自前 Chromium 起動（launch・既定）。
// 仕様: docs/spec/features/proxy.md §ブラウザ実行基盤（バックエンドの差し替え・#71）
export function browserBackendFromEnv(
  env: Record<string, string | undefined> = process.env
): BrowserBackend {
  const endpoint = env.PROXY_BROWSER_CDP_URL?.trim();
  if (endpoint) return { mode: "cdp", endpoint };
  return { mode: "launch" };
}

// 自前ブラウザの上流プロキシ設定（residential / クリーン IP を通す・#73）。
export interface BrowserProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

// 環境変数から上流プロキシ設定を組み立てる。PROXY_BROWSER_PROXY_SERVER が空なら
// undefined（プロキシ無し＝サーバー IP で直アクセス・既定挙動）。username/password は
// 非空のときのみ含める。
// 仕様: docs/spec/features/proxy.md §アンチボット対策（egress IP / stealth・#73）
export function browserProxyFromEnv(
  env: Record<string, string | undefined> = process.env
): BrowserProxyConfig | undefined {
  const server = env.PROXY_BROWSER_PROXY_SERVER?.trim();
  if (!server) return undefined;
  const config: BrowserProxyConfig = { server };
  const username = env.PROXY_BROWSER_PROXY_USERNAME?.trim();
  if (username) config.username = username;
  const password = env.PROXY_BROWSER_PROXY_PASSWORD;
  if (password) config.password = password;
  return config;
}

// ヘッドレス検出回避の最小対策（#73）。突破は保証しない。網羅的 stealth は外部サービスに委ねる。
// 自前 chromium.launch() に渡す Chrome フラグ（CDP 接続時は外部サービス側に委譲）。
export const STEALTH_LAUNCH_ARGS = [
  "--disable-blink-features=AutomationControlled",
];

// WebRTC の UDP は、プロキシを指定してもそれを通らずに出ていく。これを止めて、出口フィルタを
// 迂回させない（TCP は CONNECT としてフィルタを通る）。有効な名前は実行ファイルで異なり
// （headless shell は force の付く方、通常の Chromium は付かない方）、効かない名前は警告なしに
// 無視されるため、両方を渡す。
export const EGRESS_LAUNCH_ARGS = [
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
];

// 全 context へ注入し、ページのスクリプト実行前に navigator.webdriver を隠す init script。
export const STEALTH_INIT_SCRIPT =
  "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});";

export type BrowserWaitUntil =
  "load" | "domcontentloaded" | "networkidle" | "commit";

export interface BrowserWaitConfig {
  waitUntil: BrowserWaitUntil;
  timeoutMs: number;
  settleMs: number;
}

const VALID_WAIT_UNTIL: BrowserWaitUntil[] = [
  "load",
  "domcontentloaded",
  "networkidle",
  "commit",
];

// 非負ミリ秒の env を読む。非数値・負値は既定へフォールバックする
// （debug-browser.mjs の readMs と同方針、#39）。
function readMs(raw: string | undefined, fallback: number): number {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// page.goto の待機戦略・タイムアウトと追加 idle 待ちを env から解決する。
// 不正値は既定へフォールバックする。
export function resolveBrowserWaitConfig(
  env: Record<string, string | undefined> = process.env
): BrowserWaitConfig {
  const rawWait = env.PROXY_BROWSER_WAIT_UNTIL;
  const waitUntil = VALID_WAIT_UNTIL.includes(rawWait as BrowserWaitUntil)
    ? (rawWait as BrowserWaitUntil)
    : "load";
  return {
    waitUntil,
    timeoutMs: readMs(env.PROXY_BROWSER_TIMEOUT_MS, 15000),
    settleMs: readMs(env.PROXY_BROWSER_SETTLE_MS, 1500),
  };
}

export interface BrowserCookie {
  name: string;
  value: string;
  /** 先頭が "." ならサブドメインにも送られる Cookie、それ以外はそのホストだけの Cookie。 */
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  /** unix 秒。-1 はセッション cookie（Expires を付けない）。 */
  expires?: number;
  partitionKey?: string;
}

// HTTP ヘッダーの Cookie は、1 文字が 1 バイトの文字列として扱われる。ブラウザの Cookie は
// UTF-8 を解いた文字列なので、受け渡しのときに変換する。
const fromHeaderBytes = (s: string) =>
  Buffer.from(s, "latin1").toString("utf8");
const toHeaderBytes = (s: string) => Buffer.from(s, "utf8").toString("latin1");

// Playwright の cookie を、cookieJar へ渡す Set-Cookie 文字列へ変換する。
export function cookieToSetCookie(cookie: BrowserCookie): string {
  const parts = [toHeaderBytes(`${cookie.name}=${cookie.value}`)];
  parts.push(`Path=${cookie.path ?? "/"}`);
  if (cookie.domain?.startsWith(".")) {
    parts.push(`Domain=${cookie.domain.slice(1)}`);
  }
  if (typeof cookie.expires === "number" && cookie.expires > 0) {
    parts.push(`Expires=${new Date(cookie.expires * 1000).toUTCString()}`);
  }
  if (cookie.secure) parts.push("Secure");
  if (cookie.httpOnly) parts.push("HttpOnly");
  if (cookie.sameSite) parts.push(`SameSite=${cookie.sameSite}`);
  if (cookie.partitionKey) parts.push("Partitioned");
  return parts.join("; ");
}

// その Cookie が host に送られるものか（Path は見ない）。
export function cookieBelongsToHost(
  cookie: Pick<BrowserCookie, "domain">,
  host: string
): boolean {
  const { domain = "" } = cookie;
  return domain.startsWith(".")
    ? domainMatches(host, domain.slice(1))
    : host === domain;
}

// 登録した直後（before）と取得後（after）のブラウザの Cookie を比べ、cookieJar へ反映する
// ものを分ける純粋関数。updated と unchanged は、最終ページのホストに送られるものに限る。
// 変わっていないものを分けるのは、取得中に別の応答が更新した値を、古い値で上書きしないため。
export function diffCookies(
  before: BrowserCookie[],
  after: BrowserCookie[],
  finalUrl: string
): Record<"updated" | "unchanged" | "removed", BrowserCookie[]> {
  // ブラウザが同じ Cookie とみなす単位。
  const keyOf = (c: BrowserCookie) =>
    JSON.stringify([c.name, c.domain, c.path, c.partitionKey]);
  const stateOf = (c: BrowserCookie) =>
    JSON.stringify([c.value, c.expires, c.httpOnly]);
  const old = new Map(before.map((c) => [keyOf(c), stateOf(c)]));
  const remaining = new Set(after.map(keyOf));
  const { hostname, protocol } = new URL(finalUrl);
  const storable = after.filter(
    (c) =>
      // 第三者の Cookie を、最終ページのものとして保存しない（#256）。
      cookieBelongsToHost(c, hostname) &&
      // Secure の Cookie を、平文で送る origin のものとして保存しない。
      !(c.secure && protocol === "http:")
  );
  const isUnchanged = (c: BrowserCookie) => old.get(keyOf(c)) === stateOf(c);
  return {
    updated: storable.filter((c) => !isUnchanged(c)),
    unchanged: storable.filter(isUnchanged),
    removed: before.filter((c) => !remaining.has(keyOf(c))),
  };
}

// page.content() は DOM のテキストノードのみをシリアライズし、CSSOM（insertRule）で注入された
// CSS や adoptedStyleSheets を出力しない。CSS-in-JS（emotion/styled-components 等の本番 "speedy"
// モード）を使うサイト（例 news.yahoo.co.jp）はクライアントで CSS を CSSOM に直接注入し <style> の
// テキストを空にするため、そのまま取得するとサイト全体の CSS が欠落しレイアウトが崩れる（#120）。
// これを防ぐため、page.content() の直前にブラウザ context で本関数を実行し、CSSOM 上の CSS を
// DOM テキストへ実体化する。page.evaluate がシリアライズして実行するため、外部参照を持たず DOM
// グローバルのみで完結させる（doc 引数の既定値はブラウザの document）。
// 仕様: docs/spec/features/proxy.md §browserFetch の振る舞い（CSSOM スタイルの実体化）
export function inlineCssomStyles(doc: Document = document): void {
  // 1) 空テキストだが CSSOM ルールを持つ <style> を実体化する。
  for (const el of Array.from(doc.querySelectorAll("style"))) {
    let sheet: CSSStyleSheet | null;
    try {
      sheet = el.sheet;
    } catch {
      sheet = null;
    }
    if (!sheet) continue;
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules; // cross-origin 等は SecurityError を投げる
    } catch {
      continue;
    }
    if (rules.length === 0) continue;
    const text = Array.from(rules)
      .map((r) => r.cssText)
      .join("");
    // 既存テキストより CSSOM ルールが多い場合のみ書き戻す（冪等）。
    if (text.length > el.textContent.length) el.textContent = text;
  }

  // 2) adoptedStyleSheets（構築済みスタイルシート）を <style> として <head> へ出力する。
  const adopted = doc.adoptedStyleSheets ?? [];
  for (const sheet of adopted) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    if (rules.length === 0) continue;
    const text = Array.from(rules)
      .map((r) => r.cssText)
      .join("");
    if (!text) continue;
    const s = doc.createElement("style");
    s.setAttribute("data-proxy-adopted", "");
    s.textContent = text;
    (doc.head ?? doc.documentElement).appendChild(s);
  }
}

// 描画済み DOM の UTF-8 バイト数を概算する（#144）。page.content() で Node ヒープへ全量
// 転送する前に page.evaluate でブラウザ context 内で測り、上限超過なら取得を打ち切るために使う。
// 文字列長（UTF-16 コード単位数）ではなくバイト数で測り、#134（PROXY_MAX_BUFFER_BYTES）の
// バイト基準と揃える（マルチバイト文字を過小評価しないため）。
// inlineCssomStyles と同じく page.evaluate で実行するため、doc 既定値はブラウザの document。
export function measureDomByteLength(doc: Document = document): number {
  return new TextEncoder().encode(doc.documentElement.outerHTML).length;
}

// 概算 DOM バイト数が上限を超えるか判定する純粋関数（#144）。readTextWithLimit と同じく
// 「>（厳密超過）」で判定し、上限ちょうどは許可する。
export function domSizeExceedsLimit(
  byteLength: number,
  maxBytes: number
): boolean {
  return byteLength > maxBytes;
}

// ===== ランタイム配線（I/O・installSsrfGuard の判定以外はテスト対象外） =====

// プロセス内で 1 つのブラウザを再利用する（起動コスト削減）。
let sharedBrowser: Browser | null = null;
let launching: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser?.isConnected()) return sharedBrowser;
  launching ??= (async () => {
    try {
      const browser = await openBrowser();
      sharedBrowser = browser;
      // 切断時（外部 CDP の idle 切断・自前のクラッシュ等）は共有参照を捨て、
      // 次回呼び出しで再接続・再起動させる（stale 参照・リーク防止）。
      browser.once("disconnected", () => {
        if (sharedBrowser === browser) sharedBrowser = null;
      });
      return browser;
    } finally {
      // 失敗したときも戻す。残すと、一度の失敗でブラウザティアが使えないままになる。
      launching = null;
    }
  })();
  return launching;
}

// バックエンド（#71）に従ってブラウザを用意する。PROXY_BROWSER_CDP_URL があれば外部サービスへ
// connectOverCDP、無ければ自前 Chromium をインプロセス起動する。
async function openBrowser(): Promise<Browser> {
  // Playwright は遅延ロード（ティアが使われない限り読み込まない）。
  const { chromium } = await import("playwright");
  const backend = browserBackendFromEnv();
  // stealth / IP プール（#73）と、内部への接続の遮断は、外部サービス側に委ねる。
  if (backend.mode === "cdp") return chromium.connectOverCDP(backend.endpoint);

  // 自前 Chromium の通信は、必ず出口フィルタを通す。上流プロキシ（#73）はフィルタの先につなぐ。
  // フィルタを用意できなければ、検査のないまま起動せずに失敗させる。
  const filter = await startEgressFilter(browserProxyFromEnv());
  try {
    const browser = await chromium.launch({
      args: [...STEALTH_LAUNCH_ARGS, ...EGRESS_LAUNCH_ARGS],
      proxy: filter.proxy,
    });
    browser.once("disconnected", () => filter.close());
    return browser;
  } catch (err) {
    filter.close();
    throw err;
  }
}

// 同時に起動する context 数を上限で絞る簡易セマフォ。
const MAX_CONCURRENCY = Math.max(
  1,
  readMs(process.env.PROXY_BROWSER_MAX_CONCURRENCY, 2)
);
let active = 0;
const waiters: (() => void)[] = [];

async function acquireSlot(): Promise<void> {
  if (active < MAX_CONCURRENCY) {
    active++;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  active++;
}

function releaseSlot(): void {
  active--;
  const next = waiters.shift();
  if (next) next();
}

// ブラウザの要求に SSRF チェックを適用する route ハンドラを仕込む。
// 許可していないポートか、解決後 IP がブロック対象なら中断する（http(s) のみ対象、それ以外は素通し）。
// 転送先のホップ・WebSocket・先読みではハンドラが呼ばれない。自前 Chromium でそれらを止めるのは
// 出口フィルタで、これは CDP 接続のための検査と、多層防御として残す。
async function installSsrfGuard(context: BrowserContext): Promise<void> {
  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    try {
      const { protocol } = new URL(reqUrl);
      if (protocol === "http:" || protocol === "https:") {
        // 中継ティアと同じ検査を使う（#374）。
        await assertSsrfAllowed(reqUrl);
      }
    } catch {
      // ブロック対象・解決失敗・不正な URL は中断する。
      await route.abort();
      return;
    }
    await route.continue();
  });
}

// ページが本文（メインフレーム）として開こうとした URL を記録する。転送の各ホップも含む。
// 時間切れでは page.goto の応答を得られないので、転送の有無もここで見る。
function recordNavigations(page: Page) {
  const navigations = { urls: [] as string[], redirected: false };
  page.on("request", (request) => {
    if (!request.isNavigationRequest()) return;
    try {
      if (request.frame() !== page.mainFrame()) return;
    } catch {
      // どのフレームか分からない要求は、除外せずに検査へ回す。
    }
    navigations.urls.push(request.url());
    navigations.redirected ||= request.redirectedFrom() !== null;
  });
  return navigations;
}

// 開いた URL のどれかが遮断対象なら SsrfBlockedError を throw する。自前 Chromium では接続は
// 出口フィルタが止めており、これは 403 として返すための判定。CDP 接続では、内部の本文を返さない
// ための検査になる（接続そのものは止められない）。
async function assertNavigationsAllowed(urls: string[]): Promise<void> {
  const origins = new Set(
    urls.filter((u) => /^https?:/i.test(u)).map((u) => new URL(u).origin)
  );
  const results = await Promise.allSettled([...origins].map(assertSsrfAllowed));
  const errors = results.flatMap((r) =>
    r.status === "rejected" ? [r.reason as unknown] : []
  );
  // 名前解決の失敗が混ざっても、遮断を優先する。
  const error = errors.find((e) => e instanceof SsrfBlockedError) ?? errors[0];
  if (error) throw error;
}

// 保持中の Cookie を、対象サイトの Cookie としてブラウザに登録し、登録できたものを返す。
// ヘッダー（extraHTTPHeaders）で付けると、第三者への要求にも付いてしまう。
async function installCookies(
  cdp: CDPSession,
  context: BrowserContext,
  url: string,
  cookies: StoredCookie[]
): Promise<BrowserCookie[]> {
  const { hostname, origin, protocol } = new URL(url);
  const params = cookies.map((c) => ({
    name: fromHeaderBytes(c.name),
    value: fromHeaderBytes(c.value),
    // Path や Partitioned まで同じにしないと、サイトが更新したときに古い値と並んで残る。
    domain: c.domain ? `.${c.domain}` : hostname,
    path: c.path,
    secure: protocol === "https:",
    httpOnly: c.httpOnly,
    sameSite: "Lax" as const,
    ...(c.expiresAt === null ? {} : { expires: c.expiresAt / 1000 }),
    // Playwright の addCookies は、第三者の枠の中の Cookie としてしか登録できない。
    ...(c.partitioned
      ? { partitionKey: { topLevelSite: origin, hasCrossSiteAncestor: false } }
      : {}),
  }));
  // UTF-8 でない値は、同じバイト列では送れないので登録しない。
  const valid = params.filter((p) => !`${p.name}${p.value}`.includes("\uFFFD"));
  const register = (list: typeof params) =>
    cdp.send("Network.setCookies", { cookies: list });
  await register(valid).catch(async () => {
    // 不正なものが 1 件でもあると全件が拒まれるので、1 件ずつ登録し直す。
    for (const param of valid) await register([param]).catch(() => {});
  });
  // Domain が公開サフィックス（github.io など）だと、そのホスト自身の Cookie として登録される。
  // 通常のブラウザは受け取らない Cookie なので、取り除く。
  for (const { name, domain } of await context.cookies()) {
    if (!cookieBelongsToHost({ domain }, hostname)) {
      await context.clearCookies({ name, domain });
    }
  }
  return context.cookies();
}

// Authorization を、対象と同じ origin への要求にだけ付ける。付けるのはメインフレームの要求で、
// ページが別の origin へ移ろうとした後は付けない（中継ティアの転送と同じ扱い）。
// Playwright の route.continue で付けると、転送先の別の origin にも付いたままになる。
async function attachAuthorization(
  cdp: CDPSession,
  url: string,
  authorization: string,
  navigations: string[]
): Promise<void> {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  cdp.on("Fetch.requestPaused", ({ requestId, request, frameId }) => {
    const attach =
      frameId === frameTree.frame.id &&
      sameOrigin(request.url, url) &&
      navigations.every((navigation) => sameOrigin(navigation, url)) &&
      // ページが自分で付けたものは変えない。
      !Object.keys(request.headers).some((h) => /^authorization$/i.test(h));
    const headers = Object.entries({ ...request.headers, authorization });
    cdp
      .send("Fetch.continueRequest", {
        requestId,
        ...(attach
          ? { headers: headers.map(([name, value]) => ({ name, value })) }
          : {}),
      })
      // ページが閉じた後など、続ける相手がいない場合。
      .catch(() => {});
  });
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: `${new URL(url).origin}/*` }],
  });
}

export interface BrowserFetchOptions extends ProxyRequestOptions {
  /** 対象の origin について保持中の Cookie。headers の Cookie は使わない。 */
  cookies?: StoredCookie[];
}

export interface BrowserFetchResult extends ProxyFetchResult {
  /** options.cookies のうち、サイトが削除したもの。domain の形式は BrowserCookie と同じ。 */
  removedCookies?: Pick<BrowserCookie, "name" | "value" | "domain">[];
  /** options.cookies のうち、変わらずに最終ページのホストへ送られるもの（Set-Cookie 形式）。 */
  unchangedCookies?: string[];
  /** 本文の読み込みが、中継先の 3xx で転送されたか。JS が URL を書き換えただけなら false。 */
  redirected?: boolean;
}

// ブラウザバック中継本体。proxyFetch と同じ {response, finalUrl} を返す。
// 失敗時は呼び出し側（relayBrowse 経由の fetchTarget）が proxyFetch へフォールバックする。
export async function browserFetch(
  url: string,
  options: BrowserFetchOptions = {}
): Promise<BrowserFetchResult> {
  // 初回ナビゲーション URL の SSRF チェック（中継ティアと同等）。ブロックは伝播させる。
  await assertSsrfAllowed(url);

  await acquireSlot();
  let context: BrowserContext | null = null;
  try {
    const browser = await getBrowser();
    const userAgent = process.env.PROXY_USER_AGENT || DEFAULT_USER_AGENT;
    context = await browser.newContext({ userAgent });
    // ヘッドレス検出回避の最小対策（#73）。launch / CDP の両バックエンドに適用する。
    await context.addInitScript(STEALTH_INIT_SCRIPT);
    await installSsrfGuard(context);

    const page = await context.newPage();
    const navigations = recordNavigations(page);
    const { cookies = [] } = options;
    const authorization = new Headers(options.headers).get("authorization");
    let installed: BrowserCookie[] = [];
    if (cookies.length > 0 || authorization) {
      const cdp = await context.newCDPSession(page);
      installed = await installCookies(cdp, context, url, cookies);
      if (authorization) {
        await attachAuthorization(cdp, url, authorization, navigations.urls);
      }
    }
    let result: BrowserFetchResult;
    try {
      result = await capturePage(page, context, url, installed);
    } catch (err) {
      // 遷移と重なると本文の取得が例外になる。遮断が理由なら、そちらを伝える。
      await assertNavigationsAllowed([...navigations.urls, page.url()]).catch(
        (blocked: unknown) => {
          if (blocked instanceof SsrfBlockedError) throw blocked;
        }
      );
      throw err;
    }
    // 本文を取った後に検査する。goto の後の遷移（JS・meta refresh）は、取得の直前まで起きうる。
    await assertNavigationsAllowed([
      ...navigations.urls,
      result.finalUrl,
      page.url(),
    ]);
    return { ...result, redirected: navigations.redirected };
  } finally {
    await context?.close().catch(() => {});
    releaseSlot();
  }
}

// ページを開き、描画済みの DOM と、installed から変わった Cookie を取り出す。
async function capturePage(
  page: Page,
  context: BrowserContext,
  url: string,
  installed: BrowserCookie[]
): Promise<BrowserFetchResult> {
  const { waitUntil, timeoutMs, settleMs } = resolveBrowserWaitConfig();

  let status = 200;
  try {
    const resp = await page.goto(url, { waitUntil, timeout: timeoutMs });
    status = resp?.status() ?? 200;
  } catch {
    // タイムアウト・読み込み失敗でも収集済み DOM をベストエフォートで返す（#39）。
  }
  // JS の落ち着きを待ってから DOM を取る。
  await page.waitForTimeout(settleMs).catch(() => {});

  const finalUrl = page.url();
  // 何も読み込めていない（about:blank / chrome-error://）なら、空のページを成功として返さず、
  // 呼び出し側の中継ティアへのフォールバックに任せる。
  if (!/^https?:/i.test(finalUrl)) {
    throw new Error(`Browser navigation failed: ${finalUrl}`);
  }
  // page.content() の前に CSSOM 注入 CSS / adoptedStyleSheets を DOM へ実体化する（#120）。
  // CSS-in-JS サイトで CSS が欠落しレイアウトが崩れるのを防ぐ。失敗しても DOM 取得は続行する。
  // page.evaluate は関数ソースをシリアライズしてブラウザ context で実行するため、自己完結した
  // inlineCssomStyles の参照を直接渡す（ラッパー () => inlineCssomStyles() は閉包参照を解決できず
  // ブラウザ側で ReferenceError になる）。引数なし呼び出しで doc は既定の document を使う。
  await page.evaluate(inlineCssomStyles as () => void).catch(() => {});

  // page.content() で描画済み DOM を Node ヒープへ全量転送する前に、ブラウザ context 内で
  // DOM の UTF-8 バイト数を概算し、上限（#134 と同じ PROXY_MAX_BUFFER_BYTES）超過なら
  // 取得を打ち切る（#144）。readTextWithLimit は page.content() 後の Node 側文字列にしか
  // 効かず、ブラウザティアではメモリ常駐が「手遅れ」になるため。測定が失敗したら 0（上限内）
  // とみなして続行し、後段の readTextWithLimit を安全網に残す（ベストエフォート）。
  const domByteLength = await page
    .evaluate(measureDomByteLength as () => number)
    .catch(() => 0);
  if (domSizeExceedsLimit(domByteLength, maxBufferBytesFromEnv())) {
    throw new BodyTooLargeError();
  }

  const html = await page.content();

  // 変わった Cookie を Set-Cookie 化して返す（呼び出し側が cookieJar へ取り込む・#151 Phase 1）。
  const cookies = diffCookies(installed, await context.cookies(), finalUrl);
  const headers = new Headers();
  headers.set("Content-Type", "text/html; charset=utf-8");
  for (const c of cookies.updated) {
    headers.append("Set-Cookie", cookieToSetCookie(c));
  }

  return {
    response: new Response(html, { status, headers }),
    finalUrl,
    removedCookies: cookies.removed.map(({ name, value, domain }) => ({
      name: toHeaderBytes(name),
      value: toHeaderBytes(value),
      domain,
    })),
    unchangedCookies: cookies.unchanged.map(cookieToSetCookie),
  };
}

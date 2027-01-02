import { randomUUID } from "crypto";
import { isIP } from "net";
import { parseCookieValues } from "./auth";

// サーバー側 Cookie jar（#151 Phase 1）。中継先の Set-Cookie をクライアントへ返さず、
// セッション × ターゲット origin 別にサーバー側へ保持する。これにより中継
// Cookie が document.cookie に現れなくなり、サイト間アイソレーションの脅威 (a)（server-set
// Cookie 分）を塞ぐ。rateLimit.ts 等と同じく単一プロセス前提・プロセス再起動でリセット・
// 複数インスタンス間では共有されない。
// 仕様: docs/spec/features/proxy.md §サイト間 Cookie アイソレーション

// jar を引くためのセッション ID Cookie 名。廃止した旧スコープ接頭辞 "__pxy." とも
// 認証 cookie "__pxy_auth"（auth.ts）とも非衝突。
export const SESSION_COOKIE_NAME = "__pxy_sid";
// HTTPS での名前。中継したページの JS はこの origin に Cookie を書けるため、上の名前では、攻撃者が
// 選んだ ID を植え付けて後から別の端末で使える（セッション固定）。__Host-Http- の付いた名前は、
// HttpOnly でない書き込み（＝ JS から）をブラウザが拒む。__Host- だけでは、正規の Cookie を消した後に
// JS から書けてしまう。未対応のブラウザ（WebKit）では __Host- として働く。
export const SECURE_SESSION_COOKIE_NAME = "__Host-Http-pxy_sid";

// セッションの最終アクセスからの生存期間。これを過ぎたセッションは GC で回収する。
const SESSION_TTL_MS = 30 * 60 * 1000;
// セッション総数の上限。超過時は最終アクセスが最古のものから退避する（メモリ枯渇 DoS 対策）。
const MAX_SESSIONS = 10_000;
// 1 セッション × origin あたりの保持 Cookie 数の上限。
const MAX_COOKIES_PER_ORIGIN = 50;
// GC の最小間隔。store 呼び出し時に間引いて走らせ、毎回の全走査を避ける。
const GC_INTERVAL_MS = 60 * 1000;

export interface SessionRef {
  id: string;
  isNew: boolean;
  // SECURE_SESSION_COOKIE_NAME で発行するか。
  secure?: boolean;
}

// 不透明なセッション ID を生成する。
export function newSessionId(): string {
  return randomUUID();
}

// セッション ID Cookie の Set-Cookie 値を組み立てる純粋関数。secure でなければ buildAuthCookie に
// 倣い、Path を BASE_PATH（あれば）にスコープする。
export function buildSessionCookie(
  sessionId: string,
  basePath: string,
  secure = false
): string {
  // __Host-Http- は Secure・HttpOnly・Path=/ を要し、Domain を許さない。
  if (secure) {
    return `${SECURE_SESSION_COOKIE_NAME}=${sessionId}; Secure; HttpOnly; SameSite=Lax; Path=/`;
  }
  const path = basePath || "/";
  return `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Lax; Path=${path}`;
}

// 要求のセッションを決める。無ければ新しい ID を isNew で返し、呼び出し側が buildSessionCookie で
// 発行する。アプリは TLS の終端の後ろで http を受けるため、HTTPS かどうかは Sec-Fetch-Site の有無で
// 見分ける（ブラウザは HTTPS と localhost にだけ付け、JS からは付け外しできない）。
// HTTPS では __pxy_sid を見ない。見ると、JS が書いた値を受け入れてしまう。
// 同じ名前が複数届いたら、どれが植え付けられた値か分からないため、どれも使わない。
export function resolveSession(headers: Headers): SessionRef {
  const ids = (name: string) =>
    parseCookieValues(headers.get("cookie"), name).filter(Boolean);
  const secureIds = ids(SECURE_SESSION_COOKIE_NAME);
  const secure = headers.has("sec-fetch-site") || secureIds.length > 0;
  const found = secure ? secureIds : ids(SESSION_COOKIE_NAME);
  return found.length === 1
    ? { id: found[0], isNew: false, secure }
    : { id: newSessionId(), isNew: true, secure };
}

export interface ParsedSetCookie {
  name: string;
  value: string;
  // 絶対失効時刻（epoch ms）。null は明示期限の無いセッション cookie（セッション TTL で失効）。
  expiresAt: number | null;
  // 削除指示（Max-Age<=0 / 過去 Expires）。
  deleted: boolean;
  // 以下は、ブラウザティアが同じ Cookie として登録し直すために残す。中継ティアの送信には使わない。
  httpOnly: boolean;
  partitioned: boolean;
  // Domain 属性（先頭のドットなし・小文字）。null は指定なし（発行したホストだけ）。
  domain: string | null;
  // Path 属性。null は指定なし・不正（発行した URL から決まる既定の Path）。
  path: string | null;
}

// 1 行の Set-Cookie を jar 格納用に解析する純粋関数。Max-Age（相対秒）/ Expires（絶対日時）
// から expiresAt を算出する。Max-Age は Expires より優先する（RFC 6265）。
// name=value の形でなければ null。
export function parseSetCookie(
  setCookie: string,
  now: number
): ParsedSetCookie | null {
  const parts = setCookie.split(";").map((p) => p.trim());
  const [nameValue, ...attrs] = parts;
  const eq = nameValue.indexOf("=");
  if (eq === -1) return null;
  const name = nameValue.slice(0, eq).trim();
  const value = nameValue.slice(eq + 1).trim();
  if (!name) return null;

  let maxAge: number | null = null;
  let expires: number | null = null;
  let httpOnly = false;
  let partitioned = false;
  let domain: string | null = null;
  let path: string | null = null;
  for (const attr of attrs) {
    const aeq = attr.indexOf("=");
    const key = (aeq === -1 ? attr : attr.slice(0, aeq)).trim().toLowerCase();
    const v = aeq === -1 ? "" : attr.slice(aeq + 1).trim();
    if (key === "max-age") {
      const sec = Number(v);
      if (Number.isFinite(sec)) maxAge = sec;
    } else if (key === "expires") {
      const t = Date.parse(v);
      if (!Number.isNaN(t)) expires = t;
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "partitioned") {
      partitioned = true;
    } else if (key === "domain") {
      domain = v.replace(/^\./, "").toLowerCase() || null;
    } else if (key === "path") {
      path = v.startsWith("/") ? v : null;
    }
  }

  let expiresAt: number | null = null;
  let deleted = false;
  // Max-Age が指定されていれば Expires より優先する。
  if (maxAge !== null) {
    if (maxAge <= 0) deleted = true;
    else expiresAt = now + maxAge * 1000;
  } else if (expires !== null) {
    if (expires <= now) deleted = true;
    else expiresAt = expires;
  }

  return {
    name,
    value,
    expiresAt,
    deleted,
    httpOnly,
    partitioned,
    domain,
    path,
  };
}

// Path 属性のない Cookie の既定の Path（RFC 6265 §5.1.4）。
function defaultCookiePath(pathname: string): string {
  return pathname.slice(0, pathname.lastIndexOf("/")) || "/";
}

// host が domain（先頭のドットなし）自身か、そのサブドメインか。
export function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

// 保持中の Cookie。属性はブラウザティアが登録し直すために使う。
export interface StoredCookie extends Omit<ParsedSetCookie, "deleted"> {
  path: string;
}

interface Session {
  // origin → (cookie 名 → エントリ)
  origins: Map<string, Map<string, StoredCookie>>;
  lastAccess: number;
}

export class CookieJar {
  private sessions = new Map<string, Session>();
  private lastGc = 0;

  // 上流レスポンスの Set-Cookie 群を格納する。deleted は除去、それ以外は upsert する。
  // setCookies は res.headers.getSetCookie() の配列、url は応答した URL を渡す（origin が
  // 保持のキーになり、パスは Path 属性のない Cookie の既定の Path を決める）。
  store(
    sessionId: string,
    url: string,
    setCookies: string[],
    now: number = Date.now()
  ): void {
    this.gc(now);
    // 保存するものが無ければセッションを作らない（上限に達したとき、使っているものを追い出さない）。
    if (setCookies.length === 0) return;
    const { origin, hostname, pathname } = new URL(url);
    const isIpHost = isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
    const session = this.touch(sessionId, now);
    let jar = session.origins.get(origin);
    if (!jar) {
      jar = new Map();
      session.origins.set(origin, jar);
    }
    for (const sc of setCookies) {
      const parsed = parseSetCookie(sc, now);
      if (!parsed) continue;
      if (parsed.deleted) {
        jar.delete(parsed.name);
        continue;
      }
      // 後勝ちで上書きするため、挿入順を最新化する目的で一度削除してから設定する。
      jar.delete(parsed.name);
      const { name, value, expiresAt, httpOnly, partitioned, domain } = parsed;
      jar.set(name, {
        name,
        value,
        expiresAt,
        httpOnly,
        partitioned,
        // 発行元と関係のない Domain は、発行したホストだけの Cookie として扱う。
        domain:
          domain && !isIpHost && domainMatches(hostname, domain)
            ? domain
            : null,
        path: parsed.path ?? defaultCookiePath(pathname),
      });
    }
    this.enforceOriginCap(jar);
    this.enforceSessionCap();
  }

  // store と同じだが、既に保持している名前は上書きしない。
  storeMissing(
    sessionId: string,
    url: string,
    setCookies: string[],
    now: number = Date.now()
  ): void {
    const held = this.cookies(sessionId, new URL(url).origin, now);
    const missing = setCookies.filter((setCookie) => {
      const name = parseSetCookie(setCookie, now)?.name;
      return !held.some((cookie) => cookie.name === name);
    });
    this.store(sessionId, url, missing, now);
  }

  // 当該セッション × origin の未失効エントリを name=value; … で連結して返す。
  // 無ければ空文字（呼び出し側は Cookie ヘッダーを付けない）。
  cookieHeader(
    sessionId: string,
    origin: string,
    now: number = Date.now()
  ): string {
    return this.cookies(sessionId, origin, now)
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  // 当該セッション × origin の未失効エントリを、属性つきで返す（ブラウザティア用）。
  cookies(
    sessionId: string,
    origin: string,
    now: number = Date.now()
  ): StoredCookie[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    session.lastAccess = now;
    const jar = session.origins.get(origin);
    if (!jar) return [];
    for (const [name, cookie] of jar) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        jar.delete(name);
      }
    }
    return [...jar.values()];
  }

  // ブラウザティアの中でサイトが削除した Cookie を取り除く。その間に別の応答が更新した
  // もの（値が違うもの）は残す。
  remove(
    sessionId: string,
    origin: string,
    cookies: Pick<StoredCookie, "name" | "value">[]
  ): void {
    const jar = this.sessions.get(sessionId)?.origins.get(origin);
    for (const { name, value } of cookies) {
      if (jar?.get(name)?.value === value) jar.delete(name);
    }
  }

  private touch(sessionId: string, now: number): Session {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { origins: new Map(), lastAccess: now };
      this.sessions.set(sessionId, session);
    }
    session.lastAccess = now;
    return session;
  }

  private enforceOriginCap(jar: Map<string, StoredCookie>): void {
    if (jar.size <= MAX_COOKIES_PER_ORIGIN) return;
    // Map は挿入順を保つため、最古から超過分を退避する。
    const excess = jar.size - MAX_COOKIES_PER_ORIGIN;
    let i = 0;
    for (const key of jar.keys()) {
      if (i++ >= excess) break;
      jar.delete(key);
    }
  }

  private enforceSessionCap(): void {
    if (this.sessions.size <= MAX_SESSIONS) return;
    const sorted = [...this.sessions.entries()].sort(
      (a, b) => a[1].lastAccess - b[1].lastAccess
    );
    const excess = this.sessions.size - MAX_SESSIONS;
    for (let i = 0; i < excess; i++) this.sessions.delete(sorted[i][0]);
  }

  private gc(now: number): void {
    if (now - this.lastGc < GC_INTERVAL_MS) return;
    this.lastGc = now;
    for (const [id, session] of this.sessions) {
      if (now - session.lastAccess > SESSION_TTL_MS) this.sessions.delete(id);
    }
  }
}

// 共有インスタンス（rateLimit.ts 等のシングルトン公開に倣う）。
export const cookieJar = new CookieJar();

// proxyFetch の redirectCookies に渡す関数を作る。Cookie は、応答した origin にだけ保存し、次の要求の
// origin の分だけを返す。send / store は、この要求で jar を使ってよい範囲（isolation.ts の cookieAccess）。
export function redirectCookies(
  sessionId: string,
  { send, store }: { send: boolean; store: boolean }
): (from: string, response: Headers, to: string) => string {
  return (from, response, to) => {
    if (store) {
      cookieJar.store(sessionId, from, setCookiesFromHeaders(response));
    }
    return send ? cookieJar.cookieHeader(sessionId, new URL(to).origin) : "";
  };
}

// undici / Web 標準の Headers から Set-Cookie 群を取り出すユーティリティ。
// getSetCookie() を持たない実装では空配列を返す（fetch のレスポンスは undici のため通常持つ）。
export function setCookiesFromHeaders(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  return typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
}

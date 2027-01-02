import { createHash } from "crypto";
import {
  AUTH_HEADER_NAME,
  presentedTokens,
  proxyAuthConfigFromEnv,
  tokensMatch,
  type ProxyAuthConfig,
} from "./auth";
import { clientIpConfigFromEnv, getClientIp } from "./clientIp";

// 共有トークンの検証と、誤りの回数制限。トークンを確かめる経路（/browse・/api/proxy・/unlock）は、
// 総当たりの抜け道を作らないよう、必ずここを通す。
// 仕様: docs/spec/features/proxy.md §トークンの誤りの回数制限

export type AuthResult = "ok" | "denied" | "limited";

// トークンの渡し方。枠を分けるのは、ほかのサイトが利用者のブラウザから /unlock へ誤った
// トークンを送っても、解錠済みの利用者の閲覧（Cookie）まで止めさせないため。
export type AuthChannel = "form" | "header" | "cookie";

const WINDOW_MS = 60_000;
const MAX_WRONG_TOKENS = 10;

// 誤ったトークンを、キーごとに「異なる値の数」で数える。同じ値の繰り返しは推測を進めないので
// 数えない。トークンの変更後、開いたままのページが古い Cookie を送り続けても、枠を使い切らない。
export class WrongTokenLimiter {
  // キー → 誤った値のハッシュ → 最初に誤った時刻
  private store = new Map<string, Map<string, number>>();
  private lastEviction = 0;

  constructor(
    private readonly max: number = MAX_WRONG_TOKENS,
    private readonly windowMs: number = WINDOW_MS
  ) {}

  // 上限に達していたら、新しい値は、正しいトークンでも比較せずに "limited" を返す。1 つの要求で複数の値
  // （同名の Cookie）を試せるため、比較の前に、まだ数えていない値をすべて足して判定する。
  verify(key: string, tokens: string[], expected: string): AuthResult {
    const distinct = [...new Set(tokens)];
    if (distinct.length === 0) return "denied";
    if (distinct.length > this.max) return "limited";

    const now = Date.now();
    this.evictExpired(now);
    const wrong = this.store.get(key) ?? new Map<string, number>();
    for (const [hash, at] of wrong) {
      if (at <= now - this.windowMs) wrong.delete(hash);
    }
    const fresh = distinct
      .map((token) => createHash("sha256").update(token).digest("base64"))
      .filter((hash) => !wrong.has(hash));
    if (wrong.size + fresh.length > this.max) return "limited";

    if (matchesAny(distinct, expected)) return "ok";
    for (const hash of fresh) wrong.set(hash, now);
    this.store.set(key, wrong);
    return "denied";
  }

  // 期限の切れたキーを消す。RateLimiter と同じく、走査は windowMs ごとに間引く（#132）。
  private evictExpired(now: number): void {
    if (now - this.lastEviction < this.windowMs) return;
    this.lastEviction = now;
    for (const [key, wrong] of this.store) {
      if ([...wrong.values()].every((at) => at <= now - this.windowMs)) {
        this.store.delete(key);
      }
    }
  }

  // テスト用: 現在のキーの数。
  get size(): number {
    return this.store.size;
  }
}

const wrongTokenLimiter = new WrongTokenLimiter();

function matchesAny(tokens: string[], expected: string): boolean {
  return tokens.some((token) => tokensMatch(token, expected));
}

// 提示されたトークンのどれかが正しいかを確かめる。PROXY_TRUSTED_IP_HEADER が未設定だと全員が
// 1 つの枠を共有し、第三者が全員の解錠を止められるため、そのときは回数を制限しない。
export function verifyTokens(
  channel: AuthChannel,
  tokens: string[],
  headers: Headers,
  config: ProxyAuthConfig
): AuthResult {
  const ipConfig = clientIpConfigFromEnv();
  if (!ipConfig.trustedHeader) {
    return matchesAny(tokens, config.token) ? "ok" : "denied";
  }
  const key = `${channel}\n${getClientIp(headers, ipConfig)}`;
  return wrongTokenLimiter.verify(key, tokens, config.token);
}

// 中継の要求（X-Proxy-Token ヘッダーか __pxy_auth Cookie）を検証する。認証が無効なら常に "ok"。
export function authorizeRelay(headers: Headers): AuthResult {
  const config = proxyAuthConfigFromEnv();
  if (config === null) return "ok";
  const header = headers.get(AUTH_HEADER_NAME);
  return verifyTokens(
    header?.trim() ? "header" : "cookie",
    presentedTokens(header, headers.get("cookie")),
    headers,
    config
  );
}

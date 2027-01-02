import { NextRequest } from "next/server";
import {
  proxyFetch,
  SsrfBlockedError,
  BodyTooLargeError,
  readTextWithLimit,
  maxBufferBytesFromEnv,
} from "@/lib/proxy/fetch";
import { rewriteCssFile } from "@/lib/proxy/rewrite";
import {
  sanitizeHeaders,
  forwardableRequestHeaders,
  relayRequestHeaders,
  buildCorsPreflightHeaders,
  allowedCorsOrigin,
} from "@/lib/proxy/headers";
import {
  cookieJar,
  resolveSession,
  buildSessionCookie,
  redirectCookies,
  setCookiesFromHeaders,
} from "@/lib/proxy/cookieJar";
import {
  isolationConfigFromEnv,
  isolateAssetHeaders,
  isIsolationHostname,
  labelFromHost,
  cookieAccess,
  type IsolationConfig,
} from "@/lib/proxy/isolation";
import { isNullBodyStatus } from "@/lib/proxy/response";
import { assetRateLimiter } from "@/lib/proxy/rateLimit";
import { isAllowedTarget, allowedPortsFromEnv } from "@/lib/proxy/targetPolicy";
import {
  relayConcurrencyLimiter,
  ConcurrencyLimitExceededError,
} from "@/lib/proxy/concurrency";
import { getClientIp } from "@/lib/proxy/clientIp";
import {
  assetRetryConfigFromEnv,
  computeRetryWaitMs,
  sleep,
} from "@/lib/proxy/retry";
import { authorizeRelay } from "@/lib/proxy/authGuard";
import { logError } from "@/lib/logger";

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

// アセット中継の共通処理。両 route（パス反映形式の [...slug] と後方互換の ?url=）が
// ターゲット絶対 URL を決定したうえで本関数へ委譲する。
// 仕様: docs/spec/features/proxy.md §プロキシ URL スキーム / §CORS プリフライト対応
export async function relayAsset(
  req: NextRequest,
  targetHref: string
): Promise<Response> {
  // 分離モード（#156）では、割り当てサブドメインでだけ中継する。プロキシ自身のホストで中継すると、
  // 中継した内容が解錠画面と同じ origin に載る。
  let isolation: IsolationConfig | null;
  try {
    isolation = isolationConfigFromEnv();
  } catch (err) {
    logError("[proxy/isolation]", err);
    return new Response("Internal Server Error", { status: 500 });
  }
  if (isolation && !labelFromHost(req.headers.get("host"), isolation)) {
    return new Response("Not Found", { status: 404 });
  }

  // 任意の共有トークン認証（#148）。有効かつ未認証ならアセットは HTML フォームではなく
  // 401（プレーン）で弾く。通常はページ自体が先に 401 で止まるため、ここに来るのは Cookie
  // 欠落時に限られる。レート制限・同時接続スロットを消費する前に検査する。
  const auth = authorizeRelay(req.headers);
  if (auth === "limited") {
    return new Response("Too Many Requests", { status: 429 });
  }
  if (auth === "denied") {
    return new Response("Unauthorized", { status: 401 });
  }

  let parsed: URL;
  try {
    parsed = new URL(targetHref);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const ip = getClientIp(req.headers);
  try {
    assetRateLimiter.check(ip);
  } catch {
    return new Response("Too Many Requests", { status: 429 });
  }

  // 中継先スキーム・ポートの制限（オープンプロキシ乱用対策・#133）。非 http(s)・許可外
  // ポート（既定 80/443・PROXY_ALLOWED_PORTS で追加）は中継せず 403 を返す。
  if (
    !isAllowedTarget(parsed, allowedPortsFromEnv()) ||
    (isolation && isIsolationHostname(parsed.hostname, isolation))
  ) {
    return new Response("Forbidden", { status: 403 });
  }

  // 同時接続数の制限（#133）。スロットを確保し、レスポンス構築後に finally で解放する
  // （ストリーム透過本文の転送中は計上しない）。グローバル飽和は 503・IP 過剰並列は 429。
  let release: () => void;
  try {
    release = relayConcurrencyLimiter.acquire(ip);
  } catch (err) {
    if (err instanceof ConcurrencyLimitExceededError) {
      return err.scope === "global"
        ? new Response("Service Unavailable", { status: 503 })
        : new Response("Too Many Requests", { status: 429 });
    }
    throw err;
  }

  try {
    // Cookie はブラウザ受信分を使わず、セッション × ターゲット origin で jar から
    // 復元した分だけを上流へ転送する（#151 Phase 1。サイト間アイソレーション）。
    // 分離モードでは、ほかのサブドメインからの要求に jar を使わない（#156）。
    const access = isolation
      ? cookieAccess(req.method, req.headers)
      : { send: true, store: true };
    const session = resolveSession(req.headers);
    // GET/HEAD は既存の許可リスト（Cookie/Authorization）を維持。
    // 非 GET は拒否リスト方式で広めにヘッダーを転送し、ボディも転送する。
    const isBodyMethod = req.method !== "GET" && req.method !== "HEAD";
    // 再試行のたびに作る。1 回目の転送の途中で、Cookie が変わっていることがある。
    const requestHeaders = () => {
      const jarCookie = access.send
        ? cookieJar.cookieHeader(session.id, parsed.origin)
        : "";
      return isBodyMethod
        ? relayRequestHeaders(req.headers, parsed.origin, jarCookie)
        : forwardableRequestHeaders(req.headers, parsed.origin, jarCookie);
    };

    // 上流 429 のサーバー側リトライ（#166）。egress IP 集中で上流 CDN（例: Wikimedia の
    // Varnish）が短い Retry-After 付き 429 を返すと画像が欠けるため、GET/HEAD に限り
    // Retry-After を尊重して限定回数だけ再試行する。自前レート制限・同時接続由来の 429 は
    // 上流 fetch の前に発行済みのため対象外。非冪等メソッドは副作用二重発火を避け再試行しない。
    // 仕様: docs/spec/features/proxy.md §アセット中継の上流 429 リトライ（Retry-After 尊重・#166）
    const retryConfig = assetRetryConfigFromEnv();
    const retryable = req.method === "GET" || req.method === "HEAD";
    let attemptsLeft = retryable ? retryConfig.attempts : 0;
    let res: Response;
    let finalUrl: string;
    for (;;) {
      try {
        ({ response: res, finalUrl } = await proxyFetch(parsed.href, {
          method: req.method,
          body: isBodyMethod ? req.body : undefined,
          headers: requestHeaders(),
          redirectCookies: redirectCookies(session.id, access),
        }));
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          return new Response("Forbidden", { status: 403 });
        }
        // 上流失敗の原因（cause 連鎖）を残す。ステータスは 502 のまま（#236）。
        logError("[proxy/asset]", err);
        return new Response("Bad Gateway", { status: 502 });
      }

      if (res.status !== 429 || attemptsLeft <= 0) break;
      const waitMs = computeRetryWaitMs(
        res.headers.get("retry-after"),
        Date.now(),
        retryConfig
      );
      // null は「Retry-After が上限超」→ 再試行せず 429 を即透過。
      if (waitMs === null) break;
      // 再試行前に 429 本文を破棄してストリームを解放する。
      await res.body?.cancel().catch(() => {});
      attemptsLeft--;
      await sleep(waitMs);
    }

    const contentType = res.headers.get("content-type") ?? "";
    // 中継 Cookie はブラウザへ返さず、リダイレクト追従後の最終 URL の origin（書き換え基準
    // baseUrl と揃える。#42）をキーに jar へ格納する（#151 Phase 1）。新規セッションなら
    // セッション ID の Cookie を発行する。
    if (access.store) {
      cookieJar.store(session.id, finalUrl, setCookiesFromHeaders(res.headers));
    }
    const outHeaders = sanitizeHeaders(res.headers, finalUrl);
    if (session.isNew && access.store) {
      outHeaders.append(
        "Set-Cookie",
        buildSessionCookie(session.id, BASE_PATH, session.secure)
      );
    }
    if (isolation) isolateAssetHeaders(outHeaders, req.headers, access);

    // 要求 Origin が自プロキシと同一オリジンの場合のみ CORS 許可ヘッダーを付与する。
    // 第三者クロスオリジンへは無検証エコー＋Allow-Credentials を返さない（#27）。
    // 同一オリジンのアセット中継には Origin が付かないため影響しない。
    const allowOrigin = allowedCorsOrigin(
      req.headers.get("origin"),
      req.headers.get("host")
    );
    if (allowOrigin) {
      outHeaders.set("Access-Control-Allow-Origin", allowOrigin);
      outHeaders.set("Access-Control-Allow-Credentials", "true");
      outHeaders.append("Vary", "Origin");
    }

    try {
      // 204/304 などボディを持てないステータスはボディを null にして中継する
      // （ボディ付きで Response を構築すると例外になり 500 クラッシュするため）。
      if (isNullBodyStatus(res.status)) {
        return new Response(null, { status: res.status, headers: outHeaders });
      }

      if (contentType.includes("text/css")) {
        // 書き換えのため CSS を全量バッファするが、巨大レスポンスによる OOM を防ぐため
        // サイズ上限を課す（超過は BodyTooLargeError → 413。#134）。
        const css = await readTextWithLimit(res, maxBufferBytesFromEnv());
        // baseUrl はリダイレクト追従後の最終 URL を用いる（#42）。
        // 増えすぎる CSS と、手間のかかりすぎる CSS は例外になり、下の catch で 502 にする。
        const rewritten = rewriteCssFile(css, finalUrl);
        outHeaders.set("Content-Type", "text/css; charset=utf-8");
        return new Response(rewritten, {
          status: res.status,
          headers: outHeaders,
        });
      }

      return new Response(res.body, {
        status: res.status,
        headers: outHeaders,
      });
    } catch (err) {
      // 本文が上限超過なら 413（メモリ枯渇 DoS 対策。#134）。
      if (err instanceof BodyTooLargeError) {
        return new Response("Payload Too Large", { status: 413 });
      }
      // ボディ読取り・変換・Response 構築中の予期しない例外は 500 ではなく 502 で返す
      logError("[proxy/asset]", err);
      return new Response("Bad Gateway", { status: 502 });
    }
  } finally {
    // 上流取得〜レスポンス構築までを 1 スロットとして計上し、ここで解放する（#133）。
    release();
  }
}

// CORS プリフライト（防御的）。通常は SW の同一オリジン化でプリフライト自体が
// 発生しないが、真のクロスオリジン OPTIONS にも応答できるようにする。
export function proxyOptions(req: NextRequest): Response {
  const allowOrigin = allowedCorsOrigin(
    req.headers.get("origin"),
    req.headers.get("host")
  );
  const headers = buildCorsPreflightHeaders(
    allowOrigin,
    req.headers.get("access-control-request-headers")
  );
  return new Response(null, { status: 204, headers });
}

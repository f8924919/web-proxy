import { NextRequest } from "next/server";
import {
  proxyFetch,
  SsrfBlockedError,
  FetchTimeoutError,
  BodyTooLargeError,
  readTextWithLimit,
  maxBufferBytesFromEnv,
  sameOrigin,
  type ProxyFetchResult,
} from "@/lib/proxy/fetch";
import {
  browserFetch,
  cookieBelongsToHost,
  type BrowserFetchResult,
} from "@/lib/proxy/browserFetch";
import {
  autoPromoteEnabledFromEnv,
  promotionGuard,
} from "@/lib/proxy/promotion";
import {
  rewriteHtmlInWorker,
  shouldPromoteInWorker,
  RewriteBusyError,
  RewriteLimitError,
} from "@/lib/proxy/rewritePool";
import { sanitizeHeaders, htmlUiHeaders } from "@/lib/proxy/headers";
import {
  cookieJar,
  buildSessionCookie,
  redirectCookies,
  resolveSession,
  setCookiesFromHeaders,
  type SessionRef,
} from "@/lib/proxy/cookieJar";
import {
  isolationConfigFromEnv,
  isolatedBrowseUrl,
  isolatePageHeaders,
  isIsolationHostname,
  isolationLabel,
  labelFromHost,
  cookieAccess,
  homeUrl,
  type IsolationConfig,
} from "@/lib/proxy/isolation";
import { buildBrowsePath, survivesNavigation } from "@/lib/proxy/browsePath";
import { isNullBodyStatus } from "@/lib/proxy/response";
import { pageRateLimiter } from "@/lib/proxy/rateLimit";
import { isAllowedTarget, allowedPortsFromEnv } from "@/lib/proxy/targetPolicy";
import {
  relayConcurrencyLimiter,
  ConcurrencyLimitExceededError,
} from "@/lib/proxy/concurrency";
import { navigationLoopGuard, loopGuidanceHtml } from "@/lib/proxy/loopGuard";
import { getClientIp, UNKNOWN_CLIENT_IP } from "@/lib/proxy/clientIp";
import { safeRedirectPath, unlockHtml } from "@/lib/proxy/auth";
import { authorizeRelay } from "@/lib/proxy/authGuard";
import { requestSearch } from "@/lib/proxy/rawUrl";
import { logError } from "@/lib/logger";

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

// ページ遷移（/browse）の中継処理。パス反映形式（/browse/<scheme>/<host>/<path>・#115）と
// 後方互換の ?url= 形式の両ルートが、ターゲット絶対 URL を決定したうえで本モジュールへ委譲する。
// 仕様: docs/spec/features/proxy.md §ページ遷移のパス反映 / §ナビゲーションループの検出

// 上流レスポンスの Set-Cookie をブラウザへ返さず、最終 URL の origin をキーに jar へ
// 格納する（#151 Phase 1）。session が無い経路（後方互換 ?url= GET 等）では何もしない。
function storeRelayCookies(
  session: SessionRef | undefined,
  finalUrl: string,
  responseHeaders: Headers
): void {
  if (!session) return;
  cookieJar.store(session.id, finalUrl, setCookiesFromHeaders(responseHeaders));
}

// ブラウザティアで取得する。Cookie は属性つきで渡し、サイトが削除したものを jar からも消す。
// 追加・更新された Cookie の保存は、中継ティアと同じく呼び出し側の storeRelayCookies が行う。
async function fetchViaBrowser(
  url: string,
  fetchOptions: Parameters<typeof proxyFetch>[1],
  session: SessionRef | undefined
): Promise<Omit<BrowserFetchResult, "removedCookies" | "unchangedCookies">> {
  const { origin } = new URL(url);
  const {
    removedCookies = [],
    unchangedCookies = [],
    ...result
  } = await browserFetch(url, {
    ...fetchOptions,
    cookies: session ? cookieJar.cookies(session.id, origin) : [],
  });
  if (!session) return result;
  cookieJar.remove(session.id, origin, removedCookies);
  // 同じサイトの別の origin（www への転送や https 化）で終わったときは、続く要求がそちらの
  // jar を使う。変わらなかった Cookie も引き継ぐ。
  const final = new URL(result.finalUrl);
  if (final.origin !== origin) {
    cookieJar.remove(
      session.id,
      final.origin,
      removedCookies.filter((c) => cookieBelongsToHost(c, final.hostname))
    );
    cookieJar.storeMissing(session.id, final.href, unchangedCookies);
  }
  return result;
}

// 新規セッションのときだけ、セッション ID を Set-Cookie する（#151 Phase 1）。
function issueSessionCookie(
  session: SessionRef | undefined,
  outHeaders: Headers
): void {
  if (session?.isNew) {
    outHeaders.append(
      "Set-Cookie",
      buildSessionCookie(session.id, BASE_PATH, session.secure)
    );
  }
}

// 中継する応答のヘッダーを組み立てる（サニタイズ・セッション発行・分離モードの追加）。
function pageHeaders(
  upstream: Headers,
  finalUrl: string,
  session: SessionRef | undefined
): Headers {
  const headers = sanitizeHeaders(upstream, finalUrl);
  issueSessionCookie(session, headers);
  if (isolationConfigFromEnv()) isolatePageHeaders(headers, upstream);
  return headers;
}

// 中継先のブラウズ URL へ転送する。通常はアプリ相対（BASE_PATH はリバースプロキシが付け直す）、
// 分離モードでは中継先に割り当てたサブドメインの絶対 URL。
export function browseRedirect(
  targetUrl: string,
  status: number,
  session?: SessionRef
): Response {
  let isolation: IsolationConfig | null;
  try {
    isolation = isolationConfigFromEnv();
  } catch (err) {
    return isolationConfigErrorResponse(err);
  }
  const headers = new Headers({
    Location: isolation
      ? isolatedBrowseUrl(isolation, targetUrl, BASE_PATH)
      : buildBrowsePath(targetUrl, ""),
  });
  issueSessionCookie(session, headers);
  return new Response(null, { status, headers });
}

function isolationConfigErrorResponse(err: unknown): Response {
  logError("[proxy/isolation]", err);
  return htmlResponse("プロキシの設定に誤りがあります。", 500);
}

// 要求のセッションと、中継先へ送る jar の Cookie、転送を追うときの Cookie の扱いを決める（#151 Phase 1）。分離モードでは、
// ほかのサブドメインからの要求に jar を使わない。保存もしないときは session を返さない（#156）。
export function browseSession(
  req: NextRequest,
  targetOrigin: string
): {
  session: SessionRef | undefined;
  jarCookie: string;
  redirectCookies?: ReturnType<typeof redirectCookies>;
} {
  const isolated = isolationConfigFromEnv() !== null;
  const access = isolated
    ? cookieAccess(req.method, req.headers)
    : { send: true, store: true };
  if (!access.store) return { session: undefined, jarCookie: "" };
  const session = resolveSession(req.headers);
  return {
    session,
    jarCookie: access.send
      ? cookieJar.cookieHeader(session.id, targetOrigin)
      : "",
    redirectCookies: redirectCookies(session.id, access),
  };
}

export function errorHtml(message: string): string {
  return `<!DOCTYPE html><html lang="ja"><body style="font-family:sans-serif;padding:2rem">
<h2>エラー</h2><p>${message}</p><a href="/">ホームへ戻る</a></body></html>`;
}

export function htmlResponse(message: string, status: number): Response {
  // プロキシ自身の UI レスポンスには X-Frame-Options: DENY を付与する（#131）。
  return new Response(errorHtml(message), {
    status,
    headers: htmlUiHeaders(),
  });
}

function busyResponse(): Response {
  return htmlResponse(
    "現在アクセスが集中しています。時間をおいて再度お試しください。",
    503
  );
}

// ナビゲーションループ検出時の静的案内ページ（自動遷移を含まない）。
function loopGuidanceResponse(): Response {
  return new Response(loopGuidanceHtml(), {
    status: 200,
    headers: htmlUiHeaders(),
  });
}

// レート制限・ナビゲーションループ検出を行い、打ち切るべきなら Response を返す。
// 続行可能なら null を返す。GET / POST の両ルートで共通利用する。
export function browseGuards(req: NextRequest, parsed: URL): Response | null {
  // 分離モード（#156）では、中継先に割り当てたサブドメインでだけ中継する。違うホストに届いたら
  // 正しいサブドメインへ送る（307 なので POST は本文ごと送り直される）。転送先で改めて検査するため、
  // 認証・レート制限・ループ検出より前に行い、1 回の遷移を二重に数えない。
  let isolation: IsolationConfig | null;
  try {
    isolation = isolationConfigFromEnv();
  } catch (err) {
    return isolationConfigErrorResponse(err);
  }
  if (isolation) {
    if (isIsolationHostname(parsed.hostname, isolation)) {
      return htmlResponse(
        "このアドレスへのアクセスは許可されていません。",
        403
      );
    }
    const label = labelFromHost(req.headers.get("host"), isolation);
    if (label !== isolationLabel(parsed.origin)) {
      return browseRedirect(parsed.href, 307);
    }
  }

  // 任意の共有トークン認証（#148）。有効（PROXY_AUTH_TOKEN 設定時）かつ未認証なら、
  // レート制限等を消費する前にトークン入力フォーム付き 401 を返す。redirect は元の閲覧 URL
  // （アプリ相対・BASE_PATH なし）。解錠後に /unlock がここへ 303 で戻す。
  const auth = authorizeRelay(req.headers);
  if (auth === "limited") {
    return new Response("Too Many Requests", { status: 429 });
  }
  if (auth === "denied") {
    const redirectTo = safeRedirectPath(
      req.nextUrl.pathname + requestSearch(req),
      BASE_PATH
    );
    // 分離モードでは、解錠画面を中継先と同じ origin で出さない。
    if (isolation) {
      const query = new URLSearchParams({ redirect: redirectTo });
      return new Response(null, {
        status: 303,
        headers: {
          Location: homeUrl(isolation, `${BASE_PATH}/unlock?${query}`),
        },
      });
    }
    return new Response(unlockHtml(redirectTo, BASE_PATH), {
      status: 401,
      headers: htmlUiHeaders(),
    });
  }

  const ip = getClientIp(req.headers);
  try {
    pageRateLimiter.check(ip);
  } catch {
    return new Response("Too Many Requests", { status: 429 });
  }
  // 中継先スキーム・ポートの制限（オープンプロキシ乱用対策・#133）。非 http(s)・許可外
  // ポート（既定 80/443・PROXY_ALLOWED_PORTS で追加）は中継せず 403 を返す。
  if (!isAllowedTarget(parsed, allowedPortsFromEnv())) {
    return htmlResponse("このアドレスへのアクセスは許可されていません。", 403);
  }
  // enablejs 等の自己再ナビゲーション無限ループを検出したら、ループを駆動する中継 HTML では
  // なく自動遷移を含まない案内ページを返して打ち切る（429 に達する前に発火）。
  if (navigationLoopGuard.check(ip, parsed)) {
    return loopGuidanceResponse();
  }
  return null;
}

// 自動ティア昇格（#70）の本体。ブラウザティアで取り直し、本文の読み取りまで成功したら
// 応答を組み立てる 4 値を返す。途中で失敗したら null を返し、呼び出し側は中継ティアの
// 応答一式をそのまま使う。
//
// **成功時のみ値を返す形にしているのが要点**（fetchTarget と同型）。呼び出し側の変数を
// 逐次書き換えると、最後の readTextWithLimit で失敗したときに「html は中継ティア・
// それ以外はブラウザティア」という混在応答になる（#253）。
//
// 例外はすべて握り潰して巻き戻す。昇格ブロックは fetchTarget を経由しないため、
// fetchTarget の「SsrfBlockedError / BodyTooLargeError は再 throw して 403 / 413」
// （#144）は適用されない。返す中継ティアの本文は SSRF 検査済みの経路で取得済みであり、
// 上限超過を 413 にしても browserFetch は既に完了していて資源は節約されないため、
// 任意機能（PROXY_BROWSER_AUTO_PROMOTE）の副作用でページが見えなくなる退行を避ける。
// ここで握り潰してよいのは best-effort の昇格に限る。伝播すべきエラー型を足すならここに
// 明示的な例外を書くこと。
// 実装意図: docs/arch/proxy.md §昇格失敗時の巻き戻し（#253）
async function promoteToBrowser(
  href: string,
  fetchOptions: Parameters<typeof proxyFetch>[1],
  session: SessionRef | undefined,
  maxBytes: number
): Promise<{
  res: Response;
  finalUrl: string;
  outHeaders: Headers;
  html: string;
  redirected?: boolean;
} | null> {
  try {
    const { response, finalUrl, redirected } = await fetchViaBrowser(
      href,
      fetchOptions,
      session
    );
    // Cookie の jar 格納は**巻き戻さない**ので、本文読み取りより前に済ませる。browserFetch
    // 自体は成功しており、取得した Cookie はターゲットが正当に発行したもの（Cookie セッション
    // ウォーミングはブラウザティアの意図した機能）。ここから下で失敗しても保存は残す。
    storeRelayCookies(session, finalUrl, response.headers);
    // pageHeaders は新規 Headers を返す（初回の outHeaders には触れない）。
    const outHeaders = pageHeaders(response.headers, finalUrl, session);
    const html = await readTextWithLimit(response, maxBytes);
    // ここまで成功して初めて呼び出し側へ返す（＝差し替えられる）。
    return { res: response, finalUrl, outHeaders, html, redirected };
  } catch (err) {
    // 昇格は best-effort。失敗時は初回の中継ティア応答をそのまま使う（全損にしない）。
    logError("[proxy/auto-promote]", err);
    return null;
  }
}

// 中継ティアを選んでターゲットを取得する。ブラウザティアは SSRF 以外の失敗時に
// 中継ティア（proxyFetch）へフォールバックし、ブラウザ依存で全損にしない（#69）。
async function fetchTarget(
  url: string,
  fetchOptions: Parameters<typeof proxyFetch>[1],
  useBrowser: boolean,
  session: SessionRef | undefined
): Promise<ProxyFetchResult & Pick<BrowserFetchResult, "redirected">> {
  if (!useBrowser) return proxyFetch(url, fetchOptions);
  try {
    return await fetchViaBrowser(url, fetchOptions, session);
  } catch (err) {
    // SSRF ブロックは 403 として扱うため伝播させる。
    if (err instanceof SsrfBlockedError) throw err;
    // DOM サイズ上限超過（#144）は中継ティアへフォールバックせず 413 として扱うため伝播させる
    // （フォールバックすると上限超過の中継先を別経路で再取得することになり挙動が揃わない）。
    if (err instanceof BodyTooLargeError) throw err;
    logError("[proxy/browser-fallback]", err);
    return proxyFetch(url, fetchOptions);
  }
}

// proxyFetch とレスポンス処理（HTML 書き換え・サニタイズ・ステータス中継）を
// GET / POST で共通化する。SSRF・到達不能のエラー処理もここに集約する。
// useBrowser が true の GET はブラウザバック中継へ昇格する（POST は常に false）。
// allowAutoPromote が true（GET のみ）の場合、中継ティアの結果が崩れ/チャレンジなら
// browserFetch で自動再取得する（#70）。
export async function relayBrowse(
  parsed: URL,
  fetchOptions?: Parameters<typeof proxyFetch>[1],
  useBrowser = false,
  allowAutoPromote = false,
  ip = UNKNOWN_CLIENT_IP,
  session?: SessionRef
): Promise<Response> {
  // 同時接続数の制限（#133）。スロットを確保し、レスポンス構築後に finally で解放する
  // （ストリーム透過本文の転送中は計上しない）。ip は呼び出し元（route）が getClientIp で解決して渡す。
  let release: () => void;
  try {
    release = relayConcurrencyLimiter.acquire(ip);
  } catch (err) {
    if (err instanceof ConcurrencyLimitExceededError) {
      return err.scope === "global"
        ? busyResponse()
        : htmlResponse(
            "リクエストが多すぎます。時間をおいて再度お試しください。",
            429
          );
    }
    throw err;
  }

  try {
    // 転送はサーバーで追わず、ブラウザに渡す。Cookie の選択と、ページ内の通信の宛先は、どれも閲覧
    // ページの URL から決まるため、URL と内容がずれると、転送前のサイトへ届く。ブラウザを経由すると
    // 変わってしまう URL だけは、サーバーが追う。分離モードでは、別の origin の内容をこのサブドメインで
    // 出さないため（#156）に渡し、同じ origin の中は追う。
    const isolated = isolationConfigFromEnv() !== null;
    fetchOptions = {
      ...fetchOptions,
      stopAtRedirect: (from, to) =>
        isolated ? !sameOrigin(from, to) : survivesNavigation(to),
    };
    let res: Response;
    let finalUrl: string;
    let redirect: ProxyFetchResult["redirect"];
    let redirected: boolean | undefined;
    try {
      ({
        response: res,
        finalUrl,
        redirect,
        redirected,
      } = await fetchTarget(parsed.href, fetchOptions, useBrowser, session));
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return htmlResponse("アクセスできない URL です。", 403);
      }
      // ブラウザティアの DOM サイズ上限超過（#144）。展開後経路（下の catch）の 413 と
      // メッセージ・ステータスを揃える。
      if (err instanceof BodyTooLargeError) {
        return htmlResponse("ページのサイズが大きすぎます。", 413);
      }
      if (err instanceof FetchTimeoutError) {
        // タイムアウト以外の上流失敗もここに丸められる。原因は cause 連鎖に入っている
        // ため、ログへ出さないと切り分けができない（#236）。
        logError("[proxy/browse]", err);
        return htmlResponse("サイトに接続できませんでした。", 502);
      }
      // DNS 解決失敗など、その他の予期しないエラー
      logError("[proxy/browse]", err);
      return htmlResponse("サイトへの接続に失敗しました。", 502);
    }

    const contentType = res.headers.get("content-type") ?? "";
    // 中継 Cookie はブラウザへ返さず、リダイレクト追従後の最終 URL の origin（書き換え基準
    // baseUrl と揃える。#42）をキーに jar へ格納する（#151 Phase 1）。新規セッションなら
    // セッション ID の Cookie を発行する。
    storeRelayCookies(session, finalUrl, res.headers);
    if (redirect) {
      await res.body?.cancel().catch(() => {});
      return browseRedirect(redirect.url, redirect.status, session);
    }
    // ブラウザティアは転送もページ内の移動も自分で追うため、最終 URL で判定する。同じ origin の中の
    // 移動は、中継先が転送したときだけ渡す。SPA が URL を書き換えただけなら、取り直すと遅くなる。
    const movedTo = (url: string, redirected?: boolean) => {
      if (isolated) return !sameOrigin(url, parsed.href);
      if (!survivesNavigation(url)) return false;
      const moved = redirected && url.split("#")[0] !== parsed.href;
      return moved || !sameOrigin(url, parsed.href);
    };
    if (movedTo(finalUrl, redirected)) {
      return browseRedirect(finalUrl, 302, session);
    }
    let outHeaders = pageHeaders(res.headers, finalUrl, session);

    try {
      // 204/304 などボディを持てないステータスはボディを null にして中継する
      // （ボディ付きで Response を構築すると例外になり 500 クラッシュするため）。
      if (isNullBodyStatus(res.status)) {
        return new Response(null, { status: res.status, headers: outHeaders });
      }

      if (!contentType.includes("text/html")) {
        return new Response(res.body, {
          status: res.status,
          headers: outHeaders,
        });
      }

      // 書き換えのため HTML を全量バッファするが、巨大レスポンスによる OOM を防ぐためサイズ
      // 上限を課す（超過は BodyTooLargeError → 413。#134）。
      const maxBytes = maxBufferBytesFromEnv();
      let html = await readTextWithLimit(res, maxBytes);

      // 自動ティア昇格（#70）: 中継ティアの結果が崩れ/チャレンジなら browserFetch で再取得する。
      // allowlist で既にブラウザティア（useBrowser）の場合・POST（allowAutoPromote=false）は対象外。
      // 同一 host+path の再昇格は promotionGuard が抑止し、二重取得コストの無限ループを防ぐ。
      if (
        allowAutoPromote &&
        !useBrowser &&
        autoPromoteEnabledFromEnv() &&
        (await shouldPromoteInWorker(html, res.status, contentType, ip)) &&
        promotionGuard.tryPromote(parsed)
      ) {
        const promoted = await promoteToBrowser(
          parsed.href,
          fetchOptions,
          session,
          maxBytes
        );
        // 昇格結果は 4 つまとめて差し替える。途中で失敗した場合は promoteToBrowser が
        // null を返し、中継ティアの応答一式がそのまま使われる（混在させない。#253）。
        if (promoted) {
          ({ res, finalUrl, outHeaders, html } = promoted);
          if (movedTo(finalUrl, promoted.redirected)) {
            return browseRedirect(finalUrl, 302, session);
          }
        }
      }

      // baseUrl はリダイレクト追従後の最終 URL を用いる（#42）。
      const rewritten = await rewriteHtmlInWorker(
        html,
        finalUrl,
        isolationConfigFromEnv(),
        ip
      );
      outHeaders.set("Content-Type", "text/html; charset=utf-8");
      return new Response(rewritten, {
        status: res.status,
        headers: outHeaders,
      });
    } catch (err) {
      // 本文が上限超過なら 413（メモリ枯渇 DoS 対策。#134）。
      if (err instanceof BodyTooLargeError) {
        return htmlResponse("ページのサイズが大きすぎます。", 413);
      }
      if (err instanceof RewriteBusyError) return busyResponse();
      // 書き換えていない HTML は返さない（利用者のブラウザが中継先へ直接つながる）。
      if (err instanceof RewriteLimitError) {
        logError("[proxy/browse-render]", err);
        return htmlResponse(
          "ページの処理に必要な時間かメモリが上限を超えたため、表示できません。",
          502
        );
      }
      // ボディ読取り・変換・Response 構築中の予期しない例外は 500 ではなく 502 で返す
      logError("[proxy/browse-render]", err);
      return htmlResponse("サイトの読み込みに失敗しました。", 502);
    }
  } finally {
    // 上流取得〜レスポンス構築までを 1 スロットとして計上し、ここで解放する（#133）。
    release();
  }
}

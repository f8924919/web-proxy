// 注入スクリプトに埋め込む純粋関数。サーバー側（テスト）からも同じものを使う。
//
// injectedHelpers を丸ごと toString() して埋め込む。サーバー側の最小化は関数名を変えるので、
// 関数を 1 つずつ埋め込むと、関数どうしの呼び出しが未定義の名前になる（#387）。
// そのため injectedHelpers の中からは、外側の変数・関数・import を参照しない。
// 使えるのは、ブラウザと Node に共通のグローバル（URL など）だけ。
// 検査: npm run test:build（本番ビルドの注入スクリプトを動かす）
export function injectedHelpers() {
  // URL を読み書きする小さな純関数群。
  // クリック横取り・GET フォーム横取りの両方が、パス反映ナビ形式（/browse/<scheme>/<host>/<path>・
  // #115）と後方互換（…/browse?url=）の両方から「現ターゲット」「振り向け先プレフィックス」を
  // 一貫して導出するために共有する。

  // 閲覧ページ／action URL から、パス反映ナビのプレフィックス（BASE_PATH 込みの …/browse/）を返す。
  // パス反映: …/browse/ マーカーまで。後方互換: 末尾が /browse なら + "/"。導出不能なら null。
  function browseNavPrefix(pageUrl: string): string | null {
    let p: URL;
    try {
      p = new URL(pageUrl);
    } catch {
      return null;
    }
    const MARKER = "/browse/";
    const idx = p.pathname.indexOf(MARKER);
    if (idx !== -1) return p.pathname.slice(0, idx + MARKER.length);
    if (/\/browse$/.test(p.pathname)) return p.pathname + "/";
    return null;
  }

  // proxy ナビ URL（パス反映 …/browse/<scheme>/<host>/<path> または後方互換 …/browse?url=）から
  // ターゲット絶対 URL を復元する。復元不能なら null。
  function extractBrowseTarget(browseUrl: string): string | null {
    let u: URL;
    try {
      u = new URL(browseUrl);
    } catch {
      return null;
    }
    const MARKER = "/browse/";
    const idx = u.pathname.indexOf(MARKER);
    if (idx !== -1) {
      const rest = u.pathname.slice(idx + MARKER.length);
      const fs = rest.indexOf("/");
      if (fs === -1) return null;
      const scheme = rest.slice(0, fs);
      if (scheme !== "http" && scheme !== "https") return null;
      const after = rest.slice(fs + 1);
      const hs = after.indexOf("/");
      const host = hs === -1 ? after : after.slice(0, hs);
      if (!host) return null;
      const path = hs === -1 ? "" : after.slice(hs);
      try {
        return new URL(scheme + "://" + host + path + u.search).href;
      } catch {
        return null;
      }
    }
    return u.searchParams.get("url");
  }

  // 絶対 URL を、与えたプレフィックス（…/browse/）配下のパス反映ナビ形式に組み立てる。
  // percent-encoding を保持する（WHATWG URL の pathname/search をそのまま連結）。
  function buildBrowseDest(absoluteUrl: string, prefix: string): string | null {
    let u: URL;
    try {
      u = new URL(absoluteUrl);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const scheme = u.protocol.replace(/:$/, "");
    return prefix + scheme + "/" + u.host + u.pathname + u.search + u.hash;
  }

  // GET フォーム送信の振り向け先を決定する純粋関数。
  // パス反映ナビ形式（#115）ではターゲットがパス部に残り GET 送信でも失われないが、SPA の自前
  // submit ハンドラによる後勝ち遷移（#93）を阻止するため横取りは維持する。ターゲットを復元し、
  // そのクエリをフォーム項目で置き換えてパス反映ナビ形式 /browse/<scheme>/<host>/<path>?<再構築>
  // を組み立てる。横取り不要（GET 以外・ターゲット復元不可）なら null を返す。
  // 仕様: docs/spec/features/proxy.md §GET フォーム送信の横取り
  function buildGetFormDestination(
    method: string,
    action: string,
    pageUrl: string,
    entries: [string, string][]
  ): string | null {
    if ((method || "get").toLowerCase() !== "get") return null;

    // action（書き換え済みナビ URL）を閲覧ページ URL で解決して読む。
    let browseRef: string;
    try {
      browseRef = new URL(action || pageUrl, pageUrl).href;
    } catch {
      return null;
    }

    let targetStr = extractBrowseTarget(browseRef);
    let prefix = browseNavPrefix(browseRef);
    if (!targetStr || !prefix) {
      // action が proxy ナビ URL でない場合の復元。
      //  (1) 閲覧ページ（プロキシ）と別オリジンの絶対 http(s) URL（React 等のハイドレーションで
      //      実サイト URL へ復元された action 等。#164）は、その URL 自体を実ターゲットとして
      //      直接 proxify する。プレフィックスは閲覧ページから導出する。
      //  (2) それ以外（同一オリジンのルート相対 action・action 無し等）は閲覧ページ自身から復元する。
      const pagePrefix = browseNavPrefix(pageUrl);
      let ref: URL | null = null;
      let pageOrigin: string | null = null;
      try {
        ref = new URL(browseRef);
        pageOrigin = new URL(pageUrl).origin;
      } catch {
        ref = null;
      }
      if (
        ref &&
        pagePrefix &&
        ref.origin !== pageOrigin &&
        (ref.protocol === "http:" || ref.protocol === "https:")
      ) {
        targetStr = ref.href;
        prefix = pagePrefix;
      } else {
        targetStr = extractBrowseTarget(pageUrl);
        prefix = pagePrefix;
      }
    }
    if (!targetStr || !prefix) return null;

    let target: URL;
    try {
      target = new URL(targetStr);
    } catch {
      return null;
    }

    // ターゲットのクエリ全体をフォーム項目で置き換える（GET 送信の本来の挙動を再現）。
    const params = new URLSearchParams();
    for (const [k, v] of entries) params.append(k, v);
    target.search = params.toString();

    return buildBrowseDest(target.href, prefix);
  }

  // クリックによるナビゲーションの振り向け先を決定する純粋関数。
  // サーバー側 rewriteHtml の <a href> 書き換えは初期 HTML のみが対象で、(1) JS が動的描画した
  // リンク（生の絶対/相対 URL）、(2) SPA ルーターが onClick で横取りする <a> クリックは、いずれも
  // 実サイトへ離脱する。これを補い、クリック先をパス反映ナビ形式（/browse/<scheme>/<host>/<path>・
  // #115）へ振り向ける。返り値は遷移先パス（BASE_PATH 込みのプレフィックスを再利用）、横取り
  // しない場合は null。
  //   - 外部オリジンの絶対 URL（プロトコル相対含む）→ 当該 URL をパス反映ナビ形式へ
  //   - 既に書き換え済みの proxy ナビリンク（パス反映 …/browse/<scheme>/… or 後方互換 …/browse?url=）
  //     → その path+search+hash をそのまま返す（SPA ルーターに奪われる前にフルナビゲーション）
  //   - その他の同一オリジン（/articles/… ・クエリのみ相対 ?q=… 等）→ 現ターゲットを base に
  //     解決し直してパス反映ナビ形式へ（#114）
  //   - # 同一ページアンカー・非 http スキーム・ターゲット復元不可は null
  // 仕様: docs/spec/features/proxy.md §クライアント側ナビゲーションの横取り
  function buildClickNavDestination(
    href: string,
    pageUrl: string
  ): string | null {
    if (!href || href.charAt(0) === "#") return null;
    let page: URL;
    let dest: URL;
    try {
      page = new URL(pageUrl);
      // ブラウザが実際に遷移する先（href を閲覧ページ基準で解決）。
      dest = new URL(href, pageUrl);
    } catch {
      return null;
    }
    // http(s) 以外（javascript:/mailto:/tel:/data: 等）は素通し。
    if (dest.protocol !== "http:" && dest.protocol !== "https:") return null;

    if (dest.origin === page.origin) {
      // 既に書き換え済みの proxy ナビリンクはそのままフルナビゲーション。
      //  - パス反映形式: /browse/ マーカー直後が有効な scheme（http/https）の真の中継リンク。
      //    extractBrowseTarget が復元できること（non-null）で判定し、ターゲット自身の
      //    /browse/foo のようなルート相対リンク（復元不能＝400 になる）を誤って素通ししない。
      //    クエリのみ相対 ?q=… がパス反映ページでネイティブ解決され同形に着地したケースも含む。
      //  - 後方互換形式: 末尾が /browse かつ url= を持つ（#114。url= 無しの ?q=… は素通しせず
      //    下の target 基準解決へ流す）。
      const destIsReflect =
        dest.pathname.indexOf("/browse/") !== -1 &&
        extractBrowseTarget(dest.href) !== null;
      const destIsLegacy =
        /\/browse$/.test(dest.pathname) && dest.searchParams.has("url");
      if (destIsReflect || destIsLegacy) {
        return dest.pathname + dest.search + dest.hash;
      }
      // それ以外（/articles/… のルート相対・相対、クエリのみ相対 ?q=… 等）は、現ターゲットを
      // base に解決し直してパス反映ナビ形式へ振り向ける。
      const target = extractBrowseTarget(pageUrl);
      if (!target) return null;
      let real: URL;
      try {
        real = new URL(href, target);
      } catch {
        return null;
      }
      if (real.protocol !== "http:" && real.protocol !== "https:") return null;
      const prefix = browseNavPrefix(pageUrl);
      if (!prefix) return null;
      return buildBrowseDest(real.href, prefix);
    }
    // 外部オリジンの絶対 URL（プロトコル相対含む）。
    const prefix = browseNavPrefix(pageUrl);
    if (!prefix) return null;
    return buildBrowseDest(dest.href, prefix);
  }

  // Navigation API（window.navigation）の navigate イベントで、プロキシ枠を外れる同一オリジンの
  // プログラム遷移を、現ターゲット基準のパス反映ナビ形式へ復元する振り向け先を決める純粋関数。
  // location.replace('/') 等の location.* 駆動遷移は setter 自体がフック不能だが、その結果生じる
  // navigation は navigate イベントとして捕捉・キャンセルできる。プロキシ配下では サイトが意図する
  // 自オリジン相対パス（例 '/'）が proxy origin 直下へ解決され、コミットされると location が browse
  // コンテキスト（ターゲット origin）を喪失して以降のルート相対リクエストが離脱するため、ここで
  // 現ターゲット基準のパス反映ナビ形式へ復元する。介入しない場合は null を返す:
  //   - クロスオリジンの dest（同一オリジン＝プロキシ枠内に解決された遷移のみ扱う）
  //   - 既にプロキシ枠を保持している遷移（パス反映 …/browse/<scheme>/<host>/… ＝復元可能）
  //   - プロキシ自前のインフラ資産パス（/api/proxy・/_next/・/sw.js 等）。ホーム '/' は除外しない
  //     （サイトのルート離脱＝最も多い離脱パターンを捕捉するため）
  // userInitiated 判定・現在地との一致によるループ防止（cancel）は注入スクリプト側（navigate イベント・live location 依存）で行う。
  // 仕様: docs/spec/features/proxy.md §Navigation API 駆動の離脱の復元（#172）
  function buildNavApiRedirect(
    destUrl: string,
    pageUrl: string
  ): string | null {
    let dest: URL;
    let page: URL;
    try {
      dest = new URL(destUrl);
      page = new URL(pageUrl);
    } catch {
      return null;
    }
    // 同一オリジン（プロキシ枠内へ解決された遷移）のみ扱う。
    if (dest.origin !== page.origin) return null;
    // 既にプロキシ枠を保持している遷移（パス反映 …/browse/<scheme>/<host>/…）は介入しない。
    if (extractBrowseTarget(dest.href) !== null) return null;
    // プロキシ自前のインフラ資産パスは触らない（ホーム '/' は除外しない）。/_next/* は
    // ターゲット（Next.js 製サイト）側の資産のため自前から除外する（#102 を #178 で一般化。
    // isProxyOwnPath と整合）。
    const p = dest.pathname;
    if (
      p === "/sw.js" ||
      p === "/unlock" ||
      p === "/favicon.ico" ||
      p === "/api/proxy" ||
      p.startsWith("/api/proxy/")
    ) {
      return null;
    }
    // browse コンテキストを失っている → クリック横取りと同一規則で現ターゲット基準のパス反映へ。
    return buildClickNavDestination(p + dest.search + dest.hash, pageUrl);
  }

  // 横取りしてはいけないプロキシ自前ルートか判定する（BASE_PATH を取り除いた上で判定）。
  // public/sw.js の同名関数と対の規則（SW は importScripts 不可のためロジック共有できず、
  // 両ファイルに同等実装を持つ。差分が出ないよう対で保守する）。
  // 仕様: docs/spec/features/proxy.md §実行時リクエスト横取りシム（SW 非依存・#124）
  function isProxyOwnPath(pathname: string, basePath: string): boolean {
    let p = pathname;
    if (basePath && p.startsWith(basePath)) {
      p = p.slice(basePath.length) || "/";
    }
    if (p === "" || p === "/") return true; // ホーム
    if (p === "/sw.js") return true;
    if (p === "/unlock") return true; // 共有トークン認証の解錠ルート（#148）
    // 完全一致＋パス境界で判定（ターゲット側の /browser や /api/proxyData を誤判定しない）
    if (p === "/browse" || p.startsWith("/browse/")) return true;
    if (p === "/api/proxy" || p.startsWith("/api/proxy/")) return true;
    // /_next/* は自前ルート扱いにしない（#102 の /_next/image 特例を #178 で一般化）。
    // ターゲット（Next.js 製サイト）の image・static チャンク・data をターゲット origin へ
    // 解決させる。ターゲット不明ページでは呼び出し側が素通しに落とす。
    if (p === "/favicon.ico") return true;
    return false;
  }

  // 実行時リクエスト（fetch / XHR）の URL を /api/proxy/<scheme>/<host>/<path> 形式の
  // 振り向け先へ書き換える。SW の rewriteRequestUrl（public/sw.js）と同一規則。
  // クロスオリジン絶対 URL はそのまま中継、同一オリジンの非自前パスは閲覧ページから
  // ターゲット origin を復元して解決、自前ルート・非 http(s)・復元不能は null（素通し）。
  // 仕様: docs/spec/features/proxy.md §実行時リクエスト横取りシム（SW 非依存・#124）
  function buildRequestInterceptUrl(
    requestUrl: string,
    pageUrl: string,
    swOrigin: string,
    basePath: string
  ): string | null {
    let req: URL;
    try {
      req = new URL(requestUrl, pageUrl);
    } catch {
      return null;
    }
    // http(s) 以外（data:/blob:/javascript: 等）は素通し。
    if (req.protocol !== "http:" && req.protocol !== "https:") return null;

    const toProxy = (u: URL): string =>
      basePath +
      "/api/proxy/" +
      u.protocol.replace(/:$/, "") +
      "/" +
      u.host +
      u.pathname +
      u.search +
      u.hash;

    // クロスオリジンの絶対 URL → そのまま中継
    if (req.origin !== swOrigin) return toProxy(req);

    // 同一オリジン: 自前ルートは横取りしない
    if (isProxyOwnPath(req.pathname, basePath)) return null;

    // 同一オリジンの非自前パス（ルート絶対パス等）→ ターゲット origin に解決
    const target = extractBrowseTarget(pageUrl);
    if (!target) return null;
    let targetOrigin: string;
    try {
      targetOrigin = new URL(target).origin;
    } catch {
      return null;
    }
    let path = req.pathname;
    if (basePath && path.startsWith(basePath)) {
      path = path.slice(basePath.length) || "/";
    }
    let resolved: URL;
    try {
      resolved = new URL(path + req.search + req.hash, targetOrigin);
    } catch {
      return null;
    }
    return toProxy(resolved);
  }

  // 動的挿入・代入された要素のリソース属性（src/href/srcset/poster）の値を、サーバー側 rewriteHtml と
  // 同一規則で中継 URL へ書き換える純粋関数（#174）。書き換え後の文字列を返す。書き換え不要・不可
  // （対象外タグ/属性・非リソース link・既にプロキシ枠・復元不能・非 http(s)・空値）は null。
  //  - iframe[src]: ナビ扱い → /browse（buildClickNavDestination）
  //  - script/img/source/video/audio[src]・link[href]（resource rel のみ）: /api/proxy（buildRequestInterceptUrl）
  //  - img/source[srcset]: 各候補を /api/proxy（記述子は保持。1 つも変わらなければ null）
  //  - video[poster]: /api/proxy（#183）
  // rel は <link> の rel 属性（他要素では ""）。srcset 解析は rewriteSrcset と同方式。
  // 仕様: docs/spec/features/proxy.md §動的挿入要素の src 横取り（SW 非依存・#174）
  function buildElementSrcRewrite(
    tagName: string,
    attr: string,
    value: string,
    rel: string,
    pageUrl: string,
    swOrigin: string,
    basePath: string
  ): string | null {
    if (!value) return null;
    const tag = tagName.toLowerCase();

    // iframe[src] はナビゲーション扱い（/browse）。
    if (tag === "iframe" && attr === "src") {
      return buildClickNavDestination(value, pageUrl);
    }

    // アセット系の対象 (tag, attr) のみ受け付ける。
    const isAssetSrc =
      attr === "src" &&
      (tag === "img" ||
        tag === "source" ||
        tag === "video" ||
        tag === "audio" ||
        tag === "script");
    const isSrcset = attr === "srcset" && (tag === "img" || tag === "source");
    const isLinkHref = attr === "href" && tag === "link";
    const isVideoPoster = attr === "poster" && tag === "video"; // #183
    if (!isAssetSrc && !isSrcset && !isLinkHref && !isVideoPoster) return null;

    // <link> は fetch されるリソース rel のみ（canonical / alternate 等は対象外）。
    // icon 系 / manifest はブラウザ UI が SW を経由せず直接取得するため書き換え対象（#189）。
    if (isLinkHref) {
      const rels = (rel || "").toLowerCase().split(/\s+/);
      const RESOURCE_RELS = [
        "stylesheet",
        "preload",
        "modulepreload",
        "prefetch",
        "icon",
        "apple-touch-icon",
        "apple-touch-icon-precomposed",
        "mask-icon",
        "manifest",
      ];
      if (!rels.some((r) => RESOURCE_RELS.includes(r))) return null;
    }

    if (isSrcset) {
      // rewriteSrcset と同方式で候補を分解し、各 URL を buildRequestInterceptUrl で書き換える。
      const isWs = (c: string) =>
        c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
      const out: string[] = [];
      let changed = false;
      let pos = 0;
      const len = value.length;
      while (pos < len) {
        while (pos < len && (isWs(value[pos]) || value[pos] === ",")) pos++;
        if (pos >= len) break;
        const urlStart = pos;
        while (pos < len && !isWs(value[pos])) pos++;
        let url = value.slice(urlStart, pos);
        let descriptor = "";
        if (url.endsWith(",")) {
          url = url.replace(/,+$/, "");
        } else {
          while (pos < len && isWs(value[pos])) pos++;
          const descStart = pos;
          while (pos < len && value[pos] !== ",") pos++;
          descriptor = value.slice(descStart, pos).trim();
          if (pos < len) pos++;
        }
        const r = buildRequestInterceptUrl(url, pageUrl, swOrigin, basePath);
        const rewritten = r ?? url;
        if (r) changed = true;
        out.push(descriptor ? `${rewritten} ${descriptor}` : rewritten);
      }
      return changed ? out.join(", ") : null;
    }

    // script/img/source/video/audio[src]・link[href]・video[poster] → /api/proxy。
    return buildRequestInterceptUrl(value, pageUrl, swOrigin, basePath);
  }

  // fetch の input（string / URL / Request）から URL 文字列を取り出す。取り出せなければ null。
  // URL オブジェクトは .url を持たない（.href を使う）ため、Request の .url と区別して扱う。
  // 仕様: docs/spec/features/proxy.md §実行時リクエスト横取りシム（SW 非依存・#124）
  function fetchInputUrl(input: unknown): string | null {
    if (typeof input === "string") return input;
    if (typeof URL !== "undefined" && input instanceof URL) return input.href;
    if (input && typeof (input as { url?: unknown }).url === "string") {
      return (input as { url: string }).url;
    }
    return null;
  }

  return {
    browseNavPrefix,
    extractBrowseTarget,
    buildBrowseDest,
    buildGetFormDestination,
    buildClickNavDestination,
    buildNavApiRedirect,
    isProxyOwnPath,
    buildRequestInterceptUrl,
    buildElementSrcRewrite,
    fetchInputUrl,
  };
}

// 注入スクリプトの先頭に置く。H.<関数名> で使う（プロパティ名は最小化で変わらない）。
export const INJECTED_HELPERS_JS = `var H=(${injectedHelpers.toString()})();`;

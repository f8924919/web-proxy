# プロキシシステム アーキテクチャ

> 関連仕様: [プロキシ機能仕様](../spec/features/proxy.md) / [ブラウズ画面仕様](../spec/screens/browse.md)

[← 目次](index.md)

---

## モジュール構成

```
src/
├── app/
│   ├── browse/
│   │   ├── route.ts          # ブラウズ Route Handler（後方互換 ?url=・GET は 307 でパス反映へ・POST 中継）
│   │   └── [...slug]/
│   │       └── route.ts      # ブラウズ Route Handler（パス反映形式 /browse/<scheme>/<host>/<path>・正本。#115）
│   └── api/
│       └── proxy/
│           ├── route.ts            # アセット中継 Route Handler（旧 ?url= 形式・後方互換）
│           └── [...slug]/
│               └── route.ts        # アセット中継 Route Handler（パス反映形式 /api/proxy/<scheme>/<host>/<path>。#100）
├── lib/
│   └── proxy/
│       ├── fetch.ts          # SSRF チェック付き fetch
│       ├── browserFetch.ts   # ヘッドレスブラウザ中継（ブラウザバック中継・ティア判定・Cookie ウォーミング）
│       ├── egressFilter.ts   # 自前 Chromium の通信を検査するローカルプロキシ（出口フィルタ）
│       ├── rewrite.ts        # HTML / CSS URL 書き換え（SW 登録・GET フォーム横取り（keydown(Enter)・絶対クロスオリジン action 含む。#164）・クリックナビ横取り（history.pushState/replaceState 上書き・Navigation API navigate 横取り含む。#172）・document.domain シム・実行時リクエスト横取りシム（pg() フォールバック含む。#172／動的挿入要素の src 横取り＝buildElementSrcRewrite 含む。#174）<script> 注入含む）
│       ├── rewritePool.ts    # HTML の処理を別スレッドで行い、時間とメモリの上限で打ち切る
│       ├── startRewriteWorker.ts / rewriteWorker.ts / rewriteTask.ts # 別スレッドの起動・入口・処理の本体
│       ├── injectedHelpers.ts # 注入スクリプトに埋め込む純粋関数（1 つの関数にまとめて埋め込む。#387）
│       ├── proxyPath.ts      # アセット中継 URL スキーム（パス反映）の組み立て・復元（純粋関数。#100）
│       ├── browsePath.ts     # ブラウズ URL スキーム（パス反映）の組み立て・復元（純粋関数。#115）
│       ├── rawUrl.ts         # 要求のクエリを、届いた形のまま取り出す（src/instrumentation.ts が起動時に登録）
│       ├── relayAsset.ts     # アセット中継の共通処理（両 route が共有。中継・CORS・OPTIONS）
│       ├── browseRelay.ts    # ブラウズ中継の共通処理（両 route が共有。ティア選択・ループ検出・HTML 書き換え）
│       ├── headers.ts        # レスポンスヘッダー処理・認証ヘッダー転送
│       ├── cookieJar.ts      # サーバー側 Cookie jar（中継 Cookie をクライアントへ返さず origin 別保持・#151 Phase 1）
│       ├── isolation.ts      # サブドメインによる origin 分離（割り当て・要求元の判定・応答ヘッダー。#156）
│       ├── clientIp.ts       # クライアント IP 解決（レート制限のキー）
│       ├── rateLimit.ts      # インメモリ レート制限（ページ/アセット別バケット）
│       ├── authGuard.ts      # 共有トークンの検証と、誤りの回数制限
│       ├── formBody.ts       # /unlock の本文の読み取り（大きさの上限）
│       ├── targetPolicy.ts   # 中継対象スキーム・ポート制限（オープンプロキシ乱用対策・#133）
│       ├── concurrency.ts    # 同時接続数の制限（グローバル/IP 単位・#133）
│       ├── loopGuard.ts      # ナビゲーションループ検出（enablejs 自己再ナビ対策）
│       ├── promotion.ts      # ヒューリスティック自動ティア昇格（崩れ/チャレンジ検出・再昇格抑止）
│       ├── rbi.ts            # RBI フォールバック判定（第三ティア。設計案＋モック PoC・relayBrowse 未配線・#193）
│       └── response.ts       # nullBodyStatus 判定・相対リダイレクト生成ユーティリティ
└── ...

public/
└── sw.js                     # 実行時リクエスト横取り Service Worker
```

---

## Route Handler: `src/app/browse/route.ts` ＋ `src/app/browse/[...slug]/route.ts`

**役割**: ブラウズ画面の生 HTML レスポンスを返す。React を介さない。パス反映形式 `/browse/<scheme>/<host>/<path>`（`[...slug]/route.ts`・正本。#115）が中継の本体で、後方互換 `/browse?url=`（`route.ts`）は GET をパス反映 URL へ 307 リダイレクトし、POST のみ直接中継する。中継・レスポンス処理・ループ検出は共通処理 `src/lib/proxy/browseRelay.ts`（`relayBrowse` / `browseGuards`）へ委譲し、両 route が共有する。

### パス反映ルート `[...slug]/route.ts`（正本・#115）

`browsePath.ts` の純粋関数 `targetFromBrowsePath(pathname, search)` で `/browse/<scheme>/<host>/<path>` からターゲット絶対 URL を復元する（percent-encoding を保つため `req.nextUrl.pathname`（生）から復元）。復元不能なら 400。以降は下記 GET / POST フローの 3 以降と同じ。閲覧ページの `location` がターゲットを反映するため、ターゲット SPA が `location` を読んで再構築するリンクが proxy 専用パラメータで汚染されない（[機能仕様 §ページ遷移のパス反映](../spec/features/proxy.md#ページ遷移のパス反映115)）。

> 末尾スラッシュ（ターゲット root `path="/"`）の URL `…/browse/https/host/` を Next 既定の trailing-slash 正規化が 308 で剥がすと、その Location が BASE_PATH を失いリバースプロキシ配下で 404 になる（#74 と同類）。`next.config.mjs` の `skipTrailingSlashRedirect: true` で無効化し、catch-all ルートが末尾スラッシュ有無を直接処理する。

### クエリをそのまま渡す（`rawUrl.ts`・`src/instrumentation.ts`）

Next.js は、クエリをオブジェクトに分解し、組み立て直した URL を `req.nextUrl` に入れる。UTF-8 でない値は置換文字になり、数字の名前は先頭へ移る。元の URL はルートから見えない。

`src/instrumentation.ts` が、起動時に Node の `http.server.request.start`（`node:diagnostics_channel`）を購読し、要求を受けた時点の URL を内部ヘッダー `x-pxy-raw-url` に写す（`keepRawUrl`）。両ルートと、解錠後の戻り先は、`requestSearch(req)` でここからクエリを読む。クライアントが同じ名前で送った値は上書きされ、中継先へは渡さない（`headers.ts`）。ヘッダーが無ければ `req.nextUrl.search` に戻る。

- **`proxy.ts`（ミドルウェア）を使わない理由**: 元の URL は得られるが、Next.js が要求の本文を複製し、上限（既定 10MB）を超えた分を切り捨てる。大きなファイルの送信が壊れる。
- **起動の直後**: 登録は、起動の表示（`Ready`）と並行して行われる。その前に届いた要求（実測で、表示から約 55ms まで）は、`req.nextUrl.search` を使う。クライアントが同じ名前のヘッダーを付けていれば、上書きされずにその値のクエリを使うが、変わるのは本人の要求のクエリだけで、宛先の検査には影響しない。
- **パスは対象外**: UTF-8 でない `%XX` を含むパスは、ルートへ届く前に Next.js が `500` にする。

検査は `tests/artifact/query.test.mjs`。ルートを直接呼ぶ Jest では、この変化は起きない。

### 後方互換ルート `route.ts`（?url=）

- **GET**: `searchParams.get('url')` を取得。null は案内ページ(200)、パース失敗・非 http(s) は 400。url があれば `buildBrowsePath(url, BASE_PATH)` で組み立てたパス反映 URL へ **307 リダイレクト**する（上流取得・レート制限・ループ検出はリダイレクト先で行い二重計上しない）。外部リンク・ブックマーク・アドレスバー入力経由でも最終的に `location` をクリーンにする。
- **POST**: パス反映へのリダイレクトは行わず、従来どおり `?url=` を直接中継する（下記 POST フロー）。

### 処理フロー（GET・パス反映ルート / 旧ルートのリダイレクト先）

```
1. （[...slug]）targetFromBrowsePath(nextUrl.pathname, requestSearch(req)) でターゲット復元 → 復元不能なら 400
2. （旧ルート GET）url が null → 案内ページ(200)。あればパス反映 URL へ 307 リダイレクト
3. browseGuards(req, parsed): pageRateLimiter.check(getClientIp(headers)) → 超過なら 429
3b. isAllowedTarget(parsed, allowedPortsFromEnv()) → スキーム非 http(s)・許可外ポートなら 403
   （[機能仕様 §中継対象スキーム・ポートの制限](../spec/features/proxy.md#中継対象スキームポートの制限133)）
3c. navigationLoopGuard.check(ip, url) → ループ検出なら静的案内ページ(200) を返して打ち切り
   （origin+path 単位の短時間連続遷移を検出。[機能仕様 §ナビゲーションループの検出](../spec/features/proxy.md#ナビゲーションループの検出enablejs-対策)）
3d. relayBrowse 入口で relayConcurrencyLimiter.acquire(ip) → グローバル上限超過なら 503・IP 上限超過なら 429。
   取得したスロットはレスポンス構築後に finally で解放（[機能仕様 §同時接続数の制限](../spec/features/proxy.md#同時接続数の制限133)）
4. ティア判定 shouldUseBrowser(url, browserTierConfigFromEnv()) で中継先を選ぶ
   - 既定（中継ティア）: { response, finalUrl } = proxyFetch(url, { headers: forwardableRequestHeaders(req.headers) })
   - ブラウザティア（allowlist 一致）: browserFetch(url, …)。失敗（SSRF 以外）は proxyFetch へフォールバック
     （[機能仕様 §ブラウザバック中継](../spec/features/proxy.md#ブラウザバック中継browser-backed-fetch)）
   → SSRF ブロックなら 403 / 到達不能なら 502
   - 中継先が転送を返したら、Cookie を jar へ保存し、転送先の /browse/… への転送を返す（下記「リダイレクト追従」）
   - 受信リクエストの Cookie / Authorization を転送（[機能仕様 §認証情報の転送](../spec/features/proxy.md#認証情報の転送cookie--authorization)）
   - POST・/api/proxy は対象外で常に中継ティア
4b. 自動ティア昇格（GET の text/html・allowlist 未昇格のみ）: autoPromoteEnabledFromEnv() が有効で
   別スレッドの shouldPromoteToBrowser(html, status, contentType) が崩れ/チャレンジを検出し、かつ promotionGuard が
   同一 host+path を再昇格抑止しない場合、browserFetch で再取得して結果を差し替える
   （失敗時は初回の中継応答へフォールバック。昇格結果はローカル変数へ受け、本文読み取りまで
   成功して初めてまとめて差し替える＝混在応答にしない。#253。[機能仕様 §ヒューリスティック自動ティア昇格](../spec/features/proxy.md#ヒューリスティック自動ティア昇格崩れチャレンジ検出)）
5. text/html は readTextWithLimit(res, maxBufferBytesFromEnv()) で上限内に読み
   （超過は BodyTooLargeError → 413。#134）、別スレッドの rewriteHtml(html, finalUrl)（rewritePool.ts。
   上限の超過は 502、混雑は 503）でアドレスバー HTML を
   先頭に注入 + URL 書き換え（baseUrl はリダイレクト追従後の最終 URL。#42。
   [機能仕様 §リダイレクト追従](../spec/features/proxy.md#リダイレクト追従)）。
   非 HTML は res.body をストリーム透過（上限対象外）
6. headers.sanitize(responseHeaders) でヘッダーを除去
7. new Response(rewrittenHtml, { headers }) を返す
   （非 HTML はそのまま中継。204/205/304 はボディ null、HTML 本文が上限超過なら 413、
    1xx・範囲外・変換中の例外は 502。
    [機能仕様 §ステータスコードの中継](../spec/features/proxy.md#ステータスコードの中継) 参照）
```

### 処理フロー（POST）

GET との差分のみ記載（共通部はレスポンス処理ヘルパーに集約）。

```
1. searchParams.get('url') を取得
2. url が null / パース失敗 → 400（GET の案内ページとは異なり 400）
3. pageRateLimiter.check(...)（GET と同じバケット）→ 超過なら 429
4. proxyFetch(url, { method: 'POST', body: req.body,
                     headers: { ...forwardableRequestHeaders(req.headers), 'content-type': … } })
   - Cookie / Authorization に加え、リクエストの Content-Type を転送（urlencoded / multipart の境界維持）
   - 以降のレスポンス処理（rewriteHtml・sanitize・ステータス中継）は GET と共通
```

> JS 発行の非フォーム POST は SW が `/api/proxy` へ振り向けるため `/browse` POST ハンドラのスコープ外（[機能仕様 §POST 中継](../spec/features/proxy.md#post-中継)）。リダイレクト追従時のクロスオリジン認証情報漏えいは `redirect: "manual"` の自前追従でハードニング済み（#26。[機能仕様 §リダイレクト追従](../spec/features/proxy.md#リダイレクト追従)）。

### アドレスバー注入

`</body>` タグ直前ではなく、`<body>` タグ直後にインラインスタイルで貼り付ける小さな HTML フラグメントを注入する。外部 CSS 依存なし。

バーは `position: fixed; top:0`（ビューポート基準で常に上部固定）。`position: sticky` はターゲットが `html, body { height:100% }` を指定すると包含ブロックが 1 ビューポート分に制限され、スクロールでバーが画面外へ消えるため採用しない（#108。ipleak.net 等で発生）。`fixed` でコンテンツに重ならないよう、バー直後にスペーサー `#proxy-addressbar-spacer` を挿入し、その高さをバーの実レンダリング高へ同期する（初期 + `resize` / `load`）。

**自己修復（#201）**: Next.js App Router 等の全体 hydration サイトでは、React が hydration 不一致からのクライアント側再レンダリングで body 直下を作り直す際、注入したバー・スペーサーを `removeChild` で削除する（note.com の react-dom チャンクからの削除をスタックトレースで実測。表示後約 3 秒以内）。対策として注入スクリプトが両ノードの参照を保持し、`document.documentElement` を `MutationObserver`（`childList` + `subtree`。[実行時リクエスト横取りシム注入](#実行時リクエスト横取りシム注入sw-非依存124)のバックストップと同型）で監視して、ノードが document から外れたら保持している同一ノードを現在の `document.body` 先頭へ再挿入し、直後にスペーサー高さをバー実高へ同期する。同一ノード再挿入のため冪等（重複生成なし）で、`input` の値・高さ同期リスナーのクロージャも保持される。`subtree` 監視のため body ごとの差し替えにも追随する。再挿入の回数上限は設けない（React の再レンダリング収束後は削除が止まる。実測で CPU 高止まりなし）。

---

## Route Handler: `src/app/api/proxy/route.ts` ＋ `src/app/api/proxy/[...slug]/route.ts`

**役割**: 静的アセット（CSS・画像・JS）の透過中継に加え、SW が振り向けた非 GET リクエストの中継と CORS プリフライト応答を担う。両 route とも `GET` / `POST` / `PUT` / `PATCH` / `DELETE` / `OPTIONS` をエクスポートし、共通処理 `src/lib/proxy/relayAsset.ts` の `relayAsset(req, targetHref)` / `proxyOptions(req)` へ委譲する。

- **`[...slug]/route.ts`（パス反映形式・正本。#100）**: `relayAsset.ts` の純粋関数 `targetFromProxyPath(pathname, search)` で `/api/proxy/<scheme>/<host>/<path>` からターゲット絶対 URL を復元する（パス由来の percent-encoding を保つため `req.nextUrl.pathname`（生）から復元し、`requestSearch(req)` をターゲットのクエリとして付す）。復元不能なら 400。スキーム詳細は [機能仕様 §プロキシ URL スキーム](../spec/features/proxy.md#プロキシ-url-スキームパス反映)。
- **`route.ts`（旧 `?url=` 形式・後方互換）**: `searchParams.get('url')` でターゲットを得る。デプロイ跨ぎで残る既存ページ／旧 SW のリクエスト救済用。

### 処理フロー（`relayAsset(req, targetHref)`。GET〜DELETE 共通）

```
1. targetHref を URL として解析（不正なら 400）
2. （路 route 側で targetHref を決定: パス反映復元 or ?url=）
3. assetRateLimiter.check(getClientIp(headers)) → 超過なら 429
3b. isAllowedTarget(parsed, allowedPortsFromEnv()) → スキーム非 http(s)・許可外ポートなら 403
   （[機能仕様 §中継対象スキーム・ポートの制限](../spec/features/proxy.md#中継対象スキームポートの制限133)）
3c. relayConcurrencyLimiter.acquire(ip) → グローバル上限超過なら 503・IP 上限超過なら 429。
   スロットはレスポンス構築後に finally で解放（[機能仕様 §同時接続数の制限](../spec/features/proxy.md#同時接続数の制限133)）
4. ヘッダー方針をメソッドで分岐:
   - GET/HEAD: forwardableRequestHeaders（許可リスト＝Cookie/Authorization、既存挙動）
   - 非 GET   : relayRequestHeaders（拒否リスト方式で広めに転送）＋ body を転送
   { response, finalUrl } = proxyFetch(url, { method, body, headers }) → SSRF ブロックなら 403
4b. 上流 429 リトライ（GET/HEAD のみ・#166）: res.status === 429 かつ再試行回数が残るなら
   computeRetryWaitMs(res.headers.get("retry-after"), Date.now(), retryConfig) で待機 ms を決定。
   null（Retry-After が上限超）なら 429 を即透過。値が返れば res.body を cancel し sleep 後に
   再 proxyFetch（[機能仕様 §アセット中継の上流 429 リトライ](../spec/features/proxy.md#アセット中継の上流-429-リトライretry-after-尊重166)）
5. Content-Type が text/css → readTextWithLimit(res, maxBufferBytesFromEnv()) で
   上限内に読み（超過は BodyTooLargeError → 413）、rewriteCssFile(css, finalUrl)
   （baseUrl は追従後の最終 URL。#42。サイズ上限は #134）。
   text/css 以外は res.body をストリーム透過（上限対象外）
6. headers.sanitize(responseHeaders)
7. allowedCorsOrigin(Origin, Host) が非 null（＝同一オリジン）の場合のみ
   Access-Control-Allow-Origin/-Credentials を付与（第三者クロスオリジンには付けない。#27）
8. Response を中継して返す
   （204/205/304 はボディを null として返す。CSS 本文が上限超過なら 413。
    1xx・ステータス範囲外・Response 構築・CSS 読取り/変換中の未捕捉例外は 502。
    [機能仕様 §ステータスコードの中継](../spec/features/proxy.md#ステータスコードの中継) 参照）
```

### 処理フロー（OPTIONS / プリフライト）

```
1. allowedCorsOrigin(Origin, Host) で同一オリジン照合し許可 Origin（または null）を得る
2. buildCorsPreflightHeaders(許可Origin, Access-Control-Request-Headers) を組み立て
3. 204 No Content で返す（防御的。通常は SW の同一オリジン化でプリフライト自体が発生しない）
```

---

## `src/lib/proxy/fetch.ts`

**役割**: SSRF チェックを行ったうえでターゲットへ fetch する。

> **このモジュールは Node が直接読む**（#250）。realm smoke レーン（`tests/realm/`・[テスト方針](../testing/policy.md) §1.2）は Node の型ストリップでこのファイルを**そのまま import する**ため、`@/` エイリアス・`enum` / `namespace` などランタイム機能を持つ TypeScript 構文を導入しない。導入する場合は realm レーンの方式ごと再検討すること（壊れた場合は `npm run test:realm` が fail するため気づけるが、理由に辿り着きにくい）。

### `proxyFetch(url, options?)`

`options` でメソッド・ボディ・追加リクエストヘッダーを受け取り、ターゲットへ転送する（省略時は GET・ボディなし＝従来動作）。

- リクエスト構築（メソッド・ヘッダー結合・ボディ／`duplex` の決定）は純粋関数 **`buildProxyRequestInit(options)`** に分離し、実 `fetch`（I/O）から切り離してテスト可能にする（[テスト方針](../testing/policy.md)：外部 I/O は対象外のため、構築ロジックのみ検証）。
- `User-Agent` / `Accept-Encoding: identity` は既定ヘッダー（`BASE_HEADERS`）として維持し、`options.headers`（例: `Content-Type`・`Cookie`・`Authorization`）を上書き結合する。**結合はヘッダー名の大文字小文字を区別しない**（HTTP ヘッダー名はケース非依存＝ RFC 7230 §3.2）。非 GET 中継の `relayRequestHeaders` は受信ヘッダーを小文字キーで返すため、既定の `User-Agent`（大文字）と呼び出し側の `user-agent`（小文字）が**別キーとして二重化しないよう**、ケースを正規化して同名は呼び出し側を後勝ちにする（#43）。認証ヘッダーの抽出は呼び出し側（Route Handler）が `forwardableRequestHeaders` で行い、`proxyFetch` 自体は渡されたヘッダーを転送するのみ。
- **既定 `User-Agent`**: 現代ブラウザ相当（Chrome 系）の固定文字列を用いる。`process.env.PROXY_USER_AGENT`（サーバー専用 env。`NEXT_PUBLIC_` なし）が設定されていればそれを、未設定なら固定 Chrome UA を `BASE_HEADERS` の既定値に用いる（`process.env.PROXY_USER_AGENT ?? "<default chrome UA>"`）。独自 UA（旧 `web-proxy/1.0`）はサイトの UA 判定で簡易レイアウト／非対応ページを返されることがあり、表示崩れの原因になるため（[機能仕様 §ターゲットへ送る既定 User-Agent](../spec/features/proxy.md#ターゲットへ送る既定-user-agent)）。
- ボディは `GET` / `HEAD` 以外かつ `body` 指定時のみ設定する。`ReadableStream` をボディに用いるため `duplex: "half"` を付与する（Node 22 / Next.js では `ReadableStream` ボディに必須）。
- **リダイレクト**: `redirect: "manual"` で自前追従する（#26）。詳細は下記「リダイレクト追従」。
- **戻り値**: `proxyFetch` は `{ response, finalUrl }` を返す。`finalUrl` はリダイレクト追従後の最終 URL で、呼び出し側は `rewriteHtml` / `rewriteCss` の `baseUrl` にこれを用いる（#42。[機能仕様 §リダイレクト追従](../spec/features/proxy.md#リダイレクト追従)）。

### リダイレクト追従（`redirect: "manual"` の自前ループ）

ページ（`/browse`）は `stopAtRedirect` を渡し、追わずに `redirect`（転送先とステータス）を受け取ってブラウザへ渡す。`stopAtRedirect` は、転送元と転送先の URL から、追わないかを決める関数。通常モードでは、ブラウザを経由できる URL をすべて渡し、分離モードでは、別の origin への転送だけを渡す。Cookie の選択、`public/sw.js`・注入スクリプトの宛先、`Authorization` の判定（`Referer`）は、どれも閲覧ページの URL からターゲットを求める。サーバーで追うと、URL と内容がずれて、どれもが転送前のサイトを指す。

- **採らなかった案**: サーバーで追い、注入スクリプトの `history.replaceState` で URL を直す案。要求は増えないが、Service Worker が見る `Client.url` は変わらないため、宛先のずれが残る。最終 URL へ転送し直す案は、最後のページを 2 回取得するため、一度しか表示されない内容を失う。
- **ブラウザを経由できない URL**（`survivesNavigation`）: Next.js は、ルートより前に、パスの `//` を `/` にまとめる `308` を返し、UTF-8 として読めない `%XX` を `500` にする。転送先がこの形のときに渡すと、開けないか、転送が終わらない。サーバーが追えば、URL は変わらない。
- **ブラウザティア**は、転送もページ内の移動も自分で追う。中継先の 3xx を経たか（`redirected`）は、本文の要求の `redirectedFrom()` で分かる。`page.goto` の応答では、時間切れのときに分からない。SPA が同じ origin の中で URL を書き換えただけのときは、取り直すと遅いので渡さず、ずれが残る。
- **代償**: 1 段ごとに 1 往復増え、`/browse` のレート制限に数える。広告の iframe が多いページでは、上限に届きやすくなる。

サーバーで追うときは、`fetch` を `redirect: "manual"` で呼び、`3xx` + `Location` の間ループする（最大 5 ホップ。超過は `TooManyRedirectsError`）。各ホップで以下を行う（検証ロジックは純粋関数に分離してテスト可能にする。[テスト方針](../testing/policy.md)）。

| 純粋関数                                             | 役割                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| `isRedirectStatus(status)`                           | `301/302/303/307/308` 判定                                          |
| `resolveRedirectTarget(loc, base)`                   | `Location` を現在 URL 基準で絶対 URL 化（不正なら `null`）          |
| `sameOrigin(a, b)`                                   | 2 URL の origin 一致判定                                            |
| `stripCredentialHeaders(h)`                          | `Authorization` / `Cookie` をケース非依存で除去（別オリジン追従時） |
| `nextRedirectMethod(status, method, replayableBody)` | 追従時のメソッド／ボディ送出可否を決定                              |

- **認証情報の保護**: 追従先が**元リクエストと別オリジン**なら `stripCredentialHeaders` で `Authorization` / `Cookie` を落としてから次へ。Cookie は、`redirectCookies`（`cookieJar.ts`）が、途中の応答の分を保存し、追従先の origin の分を返すので、それに差し替える。`fetch.ts` から jar を直接使わないのは、realm レーンが `fetch.ts` をそのまま読むのと、jar を使ってよい範囲（`cookieAccess`）を呼び出し側が決めるため。
- **SSRF 再チェック**: 毎ホップ `assertSsrfAllowed(url)`（後述 SSRF チェックを関数化したもの）を適用。追従先が内部 IP 等でも `SsrfBlockedError`、許可外のスキーム・ポートでも `TargetNotAllowedError`（どちらも 403）。
- **メソッド / ボディ**: `301/302/303` は `GET`・ボディなしへ降格。`307/308` はメソッド保持だが、`ReadableStream` ボディ（再送不可）は安全側で `GET`・ボディなしに降格。
- **タイムアウト**: 全ホップで 1 つの `AbortSignal.timeout(10_000)` を共有（合計 10 秒）。

### SSRF チェック（`assertSsrfAllowed(url)` / `resolveSsrfAllowed(hostname)` / `isSsrfBlocked(ip)`）

初回・追従先の双方から呼ぶ非同期ヘルパーに集約する。`assertSsrfAllowed` は URL のスキームとポートを [`isAllowedTarget`](#srclibproxytargetpolicyts中継対象スキームポート制限133) で確かめてから、ホスト名を `resolveSsrfAllowed` に渡す。後者は検査済みのアドレスを返す（[出口フィルタ](#srclibproxyegressfilterts)がそのまま接続先に使う）。

1. `URL` でパース（失敗なら例外）
2. `URL.hostname` が IPv6 に付ける角括弧を外し、`dns.promises.lookup(hostname, { all: true, verbatim: true })` で**全アドレス（A / AAAA）**を解決する。角括弧付きのままでは `ENOTFOUND` になり、公開の宛先は中継できず、ブロック対象も 403 でなく 502 になる（[#374](https://github.com/f8924919/web-proxy/issues/374)）
3. 解決した**各 IP** を `isSsrfBlocked` でブロックリスト照合する（[プロキシ機能仕様 §SSRF 対策](../spec/features/proxy.md#ssrf-対策) 参照）。1 つでも一致すれば `SsrfBlockedError` を throw

`isSsrfBlocked(ip)` は `net.isIP` で IPv4 / IPv6 を判定し、それぞれの規則と照合する純粋関数（[#129](https://github.com/f8924919/web-proxy/issues/129) / [#130](https://github.com/f8924919/web-proxy/issues/130) / [#374](https://github.com/f8924919/web-proxy/issues/374)）。

- **IPv4** はブロックリスト方式（ループバック / RFC1918 / リンクローカル / CGNAT `100.64.0.0/10` / 未指定）。
- **IPv6** は許可リスト方式。IPv4 を埋め込む形は中の IPv4 を取り出して IPv4 の規則に渡し、それ以外は公開ユニキャスト `2000::/3`（文書用の範囲を除く）だけを許す。遮断する範囲を並べる方式は、並べ忘れた範囲が許可になるので採らない。
- 判定は、文字列の前方一致ではなく、16bit の値 8 個に展開して行う（`expandV6`）。同じアドレスが、名前解決を通ると `::ffff:127.0.0.1`、URL に直接書くと `::ffff:7f00:1` と、違う表記で届くため。
- IPv4 と IPv6 で方式が違うので、IPv4 のマルチキャストなどブロックリストに無い IPv4 は、埋め込んだ形でも通る（`::ffff:224.0.0.1`）。

**IP を直接書いた URL を守るのは、この事前検査だけ**である。Node の `net` は宛先が IP なら名前解決を省くため、次節の `connect.lookup` フックは呼ばれない。解決が無いのでリバインディングは起きず、検査した IP がそのまま接続先になる。`browserFetch` の `installSsrfGuard` と遷移先の検査も、独自に名前解決をせずこの関数を呼び、判定が分かれないようにする。

#### DNS リバインディング / TOCTOU 対策（IP ピン留め・undici `Agent`）

> 関連仕様: [プロキシ機能仕様 §DNS リバインディング / TOCTOU 対策（IP ピン留め）](../spec/features/proxy.md#dns-リバインディング--toctou-対策ip-ピン留め)

`assertSsrfAllowed` の事前検査だけでは、`fetch` が接続時に独立して再解決するため、検査と接続の間に応答 IP を変えるリバインディングを防げない（[#129](https://github.com/f8924919/web-proxy/issues/129)）。`proxyFetch` は **undici の `Agent` を `dispatcher` として渡し、`connect.lookup` フックで名前解決を 1 回に統一**する。フック内で全アドレスを `isSsrfBlocked` 照合し、通過した IP を `callback` でそのまま返して接続に固定する（ピン留め）。`connect.lookup` のロジック中心部（アドレス配列 → 採用 IP / 遮断判定）は純粋関数に切り出してテスト対象にする（[テスト方針](../testing/policy.md)）。

> **テスト環境固有の realm 差（[#237](https://github.com/f8924919/web-proxy/issues/237)）**: `connect.lookup` の `callback` へ渡す例外は、**呼び出し元と別 realm のオブジェクトだった場合にだけ** undici にプレーンな `Error`（message が `"SsrfBlockedError: ..."` へ文字列化されたもの）へ置き換えられ、クラス情報もカスタムプロパティも失われる。undici の `makeNetworkError` が `isErrorLike(reason)` 偽のとき `new Error(reason ? String(reason) : reason)` を作るためで、`isErrorLike` の判定は `object instanceof Error || constructor.name === "Error" | "DOMException"`。**同一 realm の `Error` サブクラスは `instanceof Error` が真になるため置換されえない**。
>
> したがってこれは `jest-environment-node` がテストコードを vm context で実行するために起きる**テスト環境固有の現象**で、単一 realm で動く実運用（本リポジトリに edge runtime の指定は無く、`proxyFetch` に到達する 4 ルート（`relayBrowse` / `relayAsset` 経由）はすべて Node runtime）では発生しない。実運用では `SsrfBlockedError` が cause 連鎖にそのまま残り、`findSsrfCause` の `instanceof` 判定が成立して**仕様どおり 403 が返る**。
>
> このため `tests/lib/proxy/proxyFetch.wiring.test.ts` は `instanceof` ではなくメッセージ文字列で遮断を検証している。実運用と同じ**単一 realm** での挙動（`instanceof` が成立して 403 経路に入ること）は Jest では原理的に検証できないため、`node --test` の別レーン（`tests/realm/`・`npm run test:realm`）で担保する（[テスト方針](../testing/policy.md) §1.2・[#250](https://github.com/f8924919/web-proxy/issues/250)）。将来 edge runtime を採用する場合は realm が分かれるため、判定方法の再検討が必要になる。

ブラウザティアの自前 Chromium は、[出口フィルタ](#srclibproxyegressfilterts)が同じ考え方で接続先を固定する。

##### undici のメジャーバージョン制約（7 系固定・#236）

**`undici` は 7 系（`^7.29.0`）に固定する。8 系以降へ上げてはならない。**

この構成は「npm の `undici` が生成した `Agent`」を「**Node 組み込みの `fetch()`**」へ per-request の `dispatcher` として渡している。組み込み `fetch()` の実体は **Node にバンドルされた undici** であり、npm 側の `undici` とは別インスタンスである。両者の dispatcher ハンドラ interface が一致している限りこの受け渡しは成立するが、undici 8 系ではこの interface が刷新され（`onRequestStart` 等）、Node バンドル版と非互換になった。

- 症状: `fetch()` が `TypeError: fetch failed` / cause `invalid onRequestStart method`（`UND_ERR_INVALID_ARG`）を投げ、**プロキシ中継が全経路で 502 になる**
- Node のバージョンが undici 8 の要求（>= 22.19.0）を満たしていても再現する（Node v24.14.1 で確認）。per-request dispatcher 方式そのものが非互換であり、Node 側の互換レイヤ（グローバル dispatcher 向け）では救済されない
- 型検査もモックテストも通過するため、**実際に HTTP スタックを通すテストでしか検出できない**。`tests/lib/proxy/undici-dispatcher.test.ts` にローカル HTTP サーバーを起動する結合テストを置いて回帰を検知する（[テスト方針 §1.1](../testing/policy.md)）
- Dependabot が再度 8 系へ上げる PR を作らないよう `.github/dependabot.yml` で `undici` の major 更新を ignore している
- **解除の条件**: Node 本体のバンドル undici が 8 系に上がり、npm 側 8 系との interface が一致したとき。あるいは `import { fetch } from "undici"` へ切り替えて Agent と fetch を同一インスタンスに揃えたとき（この場合、返る `Response` が global の `Response` ではなくなるため Next のルートハンドラ返却まわりの影響検証が必要）
- **解除すべき時期に気づく手段**: Node 本体のバンドル undici が 8 系に上がると、今度は npm 側 7 系の Agent が逆向きに非互換となり同じ 502 が起きる。`tests/lib/proxy/undici-dispatcher.test.ts` は**この向きの非互換でも red になる**ため、Node 更新時の検知手段としても機能する
- **検討したが採らない代替**: npm `undici` 依存自体を落とし、`assertSsrfAllowed` が解決した IP を URL のホストへ差し替えて接続する案。TLS 証明書検証（SNI）・`Host` ヘッダー・リダイレクト追従の取り回しが複雑になり、#129 の設計判断を覆すことになるため採らない

### エラー型

| エラークラス            | 意味                                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SsrfBlockedError`      | SSRF ブロック（403 を返す）。事前検査・`connect.lookup` 由来のいずれも 403                                                                                                                                                                                                                        |
| `TargetNotAllowedError` | 転送先やブラウザの要求の宛先が、許可外のスキーム・ポート（#133）。`SsrfBlockedError` の派生で、呼び出し側の扱い（403、フォールバックしない）を共有する。名前を分けるのは、テストと検査スクリプトで、アドレスの遮断と取り違えないため。`SsrfBlockedError` と同じく、403 を返すときにログは出さない |
| `FetchTimeoutError`     | タイムアウト / 到達不能（502 を返す）。原因例外を `cause` に保持（#236）                                                                                                                                                                                                                          |
| `TooManyRedirectsError` | リダイレクト追従が上限超過（502 を返す）                                                                                                                                                                                                                                                          |
| `BodyTooLargeError`     | 中継本文が上限超過（413 を返す。#134）                                                                                                                                                                                                                                                            |

#### ステータス写像のテスト（#250）

> 写像の**正本は仕様側**（[機能仕様 §中継失敗時のステータス](../spec/features/proxy.md#中継失敗時のステータス)）。本節は実装とテストの対応を書く。

エラークラスをステータスへ落とすのは relay 層（`browseRelay.ts` / `relayAsset.ts`）の `catch` だが、**両モジュールとも catch は 2 つある**。どちらに届くかでクラスの扱いが変わるため混同しないこと。

**① 上流取得の catch**（`proxyFetch` / `browserFetch` の失敗を受ける）

|                     | `browseRelay`                                            | `relayAsset`                                       |
| ------------------- | -------------------------------------------------------- | -------------------------------------------------- |
| `SsrfBlockedError`  | `instanceof` で判定 → 403                                | `instanceof` で判定 → 403                          |
| `BodyTooLargeError` | `instanceof` で判定 → 413（`browserFetch` の #144 経路） | この catch には届かない（`proxyFetch` は投げない） |
| `FetchTimeoutError` | `instanceof` で判定 → 502                                | catch-all に落ちる → 502                           |
| 未知の例外          | 502                                                      | 502                                                |

**② 本文展開の catch**（`readTextWithLimit` / 書き換え / `Response` 構築の失敗を受ける）

両モジュールとも `BodyTooLargeError` → 413、それ以外 → 502。**ここは対称**であり、`/api/proxy` の本文上限超過が 413 になるのはこの catch による。

`relayAsset` の①は `SsrfBlockedError` **だけ**を名指しで判定し残りを無条件に 502 へ丸める catch-all なので、この位置の 502 テストが守るのは「`FetchTimeoutError` を認識している」ことではなく、「**未知の例外でもハンドラをクラッシュさせず 502 を返す**」という不変条件である。

検証は 2 段構え。

| 検証                                   | 手段                                                                                                                                      | 何を守るか                                                                            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 写像そのもの                           | `tests/lib/proxy/relayAsset.test.ts` / `browseRelay.test.ts`（Jest。`jest.requireActual` を使う部分モックで `proxyFetch` だけ差し替える） | ①②両表のとおりステータスが落ちること（**同時接続・レート制限の 503 / 429 は対象外**） |
| 実行時に `SsrfBlockedError` が届くこと | `tests/realm/`（`node --test`。[テスト方針](../testing/policy.md) §1.2）                                                                  | 単一 realm で `connect.lookup` 由来の例外が `instanceof` を保ったまま伝播すること     |

**エラークラス自体はモックしない**（`jest.requireActual` で温存する）。モックしたクラスでは `instanceof` 判定が成立せず、検証したい写像そのものが壊れるため。②の 413 も `PROXY_MAX_BUFFER_BYTES` を極小にして**実物の `readTextWithLimit`** に投げさせる（`BodyTooLargeError` を注入するのではなく実経路を通す）。

同時接続数・レート制限（503 / 429）は上限判定そのものを `concurrency.ts` / `rateLimit.ts` の単体テストで検証しているが、**relay 層でどのスコープがどのステータスになるかの写像は未固定**である。

`browseRelay` の `fetchTarget` にはブラウザティア（`useBrowser=true`）の `SsrfBlockedError` / `BodyTooLargeError` を**フォールバックさせず再 throw する**分岐があり、これも検証対象に含める（中継ティアへ落ちて 200 になってしまわないこと）。

**残るギャップ**: Jest 側は `proxyFetch` をモックするため境界の手前まで、realm レーンは `proxyFetch` の境界までしか守らない。`relayAsset.ts` / `browseRelay.ts` は `@/` エイリアスを使うため realm レーンからは読めず、**「実際の `connect.lookup` 由来の例外が 403 になる」を端から端まで通す検証は存在しない**。#237 の教訓（緑＝本番正しい、ではない）に照らし、この限界は意識して扱う。

**テスト間干渉**: `assetRateLimiter` / `relayConcurrencyLimiter` / `cookieJar` はシングルトンでリセット API を持たない（既存テストが `new RateLimiter()` 等で回避している手が relay 層では使えない）。`RateLimiter` はキー単位に状態が分離されるためテストごとに異なる IP キーを使えば干渉しないが、`ConcurrencyLimiter` の `global` カウンタは**キーに依らず共有**であり、`finally` での解放に依って各テスト完了後に 0 へ戻ることに依存している。

**代替案として採らなかったもの**: 写像だけを純粋関数（`statusForRelayError(err)` 相当）へ切り出して単体テストする案。安価だが、**catch の順序・分岐が実際に呼ばれること**を守れず、relay 層のカバレッジ 0% も解消しないため、#250 の目的に合わない。DI での差し替えも、本番コードに seam を入れない方針（#236）から採らない。

#### 上流 fetch 失敗の丸め込みと可観測性（#236）

`proxyFetch` の catch は、`SsrfBlockedError` 以外の `fetch` 由来の例外をすべて `FetchTimeoutError` に丸める。**丸めるのは呼び出し側のステータス分類を変えないため**であり（`browseRelay` / `relayAsset` はどちらも 502 に収束する）、原因情報を捨てるためではない。エラークラスを細分化しても外形的な振る舞いは変わらないため、分類ではなく `cause` で原因を運ぶ設計を採る。

- `FetchTimeoutError` は `cause` に元の例外を保持する
- `logError` → `formatError`（`src/lib/logger.ts`）が **cause 連鎖を上限付き（5 段）で辿って**出力する。undici の失敗は `TypeError: fetch failed` → `cause: UND_ERR_INVALID_ARG` の多段構造になるため、1 段だけの展開では根本原因が現れない
- `browseRelay` の `FetchTimeoutError` 分岐と `relayAsset` の 502 分岐は `logError` を呼ぶ。ホスト・URL は `maskSensitive` で redact される（[エラーログとプライバシー](../spec/features/proxy.md#エラーログとプライバシー138)）

この設計は #236 の切り分けが困難だった実績（根本原因が応答にもログにも現れなかった）に基づく。運用ログから「タイムアウトと接続不能を区別したい」需要が出た時点で、`UpstreamFetchError` への分割を再検討する。

### 中継本文のサイズ上限（`readTextWithLimit` / `maxBufferBytesFromEnv`・#134）

> 関連仕様: [プロキシ機能仕様 §中継本文のサイズ上限](../spec/features/proxy.md#中継本文のサイズ上限メモリ枯渇-dos-対策134)

書き換えのため全量バッファする HTML / CSS の本文に上限を設ける純粋関数群。

- `maxBufferBytesFromEnv(env = process.env)`: `PROXY_MAX_BUFFER_BYTES` を整数として読み、正の整数以外・未設定なら既定 `10 * 1024 * 1024`（10 MiB）を返す（`*FromEnv` パターン）。
- `readTextWithLimit(res, maxBytes)`: `res.text()` の代替。①`Content-Length` が `maxBytes` 超過を宣言していれば読む前に `BodyTooLargeError` を投げる。②`res.body`（Web Streams `ReadableStream<Uint8Array>`）を `getReader()` でチャンク読みし、累積バイト数が `maxBytes` を超えたらストリームを `cancel` して `BodyTooLargeError` を投げる。上限内なら `resolveCharset` で判定した文字コードでデコードした文字列を返す（`res.body` が無ければ空文字）。**サイズ上限の累積判定はデコード前の生バイト列で行う**ため、文字コード追従後も `413` 挙動は不変。
- `resolveCharset(contentType, bytes)`: 中継本文の文字コードを判定する純粋関数（#158）。①`Content-Type` の `charset=` → ②（①が無い場合）`bytes` 先頭の sniff（HTML `<meta charset>` / `<meta http-equiv>`、CSS `@charset`）→ ③ UTF-8、の優先順でラベルを決める。`readTextWithLimit` は判定ラベルで `TextDecoder` を生成し、未知・不正ラベルなら UTF-8 にフォールバックする（`euc-jp` / `shift_jis` / `iso-2022-jp` は Node 組込みで対応。追加依存なし）。仕様: [§中継本文の文字コード処理](../spec/features/proxy.md#中継本文の文字コード処理158)。

`relayBrowse`（HTML）・`relayAsset`（CSS）はこれを用いて読み、`BodyTooLargeError` を捕捉して `413` を返す（**自動昇格ブロック内の 2 回目の読み取りは例外**で、巻き戻す。[§昇格失敗時の巻き戻し](#昇格失敗時の巻き戻し253)）。書き換え後の本文は常に UTF-8（`charset=utf-8`）で返す。書き換え不要アセットは `res.body` ストリーム透過のため対象外。

ブラウザティア（`browserFetch`）は `page.content()` で DOM 全体を Node ヒープへ展開した後でしか `readTextWithLimit` が効かないため、`browserFetch` 側で `page.content()` の**前**に DOM サイズを概算して同じ上限で打ち切る（[§browserFetch.ts](#srclibproxybrowserfetchts) の `measureDomByteLength` / `domSizeExceedsLimit`・#144）。`browserFetch` が投げる `BodyTooLargeError` は `relayBrowse` の `fetchTarget` で（`SsrfBlockedError` と同様に）フォールバックさせず伝播させ、`413` へ揃える。 ただし**自動昇格ブロックは `fetchTarget` を経由しない**ため、このルールは適用されない（上限超過も含め巻き戻す。[§昇格失敗時の巻き戻し](#昇格失敗時の巻き戻し253)・#253）。

---

## `src/lib/proxy/browserFetch.ts`

> 関連仕様: [プロキシ機能仕様 §ブラウザバック中継](../spec/features/proxy.md#ブラウザバック中継browser-backed-fetch)

**役割**: 特定サイトの `/browse` GET について、初回ナビゲーションをヘッドレスブラウザ（インプロセス Playwright）で実行し、JS 解決後の DOM を `proxyFetch` と同じ `{ response, finalUrl }` 契約で返す。あわせてブラウザが取得した Cookie を `Set-Cookie` 化して返し、呼び出し側が jar へ取り込む（セッションウォーミング）。

### ティア判定（純粋関数）

| 純粋関数                        | 役割                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parseBrowserHosts(raw)`        | `PROXY_BROWSER_HOSTS`（カンマ区切り）を正規化したホスト接尾辞配列にする                                                                              |
| `browserTierConfigFromEnv(env)` | `PROXY_BROWSER_MODE` / `PROXY_BROWSER_HOSTS` から `{ mode, hosts }` を組み立てる。MODE 未設定・不正値時は HOSTS が非空なら `allowlist`、空なら `off` |
| `shouldUseBrowser(url, config)` | URL とコンフィグからブラウザティアを使うか判定。`off`→常に false、`on`→常に true、`allowlist`→ホスト接尾辞一致時のみ true。URL 不正は false          |

- ホスト一致は接尾辞方式: `example.com` は `example.com` と `*.example.com` に一致する（`host === suffix || host.endsWith("." + suffix)`）。
- env 未設定時は `off` 相当で**常に中継ティア**（既定挙動の回帰なし）。

### 待機・Cookie 変換（純粋関数）

| 純粋関数                               | 役割                                                                                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolveBrowserWaitConfig(env)`        | `PROXY_BROWSER_WAIT_UNTIL` / `PROXY_BROWSER_TIMEOUT_MS` / `PROXY_BROWSER_SETTLE_MS` を検証して `{ waitUntil, timeoutMs, settleMs }` を返す（不正値は既定へフォールバック。`debug-browser.mjs` と同方針、#39）                        |
| `cookieToSetCookie(cookie)`            | Playwright の cookie オブジェクトを `Set-Cookie` 文字列へ変換する。`Domain` はサブドメインにも送る Cookie にだけ付ける。値は UTF-8 のバイト列（1 文字 1 バイトの文字列）にする。そうしないと、非 ASCII の値で `Headers` が例外になる |
| `cookieBelongsToHost(cookie, host)`    | その Cookie が `host` に送られるものかを、Playwright の `domain`（先頭の `.` の有無）で判定する                                                                                                                                      |
| `diffCookies(before, after, finalUrl)` | 登録直後と取得後の Cookie を比べ、jar へ戻す追加・更新と、変わらなかったもの、削除を返す。同じ Cookie かどうかは、ブラウザと同じく名前・`Domain`・`Path`・区画（`Partitioned`）で決める                                              |

### CSSOM スタイルの実体化（DOM 操作関数・#120）

> 関連仕様: [プロキシ機能仕様 §browserFetch の振る舞い](../spec/features/proxy.md#browserfetch-の振る舞い)。対応 Issue: [#120](https://github.com/f8924919/web-proxy/issues/120)。

`page.content()` は DOM テキストのみをシリアライズし、CSSOM（`insertRule`）注入の CSS や `adoptedStyleSheets` を出力しない。CSS-in-JS サイト（例 news.yahoo.co.jp）はクライアントで CSS を CSSOM に直接注入し `<style>` を空にするため、取得 DOM から CSS が欠落しレイアウトが崩れる。これを防ぐため、`page.content()` の直前に DOM を実体化する。

| 関数                     | 役割                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inlineCssomStyles(doc)` | 各 `<style>` の `sheet.cssRules` を結合して `<style>` テキストへ書き戻す（テキストが CSSOM ルールより短い場合のみ＝冪等）。`doc.adoptedStyleSheets` の各シートのルールを `<style data-proxy-adopted>` として `<head>` へ出力する。`cssRules` を読めないシート（cross-origin 等）は例外を握り潰してスキップし全損させない |

- **配線**: `browserFetch` で `page.content()` を呼ぶ直前に `page.evaluate(inlineCssomStyles)` を実行する。`inlineCssomStyles` は外部参照を持たず DOM グローバルのみで完結させる（`page.evaluate` がブラウザ context で実行するため。`doc` 引数の既定値はブラウザの `document`）。ブラウザティアでは常時実行（env フラグなし）。
- **テスト**: `inlineCssomStyles` を `document` 互換オブジェクトに対する単体テストで検証する。`page.evaluate` の I/O 配線は[テスト方針](../testing/policy.md)によりテスト対象外。

### 描画済み DOM のサイズ上限（DOM 概算関数・#144）

> 関連仕様: [プロキシ機能仕様 §browserFetch の振る舞い](../spec/features/proxy.md#browserfetch-の振る舞い) / [§中継本文のサイズ上限](../spec/features/proxy.md#中継本文のサイズ上限メモリ枯渇-dos-対策134)。対応 Issue: [#144](https://github.com/f8924919/web-proxy/issues/144)。

`readTextWithLimit`（#134）は `proxyFetch` のストリーム本文にしか効かず、`browserFetch` は `page.content()` で描画済み DOM を文字列化した時点で Node ヒープへ全量展開されるため上限検査が「手遅れ」になる。これを防ぐため `page.content()` の**前**に DOM サイズを概算して同じ上限で打ち切る。

| 関数 / 役割                                 | 役割                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `measureDomByteLength(doc?)`                | ブラウザ context 内で `doc.documentElement.outerHTML` の UTF-8 バイト数（`new TextEncoder().encode(...).length`）を返す。`page.evaluate` で実行するため `doc` 既定値はブラウザの `document`。バイト基準で #134 の上限と揃える（文字列長＝UTF-16 単位数だとマルチバイトを過小評価するため） |
| `domSizeExceedsLimit(byteLength, maxBytes)` | 概算バイト数が上限を超えるか判定する純粋関数。`readTextWithLimit` と同じく **`>`（厳密超過）** で判定する                                                                                                                                                                                  |

- **配線**: `browserFetch` で `inlineCssomStyles` 実体化の後・`page.content()` の直前に `page.evaluate(measureDomByteLength)` で概算し、`domSizeExceedsLimit(byteLength, maxBufferBytesFromEnv())` が真なら `page.content()` を呼ばずに `BodyTooLargeError` を投げる。測定 evaluate が失敗した場合は概算 0（上限内）として続行し、後段の `readTextWithLimit` を安全網に残す（ベストエフォート方針は `inlineCssomStyles` と同じ）。
- **伝播**: `fetchTarget`（`browseRelay.ts`）は `browserFetch` の `BodyTooLargeError` を `SsrfBlockedError` 同様にフォールバックさせず再 throw し、`relayBrowse` の取得時 `catch` が `413` を返す（展開後経路の 413 とメッセージ・ステータスを揃える）。 自動昇格ブロックでの扱いは [§昇格失敗時の巻き戻し](#昇格失敗時の巻き戻し253) を参照（#253）。
- **テスト**: `measureDomByteLength`（`document` 互換オブジェクト・マルチバイト）と `domSizeExceedsLimit`（境界値）を単体テスト対象とする。`page.evaluate` の I/O 配線は[テスト方針](../testing/policy.md)によりテスト対象外。

### ブラウザ実行基盤の差し替え（純粋関数 + `getBrowser`・#71）

> 関連仕様: [プロキシ機能仕様 §ブラウザ実行基盤](../spec/features/proxy.md#ブラウザ実行基盤バックエンドの差し替え71)。比較・デプロイは [setup.md §9](../setup.md#9-本番デプロイブラウザ実行基盤71)。

`browserFetch` の**インターフェース契約（`(url, options?) => {response, finalUrl}`）を不変**に保ったまま、ブラウザの実行場所だけを差し替えられるようにする。差し替え接合点は `getBrowser()` の 1 関数のみ。

| 純粋関数                     | 役割                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `browserBackendFromEnv(env)` | `PROXY_BROWSER_CDP_URL` があれば `{ mode: "cdp", endpoint }`、無ければ `{ mode: "launch" }` を返す（既定 launch） |

- **`getBrowser()` の分岐**: `mode==="cdp"` なら `chromium.connectOverCDP(endpoint)`（外部サービス）、`launch` なら `chromium.launch()`（自前 Chromium 同梱）。いずれも `Browser` 型を返すため呼び出し側は不変。
- **起動の失敗を残さない**: 起動中の Promise（`launching`）は、失敗したときも `null` に戻す。残すと、一度の失敗で以後の要求がすべて同じ例外になる。
- **切断時の再接続**: 取得した `Browser` の `disconnected` で共有参照（`sharedBrowser`）を `null` に戻し、次回呼び出しで再接続させる（外部 CDP は idle 切断し得るため。launch も同様にクラッシュ復帰）。`isConnected()` チェックと併用。
- **同時実行・タイムアウト・リーク防止（本番）**: `PROXY_BROWSER_MAX_CONCURRENCY`（既定 2）の簡易セマフォ、`PROXY_BROWSER_TIMEOUT_MS`（既定 15000）、context はリクエスト単位で `finally` に `close()`（ブラウザは再利用）。本番想定値は [setup.md §9](../setup.md#9-本番デプロイブラウザ実行基盤71) を参照。

### アンチボット対策（egress IP プロキシ / stealth・#73）

> 関連仕様: [プロキシ機能仕様 §アンチボット対策](../spec/features/proxy.md#アンチボット対策egress-ip--stealth73)。

egress IP が支配的なため、最小実装に留める（突破は保証しない）。

| 純粋関数 / 定数            | 役割                                                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browserProxyFromEnv(env)` | `PROXY_BROWSER_PROXY_SERVER`（+ 任意 `..._PROXY_USERNAME` / `..._PROXY_PASSWORD`）から Playwright の `{ server, username?, password? }` を組み立てる。未設定なら `undefined`（プロキシ無し） |
| `STEALTH_LAUNCH_ARGS`      | 自前 `chromium.launch()` に渡す Chrome フラグ（`--disable-blink-features=AutomationControlled`）                                                                                             |
| `STEALTH_INIT_SCRIPT`      | 全 context に注入する init script（`navigator.webdriver` を隠す）                                                                                                                            |

- **egress IP（プロキシ経路）**: `openBrowser()` の `launch` 分岐で、`browserProxyFromEnv()` の結果を[出口フィルタ](#srclibproxyegressfilterts)の上流として渡す。`chromium.launch` の `proxy` は常にフィルタを指す。CDP 分岐は外部サービス側の IP プールに委ねるため適用しない。
- **stealth（launch のみ・args）**: `launch` 分岐で `STEALTH_LAUNCH_ARGS` を付与。CDP（外部サービス）はサービス側 stealth に委ねるため args は渡せない（接続のみ）。
- **stealth（両バックエンド・init script）**: `browserFetch` の `newContext` 直後に `context.addInitScript(STEALTH_INIT_SCRIPT)` を呼ぶ。launch / CDP の両方で各ページのスクリプト実行前に `navigator.webdriver` を隠す。
- **テスト**: `browserProxyFromEnv`（純粋関数）と stealth 定数の内容を単体テスト対象とする。`addInitScript` の I/O 配線は[テスト方針](../testing/policy.md)によりテスト対象外。

### `browserFetch(url, options?)`（ランタイム配線・I/O）

- **Playwright は遅延ロード**（`await import("playwright")`）。ティアが使われない限り読み込まない（バンドル肥大・常時ロードを避ける）。バックエンドは `getBrowser()` が `browserBackendFromEnv()` に従い launch / CDP を選ぶ（#71）。
- **SSRF**: 3 つの層で守る（[機能仕様 §SSRF（不弱化）](../spec/features/proxy.md#ssrf不弱化)）。
  - **接続**: 自前 Chromium の通信は[出口フィルタ](#srclibproxyegressfilterts)が止める。主となる防御はこれ。
  - **要求**: `installSsrfGuard` の `context.route` 傍受。Playwright は転送の 2 ホップ目以降でハンドラを呼ばず、WebSocket と先読みでも呼ばないため、これだけでは足りない。CDP 接続のためと、多層防御として残す。`route.fetch({ maxRedirects: 0 })` で受けた転送を `route.fulfill` で返しても、Chromium がその転送を追い、ハンドラは呼ばれない。
  - **本文**: `recordNavigations` がメインフレームの遷移を記録し、`assertNavigationsAllowed` が `page.content()` の**後**に検査する。前に置くと、JS や meta refresh による遷移を取りこぼす。`page.content()` は遷移と重なると例外になるので、例外のときも検査し、遮断なら `SsrfBlockedError` を優先する（そのままでは中継ティアへフォールバックし、403 にならない）。自前 Chromium では接続は既に止まっており、403 として返すための判定にあたる。
- **コンテキスト**: 既定 UA（`PROXY_USER_AGENT` で上書き可、`fetch.ts` の `DEFAULT_USER_AGENT`）を適用し、リクエストごとに新規 context を作って分離する。
- **認証情報**（[機能仕様 §ブラウザティアでの Cookie / Authorization](../spec/features/proxy.md#ブラウザティアでの-cookie--authorization)）: `extraHTTPHeaders` は使わない。context のすべての要求に付くため第三者にも届き、一方で Chromium は最初のページ読み込みからその `Cookie` を落とす。
  - **Cookie**（`installCookies`）: `options.cookies`（jar の属性つきの Cookie）を CDP の `Network.setCookies` で登録する。`context.addCookies` は `Partitioned` を「第三者の枠の中」の Cookie としてしか登録できず、対象に送られない。1 件でも不正だと全件が拒まれるので、失敗したら 1 件ずつやり直す。属性をそろえるのは、サイトの更新が別の Cookie として並び、古い値も送られ続けるのを防ぐため。`HttpOnly` を一律に付けると、JS が書き直す確認用の Cookie を更新できず、確認ページを通れなくなる。
  - 公開サフィックスの `Domain` を渡すと、Chromium は拒まずに、そのサフィックス自身のホストの Cookie にする。別のサイトへ届くので、登録後に対象のホストのものでなければ消す。
  - **Authorization**（`attachAuthorization`）: 専用の CDP セッションの `Fetch.enable` で、対象 origin の要求だけを止めて付ける。止めるのは転送のホップごとで、付けたヘッダーは次のホップへ引き継がれない。`route.continue({ headers })` は、Playwright が転送先にも同じヘッダーを付け直すため使えない。
- **取得**: `page.goto`（`resolveBrowserWaitConfig` の待機）→ settle 待ち → `inlineCssomStyles` 実体化 → **DOM サイズ概算（`measureDomByteLength`）で上限超過なら打ち切り（#144）** → `page.content()`（本文）/ `page.url()`（finalUrl）。失敗時もベストエフォートで収集して返すが、`page.url()` が http(s) でない（何も読み込めていない）ときは例外にして、中継ティアへのフォールバックに任せる。
- **Cookie ウォーミング**: `diffCookies` の更新分を `cookieToSetCookie` で `Set-Cookie` 化し、`text/html` の `Response` ヘッダーへ載せる。以降は `relayBrowse` がこれを `cookieJar.store(...)` で jar へ取り込む（ブラウザへは返さない）。削除分は `removedCookies`、変わらなかったものは `unchangedCookies` で返し、`relayBrowse` の `fetchViaBrowser` が反映する。後者は、対象と別の origin で終わったときだけ、その jar にない名前を足すのに使う。削除を `Set-Cookie` で表さないのは、別のサイトで終わったときに保存先の origin が対象と異なるため。
- **ライフサイクル**: ブラウザはプロセス内で再利用し、context はリクエストごとに作って確実に close する。同時実行数を上限（`PROXY_BROWSER_MAX_CONCURRENCY`、既定 2）で絞る。
- **テスト**: 純粋関数（上記）を単体テスト対象とする。SSRF に関わる配線（フィルタつきの起動、起動失敗時のやり直し、`installSsrfGuard` の判定、遷移先の検査）は、`playwright` を差し替えて確かめる（`tests/lib/proxy/ssrfTarget.test.ts`・[テスト方針](../testing/policy.md) §1.3）。認証情報の渡し方も同じ方法で確かめる（`tests/lib/proxy/browserFetch.wiring.test.ts`）。第三者に届かないことと、jar との往復は、`npm run check:egress` が実際の Chromium で確かめる。それ以外のブラウザ I/O はテスト対象外。
- **既知の制約（#123）**: 配信する `page.content()` は hydration 後の DOM のため、クライアントの再 hydration で React の hydration エラー（`#418` 等）が console に多発する。実害なし（コンソールノイズ）と切り分け済みで、低減策は体験を壊すリスクから意図的に見送る。詳細は[機能仕様 §既知の制約: クライアント再 hydration](../spec/features/proxy.md#既知の制約-クライアント再-hydration123)。

---

## `src/lib/proxy/egressFilter.ts`

> 関連仕様: [プロキシ機能仕様 §SSRF（不弱化）](../spec/features/proxy.md#ssrf不弱化)

**役割**: 自前 Chromium の通信を必ず通すローカルの HTTP プロキシ（出口フィルタ）。要求ごとに宛先を検査し、検査に通ったアドレスにだけ接続する。`browserFetch.ts` の `openBrowser()` が Chromium と一緒に起動し、ブラウザの切断で閉じる。

**プロキシにする理由**: Playwright の傍受は要求の種類ごとに抜けがあり（前節）、種類を並べて塞ぐ方式では、並べ忘れと Chromium の新機能が穴になる。接続の段階に置けば、通信の種類によらず 1 か所で検査できる。検査と接続を同じ処理が行うので、アドレスの固定もできる。

- **検査と接続**: どの経路も `resolveDestination` を先に呼び、宛先のポート（`allowedPortsFromEnv`）とアドレス（`resolveSsrfAllowed`）を検査する。上流なしでは、返ったアドレスだけを `net.connect` の `lookup` で渡し、再解決しない。`http://` は絶対形式の要求を受けて中継し、`https://` と WebSocket は CONNECT のトンネルで、中身には触れない（TLS と HTTP/2 は Chromium と中継先の間で保たれる）。
- **上流プロキシ**: `http` / `https` の上流へは、平文を絶対形式で、それ以外を CONNECT で渡す。`socks5` へは、すべてトンネルで渡す（認証なし。Chromium も SOCKS5 の認証に対応していない）。上流の認証情報はフィルタが付け、Chromium には渡さない。**検査を省くのは、設定された上流への接続だけ**にする。上流の IP やポートを許可リストに足すと、ページから上流のホストへ届くようになる。
- **`undici` の `ProxyAgent` / `Socks5ProxyAgent` は使わない**: 前者は平文にも CONNECT を使い、`:80` への CONNECT を断る上流で失敗する。後者は、応答と続くデータが同じ塊で届くとデータを失う（7.30.5 で確認）。
- **遮断の伝え方**: 平文の要求は、エラー応答を返さずに切断する。応答の本文が、ページの内容として扱われないようにするため。CONNECT には 403 / 502 を返す。
- **認証**: 起動ごとの乱数を `chromium.launch` の `proxy` に渡し、合わない要求には 407 を返す。同じホストの別プロセスに、出口や上流の認証情報を使わせないため。
- **ループバックの除外を取り消す**: Chromium は既定で `localhost` やリンクローカルをプロキシに通さない。`bypass: "<-loopback>"` でこれを取り消す。Playwright も既定で付けるが、環境変数で外せるため明示する。
- **WebRTC**: UDP はプロキシを通らない。`EGRESS_LAUNCH_ARGS`（`browserFetch.ts`）で止める。有効な引数の名前は headless shell と通常の Chromium で異なり、効かない名前は警告なしに無視されるので、両方を渡す。
- **切断の扱い**: `error` のリスナーは、最初の `await` より前に付ける。名前解決の間に相手が切断すると、リスナーの無い `error` でプロセスが落ちるため。
- **テスト**: `tests/lib/proxy/egressFilter.test.ts`（[テスト方針](../testing/policy.md) §1.4）。Chromium が本当にすべての通信をフィルタへ通すかは Jest では確かめられず、`npm run check:egress`（[setup.md §8.5](../setup.md#85-出口フィルタの検査実際の-chromium)）で見る。

---

## `src/lib/proxy/promotion.ts`

> 関連仕様: [プロキシ機能仕様 §ヒューリスティック自動ティア昇格](../spec/features/proxy.md#ヒューリスティック自動ティア昇格崩れチャレンジ検出)。対応 Issue: [#70](https://github.com/f8924919/web-proxy/issues/70)。

**役割**: 中継ティア（`proxyFetch`）の初回応答から「崩れ / チャレンジ」を検出し、ブラウザティアへ自動昇格すべきかを判定する。明示 allowlist（`shouldUseBrowser`）を**補助**するヒューリスティックで、`browserFetch.ts` のティア判定とは独立したモジュールに切り出す。

### 昇格判定・有効化（純粋関数）

| 純粋関数                                            | 役割                                                                                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `autoPromoteEnabledFromEnv(env)`                    | `PROXY_BROWSER_AUTO_PROMOTE`（`true` / `1` / `on` で有効、既定無効）を解釈する                                                                                                             |
| `shouldPromoteToBrowser(html, status, contentType)` | `text/html` 応答について、チャレンジ語句 / `<noscript>` 主体 / `403`・`503` / 空 SPA シェル（#160）のいずれかを検出したら `true`。非 HTML は常に `false`（空 body 単独は判定材料にしない） |

- **チャレンジ語句**: `enable javascript` / `enablejs` / `checking your browser` / `recaptcha` / Cloudflare チャレンジ等の語句を本文（小文字化）に含むか判定する。
- **`<noscript>` 主体**: `<noscript>` を含み、かつ `<script>` / `<style>` / `<noscript>` を除いた可視テキストが極小であるかで判定する。
- **除去用正規表現の終了タグ（#246）**: 可視テキスト抽出（`visibleTextOutsideNoscript`）で `<script>` / `<style>` / `<noscript>` を内容ごと除去する際、終了タグは `</script(?:\s[^>]*)?>` 形式で照合し、**`>` 直前の空白・改行**（`</script >` / `</script\n>`・HTML 仕様上正当）と**属性付き終了タグ**（`</script bar>`・HTML5 ではパースエラーだがブラウザは属性を無視して終了タグ扱いする）の双方を許容する。固定文字列 `</script>` だけで照合すると除去に失敗し、要素の中身が可視テキストとして数えられて昇格が検出漏れする（開始タグ側の `<noscript[\s>]` と対称にする）。**タグ名の直後には空白か `>` を要求する**のが要点で、これにより `</scriptfoo>` のような別トークンを終了タグと誤認しない（`</script[^>]*>` まで緩めると誤認する）。CodeQL `js/bad-tag-filter` はこの 2 形態の両方に追従して初めて解消する。
- **空 SPA シェル（#160）**: ① 既知の SPA マウント先要素の存在（`SPA_ROOT_IDS` = `root` / `__next` / `app` / `app-root`・タグ種別不問・ID 完全一致は id 値直後の引用符/空白/`>` を先読み `(?=[\s>])` で担保）② 外部 `<script src>` の存在（`src` は独立属性として照合し `data-src` 等を弾く）③ 可視テキスト極小、の **3 条件 AND** で判定する。クライアント描画 SPA（中継ティアでは `location.pathname` がプロキシパスになり描画されない）を昇格対象にする。`node-html-parser` は使わず `promotion.ts` 既存の正規表現方針に揃える。

### 再昇格抑止（`PromotionGuard`・インメモリ状態）

- 同一 URL（`ホスト + パス` 単位・**クエリ無視**）を短時間ウィンドウ内で一度昇格したら再昇格しないことで、`proxyFetch` → `browserFetch` の二重取得を URL あたり高々 1 回 / ウィンドウに制限する。
- `loopGuard.ts` / `rateLimit.ts` と同じ `Map<key, timestamps[]>` のスライディングウィンドウ方式（既定ウィンドウ 60 秒、プロセス再起動でリセット）。
- 共有インスタンス `promotionGuard` を `route.ts` が利用する。`tryPromote(target)` は再昇格可なら記録して `true`、抑止中なら `false` を返す。
- **テスト**: 純粋関数（`autoPromoteEnabledFromEnv` / `shouldPromoteToBrowser`）と `PromotionGuard` のウィンドウ挙動を単体テスト対象とする（[テスト方針](../testing/policy.md)）。`browserFetch` 本体（I/O）はテスト対象外。

### 昇格失敗時の巻き戻し（#253）

昇格ブロック（`browseRelay.ts`）は `browserFetch` の結果を**いったんローカルに受け、本文読み取り（`readTextWithLimit`）まで成功して初めて** `res` / `finalUrl` / `outHeaders` / `html` をまとめて差し替える。**成功時のみ 4 値を返すヘルパー関数**に切り出し、部分代入が型レベルで起きない形にする（`fetchTarget` と同型）。

先に一部だけ差し替えると、最後の本文読み取りが失敗したときに「`html` は中継ティア・それ以外はブラウザティア」という**混在応答**になり、中継ティアの HTML をブラウザティアの `finalUrl` 基準で書き換えてブラウザティアのステータス・ヘッダーで返してしまう（[#253](https://github.com/f8924919/web-proxy/issues/253) の不具合）。

**差し替える変数は `res` / `finalUrl` / `outHeaders` / `html` の 4 つのみ**。`contentType` は昇格判定にしか使わないため更新しない。

#### 巻き戻さないもの

| 対象                                            | 扱い                                         | 理由                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cookieJar` への書き込み（`storeRelayCookies`） | 巻き戻さない（本文読み取りより**前**に呼ぶ） | `browserFetch` 自体は成功しており、取得した Cookie はターゲットが正当に発行したもの。[Cookie セッションウォーミング](../spec/features/proxy.md#cookie-セッションウォーミング)はブラウザティアの意図した機能なので次回以降のために保持する                                                                                                    |
| `promotionGuard` の抑止ウィンドウ               | 巻き戻さない（解放系メソッドを持たない）     | 失敗時に解放すると、**常に失敗する URL に対してリクエストごとにブラウザを起動できる**ようになり、#70 が定めた「URL あたり高々 1 回 / ウィンドウ」というコスト上限（増幅可能な DoS 面）が崩れる。抑止キーは `host + path` のみで IP / セッションを含まないため、失敗した昇格は**同一 URL を見る全ユーザーに 60 秒間影響する**（自己回復あり） |

> **Cookie を残すトレードオフ**: `cookieJar.store` は**名前単位の後勝ち upsert** なので、ブラウザティアの Cookie は同名の中継ティア Cookie を上書きする。巻き戻し時に返すのは中継ティアの HTML なので、「セッション A で描画された HTML を返しながら、以降のサブリソース / フォーム送信はセッション B の Cookie で飛ぶ」というずれが起きうる。影響は次回ナビゲーション以降に限られ、この分岐に到達する確率も低いため、ウォーミングの利得を優先する。

#### コミット順序の不変条件

`sanitizeHeaders` は `new Headers()` を返す純粋関数だが、**`issueSessionCookie` は引数の `Headers` を破壊的に変更する**（`append`）。したがって:

- `issueSessionCookie` を適用するのは**候補側の新規 `Headers`（`sanitizeHeaders` の戻り値）のみ**。初回の `outHeaders` には触らない
- **コミット時に候補ヘッダーへの `issueSessionCookie` 適用を忘れない**。忘れるとセッション ID の Cookie が発行されず、リクエストごとに新セッションが切られて jar が機能しなくなる（#151 Phase 1 の破壊）

正常系・巻き戻し系のどちらでも セッション ID の `Set-Cookie` が**ちょうど 1 個**になることをテストで固定する。

#### 昇格ブロックでの `BodyTooLargeError`・`SsrfBlockedError`（`fetchTarget` との違い）

**昇格ブロックは `fetchTarget` を経由せず `browserFetch` を直接呼ぶ。** そのため `fetchTarget` が持つ「`SsrfBlockedError` / `BodyTooLargeError` は再 throw して 403 / 413 にする」（#144）というルールは、**昇格ブロックには元から適用されていない**。`browserFetch` が DOM 概算超過で投げる `BodyTooLargeError` は現行コードでも巻き戻されており、今回 `readTextWithLimit` 由来のものを同じ扱いに揃えるだけである（発生源によって応答が変わる非対称を作らない）。

根拠は 3 つ。

1. **413 にしても何も守れない**。`browserFetch` は既に完了しており、`readTextWithLimit` は上限到達時に `reader.cancel()` してメモリを抑える。413 を返しても資源は一切節約されず、**セキュリティ上の利得ゼロで UX 退行のみ**になる
2. **再取得が発生しない**。#144 が「フォールバックさせない」根拠は「上限超過の中継先を別経路で再取得することになり挙動が揃わない」ことだが、昇格ブロックでは中継ティアの HTML を既に読み終えているため当てはまらない
3. **任意機能の副作用でページが見えなくなる退行を避ける**。自動昇格（`PROXY_BROWSER_AUTO_PROMOTE`）は既定 OFF の任意機能であり、有効にしただけで従来見えていたページが 413 になるのは受け入れられない

`SsrfBlockedError` も同様に巻き戻す。`browserFetch` は昇格時にも `assertSsrfAllowed` を実行するため DNS が変われば投げうるが、**返す中継ティアの本文は SSRF 検査済みの経路で取得したもの**であり開示リスクはない。「SSRF は握り潰さず必ず 403」という他経路の原則に対する**明示的な例外**である。

> 昇格ブロックの `catch` は**すべての例外を握り潰す**。ここで握り潰してよいのは best-effort の昇格に限られるので、将来 `browserFetch` に伝播させるべきエラー型（認可・ポリシー違反など）が増えたら、この `catch` に明示的な例外を書くこと。

---

## `src/lib/proxy/rbi.ts`（設計案・#193。実装はモック PoC のみ）

> 対応 Issue: [#193](https://github.com/f8924919/web-proxy/issues/193)（調査スパイク）。検討経緯・PoC 実測は [docs/task/193-rbi-selfhost-poc.md](../task/193-rbi-selfhost-poc.md)。**relayBrowse への配線・実バックエンド（Kasm / Neko）・spec 反映は本採用タスクで行う（本節は設計の正本、現時点の実装はモックバックエンドと判定純粋関数まで）。**

**役割**: 書き換え方式でも headless ブラウザティアでも成立しないサイトを、RBI（Remote Browser Isolation。Kasm / Neko の対話ストリーム）へフォールバックさせる**第三ティア**の判定。中継（`proxyFetch`）→ ブラウザ（`browserFetch`）→ RBI の三層エスカレーションの最上段にあたる。

### 契約の決定（`{response, finalUrl}` には載せない）

RBI は「1 リクエスト = 1 文書」ではなく「セッション確立 + 継続ストリーム（WebRTC / VNC）」のモデルのため、`browserFetch` のインターフェース契約（`(url, options?) => {response, finalUrl}`）には**載せない**。代わりに**セッション仲介契約**を新設する:

```ts
interface RbiBackend {
  createSession(
    targetUrl: string,
    seedCookies?: CookieSeed[]
  ): Promise<{ sessionId: string; sessionUrl: string }>;
  destroySession(sessionId: string): Promise<void>;
}
```

- RBI 経路が選ばれた場合、`relayBrowse` は本文の取得・書き換えを行わず、`createSession` が返す `sessionUrl` へユーザーを誘導する。以降のユーザー操作はブラウザと RBI バックエンド間の直接ストリームであり、本プロキシの書き換えパイプラインは関与しない。
- したがって `rewrite.ts` のスクリプト注入群・`sw.js` の横取りは RBI 経路では**丸ごと不要**（[#72 §5](../task/archive/72-rbi-isolation-spike.md) の「書き換え方式は RBI 非対象サイト向けの軽量フォールバックへ降格」の実現形）。
- `seedCookies` は cookieJar のログイン状態を RBI セッションへ引き継ぐ**将来拡張の余地**（PoC・初期採用では未実装）。現状は RBI セッションは jar の状態を持たず**コールドスタート**し、RBI 内で確立した Cookie も jar へ戻らない（既知の制約。#73 の主シグナル＝egress IP 起因ブロックは Cookie 非依存のため初期は許容）。

### 誘導方式の比較（決定: PoC は 302、本採用第一候補は iframe 埋め込み）

| 方式            | 利点                                                                          | 欠点                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 302 直誘導      | 最も単純・疎結合                                                              | プロキシのコンテキスト（アドレスバー UI・`__pxy_auth` 認証境界）から完全離脱。`RBI_BASE_URL` オリジンの生 URL が露出 |
| iframe 埋め込み | プロキシの UI・認証境界を保持し体験が一貫（Hyperbeam の埋め込みモデルと同型） | RBI 側の `CSP frame-ancestors` 許可が必要（Kasm / Neko は自前ホストのため制御可能）。実装コスト増                    |
| 誘導ページ      | 明示遷移のワンクッション（上記の中間）                                        | 1 クリック増える                                                                                                     |

- **PoC は最小の 302** で契約を検証し、**本採用時は iframe 埋め込みを第一候補**として再評価する（2026-07-05 ユーザー確認済み）。契約（`createSession` → `sessionUrl`）は誘導方式に依存しないため、この差し替えで `RbiBackend` は変わらない。

### セキュリティ要件

- **SSRF**: RBI 経路は中継・ブラウザティアをスキップするため、そのままでは `assertSsrfAllowed` を一度も通らない。**`createSession` 前に `assertSsrfAllowed(targetUrl)` を必須**とし、RBI が SSRF 踏み台になる穴を塞ぐ（2026-07-05 ユーザー確認済み）。ただし実際のナビゲーションは RBI 側 Chromium が再解決するため IP ピン留めは効かず、`browserFetch` の CDP 接続と同様に、検査の後の通信は止められない（既知の制約）。
- **sessionUrl はケーパビリティ URL**: 302 の `Location`（履歴・`Referer` に残る）に載るため、推測不能な ID・TTL 束縛（可能なら初回接続で失効する単回バインド）を要件とする。`sessionUrl` のオリジンは `RBI_BASE_URL` に一致することを検証する（オープンリダイレクト防止）。
- **認証境界**: `PROXY_AUTH_TOKEN` 有効時、302 誘導はユーザーを認証ゲート外（RBI バックエンド）へ出す。RBI 側認証との橋渡しは本採用時の検討事項。

### 判定（純粋関数・既存 2 関数の再利用）

| 純粋関数 / 定数              | 役割                                                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rbiBackendFromEnv(env)`     | `RBI_BACKEND`（`off` / `mock` / `kasm` / `neko`、既定 `off`）と `RBI_BASE_URL` から設定を組み立てる。`off` なら RBI 判定全体を無効化                                                                                            |
| `shouldUseRbi(url, config)`  | allowlist 方式（`RBI_FORCE_HOSTS`、`shouldUseBrowser` と同型のホスト照合）。明示指定サイトは最初から RBI へ                                                                                                                     |
| `shouldPromoteToRbi(result)` | **ブラウザティアの出力**に `shouldPromoteToBrowser(html, status, contentType)` を再適用し、真（= ブラウザ昇格後もチャレンジ / 崩れが解消しない）なら RBI 昇格候補とする（判定ロジック新設なし・既存ヒューリスティックの再利用） |

- **#73 との接合点**: 「ブラウザティアでもチャレンジが解消しない」は egress IP 起因ブロックの主シグナルであり、residential egress を持つ RBI バックエンドへ振り向ける判断材料になる。egress の手配・検出の高度化（IP 品質分類等）は #73 の領域とし、本設計はこのシグナル 1 本で接合する。

### 再昇格抑止（`RbiGuard`）・セッション上限（`RbiSessionLimiter`）・インメモリ状態

- **`RbiGuard`**: `PromotionGuard` と同型のスライディングウィンドウ（`ホスト + パス` 単位）で再昇格を抑止する。責務はウィンドウ抑止のみに絞る。
- **`RbiSessionLimiter`**: 同時セッション数上限（`RBI_MAX_SESSIONS`）は増減する生カウンタのため、ウィンドウ方式と混ぜず `ConcurrencyLimiter` と同型の `acquire(): release` として分離する。TTL（`RBI_SESSION_TTL_MS`）失効・`destroySession` 時に release と対応づける（セッションリーク防止。TTL 失効時に `destroySession` を呼ぶ掃除役の配線は本採用時の設計事項）。
- **既知の制約**: いずれもインメモリ前提のため複数インスタンス構成では上限を共有できない。本採用時に複数インスタンスへ広げる場合は共有ストア（DB / Redis 等）が必要（本 PoC では単一インスタンス前提と明記して見送り）。

### 配線案（本採用時。PoC では実装しない）

1. `relayBrowse` 冒頭: `shouldUseRbi(url)` が真なら `assertSsrfAllowed` → `createSession` → 誘導（中継・ブラウザティアをスキップ）。**この経路の `createSession` 失敗時は通常のティア選択へフォールスルー**する（まだ何も取得していないため）。
2. ブラウザティア応答後: `shouldPromoteToRbi(result)` かつ `rbiGuard.tryPromote(target)` が真なら `assertSsrfAllowed` → `createSession` → 誘導。**この経路の失敗時は取得済みのブラウザティア結果をそのまま返す**（RBI はベストエフォートの改善であり可用性を下げない）。
3. **前提の明記**: RBI 自動昇格（手順 2）はブラウザティアの実行が前提。ブラウザティアが走らないサイト（allowlist 外かつ自動昇格 off）では `RBI_FORCE_HOSTS` 指定以外で RBI へ到達しない（段階エスカレーションの意図どおり）。
4. **本採用時の検討事項**: `relayConcurrencyLimiter`（誘導応答で即解放）と `RbiSessionLimiter`（セッション生存中保持）はライフサイクルが異なる別カウンタになる点の整理。

### 環境変数（案）

| 変数                 | 意味                                                                                                                                               | 既定  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `RBI_BACKEND`        | `off` / `mock` / `kasm` / `neko`                                                                                                                   | `off` |
| `RBI_BASE_URL`       | RBI バックエンドの URL（セッション URL の生成元・オリジン検証の基準）                                                                              | なし  |
| `RBI_FORCE_HOSTS`    | 最初から RBI へ送るホストの allowlist（カンマ区切り）                                                                                              | 空    |
| `RBI_MAX_SESSIONS`   | 同時セッション数上限。既定 `5` は安全側の据え置き（フェーズ2 実測 約 0.9 コア / 0.9GB / 3Mbps per セッションを根拠にホスト資源に合わせて調整する） | `5`   |
| `RBI_SESSION_TTL_MS` | セッションの生存時間                                                                                                                               | 15 分 |

- **テスト**: 純粋関数（`rbiBackendFromEnv` / `shouldUseRbi` / `shouldPromoteToRbi`）と `RbiGuard`（ウィンドウ）・`RbiSessionLimiter`（上限・release 冪等）、`MockRbiBackend`（`RBI_BASE_URL` オリジンの推測不能な `sessionUrl` を返す PoC 用実装）を単体テスト対象とする（[テスト方針](../testing/policy.md)）。実バックエンドへの接続 I/O はテスト対象外。

---

## `src/lib/proxy/rewrite.ts`

**役割**: HTML / CSS の URL を書き換える。

### HTML 書き換え（`node-html-parser` 使用）

信頼できない入力に当てるため、本文の大きさに比例する時間で終わる書き方にする。上限（[§rewritePool.ts](#srclibproxyrewritepoolts)）は、知らない遅さに備える最後の守りとして別に置く。

- 要素の一覧は `getElementsByTagName("*")` で 1 回だけ作り、そこから選ぶ。`querySelectorAll` は、入れ子の深さの 2 乗の時間がかかる。
- 要素を取り除くときは、`remove()` を 1 つずつ呼ばず、まとめて行う（`removeAll`）。
- 増える文字数は、URL を作るたびに数える（`spendGrowth`）。つなげた後で数えると、つなげる時点の確保でメモリが尽きる。
- 空要素（`<br>` など）は、文書に現れた綴りを `voidTag` で渡す。パーサーは `<Br>` を空要素と認識せず、`parseNoneClosedTags` と組み合わさると、後ろの内容が出力から消える。
- URL の解析には `URL.parse` を使う（`parseUrl`）。`URL.canParse` は、Node の版によって正しい URL にも `false` を返すため使わない。`new URL` の例外は、不正な URL が多いと遅くなるので、`URL.parse` の無い古い Node（20.9 や 22.0 など）だけで使う。その版では、不正な URL の多いページは時間の上限に当たりやすく、CSS では応答が止まる時間が延びる。
- 開始タグの直後への挿入は、タグの先頭と `>` を 2 段で探す（`insertAfterTag`）。
- `parse` には `parseNoneClosedTags: true` を渡す。既定では、閉じないタグが消えて `<body>` などの注入先を失い、消す処理にも 2 乗の時間がかかる。

変えるときは、`rewrite.test.ts` と `tests/artifact/rewrite-worker.test.mjs` の「大量にある」の試験に、その書き方を足す。

相対 URL は `baseUrl` を基準に絶対 URL へ変換してからエンコードする。

| 対象                                                                                                 | 書き換え先                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<a href>`                                                                                           | `/browse/<scheme>/<host>/<path>`                                                                                                                                                                                                                                                                         |
| `<form action>`                                                                                      | `/browse/<scheme>/<host>/<path>`                                                                                                                                                                                                                                                                         |
| `<iframe src>`                                                                                       | `/browse/<scheme>/<host>/<path>`（#135）                                                                                                                                                                                                                                                                 |
| `<img src>` / `<source src>`                                                                         | `/api/proxy/<scheme>/<host>/<path>`                                                                                                                                                                                                                                                                      |
| `<video src>` / `<audio src>`                                                                        | `/api/proxy/<scheme>/<host>/<path>`（#135）                                                                                                                                                                                                                                                              |
| `<video poster>`                                                                                     | `/api/proxy/<scheme>/<host>/<path>`（#183）                                                                                                                                                                                                                                                              |
| `<img srcset>` / `<source srcset>`                                                                   | 各候補 URL を `/api/proxy/<scheme>/<host>/<path>`（記述子保持）                                                                                                                                                                                                                                          |
| `<link href>`                                                                                        | rel 別: 書き換え系 rel（stylesheet/preload 系・icon 系/manifest）は `/api/proxy/<scheme>/<host>/<path>`、接続ヒント系（preconnect/dns-prefetch/compression-dictionary）は要素ごと削除、情報系は維持（#189。[機能仕様 §`<link>` の rel 別取り扱い](../spec/features/proxy.md#link-の-rel-別取り扱い189)） |
| `<script src>`                                                                                       | `/api/proxy/<scheme>/<host>/<path>`                                                                                                                                                                                                                                                                      |
| `<meta http-equiv=refresh>`                                                                          | `/browse/<scheme>/<host>/<path>`                                                                                                                                                                                                                                                                         |
| `<base href>`                                                                                        | 解決基点へ取り込み後に `href` を除去（#135）                                                                                                                                                                                                                                                             |
| `<object data>` / `<embed src>`                                                                      | 画像は `/api/proxy/…`、ほかは `/browse/…`。SVG は分離モードだけ `/browse/…`（`embeddedUrl()`・#391）                                                                                                                                                                                                     |
| `<input type=image src>` / SVG `<image>` の `href`・`xlink:href` / `<body>`・表の要素の `background` | `/api/proxy/<scheme>/<host>/<path>`（#391）                                                                                                                                                                                                                                                              |
| `style` 属性                                                                                         | `rewriteCss` を適用（#391）                                                                                                                                                                                                                                                                              |
| インライン `<style>` のテキスト                                                                      | `rewriteCss` を適用（`url()` / `@import` を `/api/proxy` へ・#185）                                                                                                                                                                                                                                      |

> アセット系（`<img>`/`<link>`/`<script>`/`srcset`/CSS）は `assetUrl()` → `proxyPath.ts` の `buildProxyPath()`（`/api/proxy/...`・#100）、ナビゲーション系（`<a>`/`<form>`/meta refresh）は `browseUrl()` → `browsePath.ts` の `buildBrowsePath()`（`/browse/...`・#115）でパス反映形式に組み立てる（[機能仕様 §プロキシ URL スキーム](../spec/features/proxy.md#プロキシ-url-スキームパス反映)）。両者は同形のスキームで、`%2F`/非 ASCII の percent-encoding を保持する（#111）。

`<meta http-equiv="refresh" content="<遅延>;url=<TARGET>">` は `content` 内の `url=` を正規表現で抜き出し、`<a href>` と同じ `browseUrl()` で書き換える（遅延値は保持）。ルート相対 `url` がプロキシオリジン直下へ解決されて離脱するのを防ぐ。`<noscript>` 内の meta refresh はパーサが生テキスト扱いするため対象外（[機能仕様 §meta refresh の書き換え](../spec/features/proxy.md#meta-refresh-の書き換え)の制限）。

`<img>` / `<source>` の `srcset` は純粋関数 `rewriteSrcset(value, baseUrl)` で各候補に分解し、URL 部のみ `assetUrl()` で書き換え記述子を保持して再結合する。WHATWG srcset 解析に準じ URL 部を空白以外の連続文字として取り出すため `data:` URL 内のカンマで誤分割しない（[機能仕様 §srcset の書き換え](../spec/features/proxy.md#srcset-の書き換え)）。Next.js 製サイトの `<Image>` が出力する `/_next/image?url=…` をプロキシ origin 直下の最適化エンドポイントへ解決させず（400 回避）、上流の最適化 URL を中継する（#98）。

`src` を書き換える `<script>`、および `href` を書き換える resource rel の `<link>` からは `integrity` / `crossorigin` 属性を除去する（#188）。書換後は `/api/proxy` 経由の中継レスポンスとなり SRI ハッシュが一致せずブロックされるため（[機能仕様 §SRI 属性の除去](../spec/features/proxy.md#サブリソース整合性sri属性の除去)）。あわせて inline の `<meta http-equiv="Content-Security-Policy">`（enforce のみ。`...-Report-Only` は残す）を除去し、注入スクリプト・書換 src が CSP でブロックされるのを防ぐ（[機能仕様 §inline CSP（meta）の除去](../spec/features/proxy.md#inline-cspmetaの除去)）。

`<base href>` は書き換えの最初に処理する。文書内の最初の `<base href>` を `baseUrl` 基準で解決し、http(s) に解決できればそれを以降の全書き換えの実効解決基点（`effectiveBase`）として用いてから、すべての `<base>` 要素の `href` を除去する。残すと取りこぼし属性・実行時生成の相対 URL がブラウザによって `<base href>` 基準で解決され、プロキシ枠を外れた実サイト直アクセスを誘発し得るため（注入シムは `location.href` 基準で `<base>` を参照しない。[機能仕様 §`<base href>` の処理](../spec/features/proxy.md#base-href-の処理枠外離脱防止135)）。`<iframe src>` は `<a href>` と同じ `browseUrl()`（埋め込みページもブラウズ画面で開く）、`<video src>` / `<audio src>`・`<video poster>` は `<img src>` と同じ `assetUrl()` で書き換える（#135・#183）。

### CSS 書き換え

正規表現で `url(...)` と `@import` を `assetUrl()`（パス反映形式 `/api/proxy/<scheme>/<host>/<path>`）へ置換。`url(#id)` と http(s) に解決されない URL は、元の記述のまま返す（#391）。CSS のエスケープは戻してから解決し、出力では `\` と `"` を再びエスケープする（クエリ末尾の `\` が残ると、CSS の文字列が閉じず、後続の文字列が規則として読まれる）。

`url(...)` の正規表現（`CSS_URL`）は、中継先の CSS という信頼できない入力に当てる。同じ文字列を複数の選択肢で読める形にすると、閉じない `url(` に 16 進エスケープを並べるだけで処理時間が指数的に増え、サーバーが止まる。1 文字ずつの選択の繰り返しも、数 MB の `data:` URL でスタックがあふれる。変えるときは `rewrite.test.ts` の「固まらない」の試験に、その書き方を足す。

CSS ファイルの中継は応答を返すスレッドで動くので、`rewriteCssFile` は、増える文字数のほかに URL の解決の手間も数える（`spendCost`）。時間ではなく見積もりで数えるのは、サーバーの混み具合で結果が変わらないようにするため。見積もりは、エスケープを戻すなどの処理をする前に渡す。`URL` の解析は参照ごとに基点も読み直すので、その分も数に入れる。`String.replace` は一致をすべて集めてから関数を呼び、途中で打ち切っても時間が減らないため、1 つずつ置き換える（`replaceEach`）。

`rewriteCss` は fetch した `text/css`（`relayAsset`。上限を付けた `rewriteCssFile` から呼ぶ）に加え、`rewriteHtml` がインライン `<style>` 要素のテキストにも適用する（#185）。未書き換えだと絶対 / プロトコル相対の `url()` が初回ロードの SW ギャップ中に素の URL へ直接ロード＝離脱する（実測: en.wikipedia.org の外部リンクアイコン）。テキストの差し替えは `node-html-parser` のテキストノード置換で行い、CSS 中の `<` 等を HTML として再解釈させない。`style` 属性にも `rewriteCss` を適用する（#391）。`node-html-parser` の `setAttribute` は `&` をエスケープしないため、先に `&amp;` へ直して、クエリの `&copy` などが文字実体参照として読まれるのを防ぐ。CSSOM 動的操作は対象外（[機能仕様 §CSS URL 書き換え](../spec/features/proxy.md#css-url-書き換え)の既知の制限）。

### アドレスバー注入

`rewriteHtml` は URL 書き換えに加え、アドレスバー HTML スニペットを `<body>` 直後に注入する。バーは `position: fixed`、直後のスペーサー `#proxy-addressbar-spacer` の高さをバー実高へ同期してコンテンツの重なりを防ぐ（#108）。スニペット末尾の IIFE スクリプトが高さ同期に加え、全体 hydration サイトによるノード削除からの自己修復（同一ノード再挿入・#201）を担う（詳細は前段の[アドレスバー注入](#アドレスバー注入)を参照）。

注入スニペット `ADDRESS_BAR_HTML` は最終 URL（`currentUrl`）を `<input value="…">` へ埋め込む。この値は汎用関数 `escapeHtml`（`rewrite.ts`）で `& < > " '` を一括して HTML 実体参照へエスケープしてから差し込む。`currentUrl` は `new URL` 正規化済みで属性ブレイクアウト自体は塞がれているが、`&`（クエリ区切り）や `< > '` は URL 文法上そのまま含まれ得るため、出力エンコードの欠落による XSS（CWE-116）を防ぐ目的で一括エスケープを行う（#137）。

### GET フォーム送信横取りスクリプト注入

> 関連仕様: [プロキシ機能仕様 §GET フォーム送信の横取り](../spec/features/proxy.md#get-フォーム送信の横取り)

`rewriteHtml` は `<body>` 直後（アドレスバー・SW 登録に続けて）に、GET フォーム送信を横取りする `<script>` を注入する。パス反映ナビ形式（#115）では `action` がターゲットを**パス部**に持つため GET 送信でも消失しないが、SPA（React 等）が自前 submit ハンドラで実サイトへ後勝ち遷移する（#93）のを阻止するため横取りは維持する。

注入スクリプトは 3 経路で捕捉する。いずれも振り向け先の決定は純粋関数 `buildGetFormDestination`（＋共有ヘルパー `extractBrowseTarget` / `browseNavPrefix` / `buildBrowseDest`）を共用する。

```
(A) document に submit を capture で委任（動的フォーム・ネイティブ submit・requestSubmit にも効く）:
0. 自前のアドレスバー（#proxy-addressbar 内のフォーム）は独自 onsubmit を持つため除外
1. method が GET 以外 → 何もしない（POST 等はそのまま素通し）
2. 送信フォームの action（パス反映 …/browse/<scheme>/<host>/<path>）からターゲットを復元する
   （action から復元不可なら window.location から復元。後方互換で旧 ?url= 形式も復元可）
3. preventDefault + stopImmediatePropagation（SPA の自前 submit ハンドラ阻止。#93）し、
   ターゲットのクエリ全体を FormData（フォーム項目）で置き換える
4. パス反映プレフィックス（BASE_PATH 込みの …/browse/）を再利用し、
   <prefix><scheme>/<host>/<path>?<再構築クエリ> へ window.location.href で遷移する

(B) HTMLFormElement.prototype.submit のオーバーライド（#78）:
- form.submit()（プログラム送信）は submit イベントを発火しないため (A) で捕捉できない
  （例: Google 検索）。prototype を上書きして同じ buildGetFormDestination を適用する。
- 自前アドレスバー / GET 以外 / 復元不可（dest が null）/ 例外時は、元の submit を
  そのまま呼ぶ（挙動を変えない）。dest が得られた場合のみ location.href で遷移する。

(C) document に keydown を capture で委任（Enter キー。#164）:
- submit イベントも form.submit() も介さず、自前の keydown ハンドラで location.href へ
  実サイト絶対 URL を直接代入して遷移するサイト（例 www.yahoo.co.jp トップ検索）対策。
  location 系は改変不能のためフックできず、(A)(B) は空振りする。
- Enter 押下が「フォーム内 input の暗黙送信」相当のときのみ、サイトの keydown ハンドラより
  先に preventDefault + stopImmediatePropagation し、同じ buildGetFormDestination で遷移する。
- 誤捕捉回避: IME 変換中（isComposing / keyCode 229）・修飾キー併用は素通し。textarea や
  送信を伴わない input 型（button/submit/reset/checkbox/radio/file/image）・フォーム外 input・
  アドレスバーは対象外。dest が null なら preventDefault せず素通し（挙動を変えない）。
```

`buildGetFormDestination` は、`action` がパス反映／後方互換いずれの proxy ナビ URL でもなく、かつ閲覧ページ（プロキシ）と**別オリジンの絶対 http(s) URL**（ハイドレーションで実サイト URL へ復元された action 等。#164）のときは、その URL 自体を実ターゲットとして直接 proxify する。プレフィックスは閲覧ページ URL から導出する。

`BASE_PATH` とパス反映プレフィックスは `action`/`window.location` から再利用することで保持される（スクリプト内で BASE_PATH を個別に組み立てない）。フォーム要素と無関係な `location.assign` / `history` 駆動の純粋な JS ナビゲーションは対象外。

### 注入スクリプトへの純粋関数の埋め込み（#387）

注入スクリプトの判定ロジックは `src/lib/proxy/injectedHelpers.ts` の純粋関数で、Jest からも同じものを呼ぶ。全部を 1 つの関数 `injectedHelpers()` の中に置き、それを丸ごと `toString()` して、各スクリプトの先頭で `var H=(…)();` として使う。

- **まとめる理由**: 本番ビルドの最小化は、関数の名前と、その呼び出しを変える。1 つずつ埋め込むと、呼び出し側だけが新しい名前になり `ReferenceError` になる。まとめれば、名前の変更が埋め込む範囲の中で閉じる。返すオブジェクトのプロパティ名は変わらない。
- **守ること**: `injectedHelpers` の中から、外側の変数・関数・import を参照しない。外れると `npm run test:build` が落ちる（入口ごとの代表だけを動かすので、通らない分岐の参照は見つからない）。
- **採らなかった方法**: `experimental.serverMinification: false` は、変更は小さいが、Next.js の実験的な設定に正しさを預けることになる。
- **代償**: 3 つのスクリプトが、それぞれ全関数を持つ。共有するには `window` に置く必要があり、中継したページから書き換えられる。
- スクリプトを HTML へ差し込む `replace` には、置換を文字列ではなく関数で渡す。コードや URL に含まれる `$&` などが、置換の記号として解釈されるため。

### クライアント側ナビゲーション横取りスクリプト注入

> 関連仕様: [プロキシ機能仕様 §クライアント側ナビゲーションの横取り](../spec/features/proxy.md#クライアント側ナビゲーションの横取り)

`rewriteHtml` は `<body>` 直後（GET フォーム横取りに続けて）に、`<a>` クリックによるナビゲーションを横取りする `<script>`（`CLICK_NAV_INTERCEPT_HTML`）を注入する。サーバー側 `<a href>` 書き換えは初期 HTML を一度書き換えるだけで、(1) JS が動的描画したリンク（生の絶対/相対 URL）は対象外、(2) SPA（React 等）が `<a>` クリックを onClick ルーターで奪い `history.pushState` で遷移する、のいずれでも実サイトへ離脱するため、それを補う（#82）。`location` API はブラウザ仕様で改変不能（[機能仕様 §クライアント側ナビゲーションの横取り](../spec/features/proxy.md#クライアント側ナビゲーションの横取り)）なので、`<a>` クリックはフックではなく**クリックの主導権を奪う**方式を採る。一方 `history.pushState` / `history.replaceState` は `History.prototype` のメソッドで上書き可能なため、**同じ注入スクリプト内で両メソッドを上書き**して URL を書き換える（#172。下記）。

振り向け先 URL の決定は純粋関数 **`buildClickNavDestination(href, pageUrl)`** に分離し、`<script>` に埋め込む（[§注入スクリプトへの純粋関数の埋め込み](#注入スクリプトへの純粋関数の埋め込み387)）。同スクリプトは history（`buildClickNavDestination` 再利用）・Navigation API（純粋関数 **`buildNavApiRedirect(destUrl, pageUrl)`**）の横取りも担う（#172。下記）。

```
document に click を capture で委任（動的リンクにも効き、SPA の onClick より先に発火）:
0. 修飾キー(Ctrl/Meta/Shift/Alt)・補助ボタン(中クリック)・defaultPrevented は素通し
1. event.target から closest('a[href]') で最寄りの <a href> を探す（無ければ素通し）
2. closest('#proxy-addressbar') 内（自前 UI）・target="_blank" は素通し
   （新規タブはブラウザ標準挙動を尊重＝離脱は既知の制限）
3. buildClickNavDestination(href, location.href):
   - href を location.href 基準で解決し、http(s) 以外・# アンカーは null
   - 現ターゲットは location（パス反映ナビ形式 …/browse/<scheme>/<host>/… のマーカー以降）
     から復元。後方互換でリダイレクト前の …/browse?url= 形式は url= からも復元
   - 外部オリジンの絶対 URL（プロトコル相対含む）→ 当該絶対 URL をパス反映ナビ形式へ
   - 同一オリジンの書き換え済み browse リンク（…/browse/<scheme>/<host>/… 形式、または
     後方互換の …/browse パスかつ url= 付き）→ その path+search+hash をそのまま返す
   - 同一オリジンのその他パス（/articles/… 等）・クエリのみ相対（?q=… ・#114）→ 現ターゲットを
     base に解決し直してパス反映ナビ形式へ（ターゲット復元不可なら null）
   - パス反映プレフィックス（BASE_PATH 込みの …/browse/）は location から再利用
4. dest があれば preventDefault + stopImmediatePropagation（SPA ルーターの横取り阻止）し
   location.href = dest で遷移

同じ <script> 内で history.pushState / replaceState も上書き（#172。同関数 build= buildClickNavDestination を再利用）:
  function wrap(orig){ return function(state,title,url){
    url != null のとき: dest = build(String(url), location.href);
      dest あり → orig.call(this, state, title, dest)（パス反映ナビ形式へ書き換えて委譲）
    それ以外（url 省略・# アンカー・非 http・復元不能）→ orig.apply(this, arguments)（素通し）
  }}
  history.pushState / history.replaceState が在れば各々 wrap で置換（無い環境は据え置き）

同じ <script> 内で Navigation API（window.navigation）の navigate イベントも横取り（#172。純粋関数 buildNavApiRedirect 再利用）:
  navigation.addEventListener('navigate', e => {
    userInitiated / hashChange / downloadRequest / formData / !canIntercept / !cancelable → 介入しない
    dest = buildNavApiRedirect(e.destination.url, location.href)（クロスオリジン・枠保持・自前資産は null）
    dest かつ dest !== 現在地(path+search+hash)（=別ページ）→ e.preventDefault(); location.href = dest
    dest が現在地と同一（自己遷移）→ 介入しない（preventDefault はサイトの e.intercept() 描画も
      巻き込むため。離脱はリクエストシムの pg() フォールバックが担保）
  })  // window.navigation 非対応（Firefox/Safari）では据え置き
```

`BASE_PATH` とパス反映プレフィックスは `window.location` から再利用することで保持される（GET フォーム横取りと同方式）。`location.*`（`assign` / `href` setter）自体はフック不能だが、結果生じる navigation を Navigation API の navigate イベントで捕捉し、**別ページへのプログラム遷移**は reflect 形式へ振り向ける（#172。Chromium 系のみ・feature-detect で additive）。**自己遷移は妨げず**、その後 `location` が browse コンテキストを失っても[実行時リクエスト横取りシム](#実行時リクエスト横取りシム注入sw-非依存124)の `pg()` フォールバックが中継を担保する。`history.pushState` / `history.replaceState` は上書きで URL をパス反映ナビ形式に保つ。クリック横取りは同一サイト内の SPA クライアントルーティングもフルナビゲーション化するトレードオフを持つが、history 上書きは URL 書き換えのみでナビゲーションを伴わない（spec 参照）。

### `document.domain` ドメインガード無効化シム注入

> 関連仕様: [プロキシ機能仕様 §`document.domain` ドメインガードの無効化](../spec/features/proxy.md#documentdomain-ドメインガードの無効化)

`rewriteHtml` は、ターゲットの**ホスト名（`new URL(baseUrl).hostname`）を返すよう `document.domain` を見せかけるシム `<script>`** を、ページ内スクリプトより先に実行されるよう **`<head>` 最先頭**へ注入する（他の注入が `<body>` 直後なのに対し、本シムだけは `<head>` 先頭）。一部サイト（例 Yahoo の `yjsecure.js`）が `document.domain` を正規表現で検査し、自オリジン外と判定するとトップフレームを実サイトへリダイレクトするため、プロキシ配下（`document.domain` がプロキシのホスト名）でガードが誤発火するのを防ぐ。

- **実装方式**: `Object.defineProperty(Document.prototype, 'domain', { get: () => <hostname>, set: () => {} })` で getter を上書きする（代入方式は `Origin-Agent-Cluster` 等で禁止され得るため不採用）。`try/catch` で例外を吸収する。
- **注入位置と最先頭性**: `yjsecure.js` は `templa.min.js` が `<head>` 段階で動的挿入し得るため、`<body>` 直後注入では間に合わない。`<head[^>]*>` 直後へ正規表現置換で注入する。`<head>` が無い HTML は `<html>` 直後、それも無ければ文書先頭へフォールバックする。
- **スコープ外**: `location.hostname` / `location.href` など `location` 全体を偽装する汎用シムは対象外（`document.domain` ベースのガード無効化に範囲を限定）。

### 実行時リクエスト横取りシム注入（SW 非依存・#124）

> 関連仕様: [プロキシ機能仕様 §実行時リクエスト横取りシム](../spec/features/proxy.md#実行時リクエスト横取りシムsw-非依存124)

`rewriteHtml` は、`window.fetch` ・ `XMLHttpRequest.prototype.open` ・ `navigator.sendBeacon` を上書きしてリクエスト URL を `/api/proxy/<scheme>/<host>/<path>` へ書き換える横取りシム `<script>`（`REQUEST_INTERCEPT_HTML`）を、ページ内スクリプトより先に実行されるよう **`<head>` 最先頭**へ注入する（`document.domain` シムと同様）。SW は初回ロードで `clients.claim()` 確立前のサブリソース要求を横取りできず、同一オリジン相対は 404・クロスオリジン XHR は CORS 失敗する。本シムは SW 制御の有無に依らずこのギャップを埋める。

| 純粋関数                                                            | 役割                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isProxyOwnPath(pathname, basePath)`                                | 横取りしてはいけないプロキシ自前ルート（`/browse`・`/api/proxy/*`・`/sw.js`・`/favicon.ico`・ホーム。`/_next/*` は自前扱いしない〔#178〕）か判定する（`public/sw.js` の同名関数と対の規則）                                                                          |
| `buildRequestInterceptUrl(requestUrl, pageUrl, swOrigin, basePath)` | リクエスト URL を SW の `rewriteRequestUrl` と同一規則で `/api/proxy/<scheme>/<host>/<path>` へ書き換える。クロスオリジン絶対 URL はそのまま中継、同一オリジン非自前パスは閲覧ページからターゲット origin を復元して解決、自前ルート・非 http(s) は `null`（素通し） |

- **共有ヘルパー**: ターゲット復元は既存の純粋関数 `extractBrowseTarget` を再利用する。`buildRequestInterceptUrl` などの埋め込み方は [§注入スクリプトへの純粋関数の埋め込み](#注入スクリプトへの純粋関数の埋め込み387)。
- **SW との非競合**: シムの振り向け先（同一オリジンの `/api/proxy/...`）は SW が自前ルートと判定して素通しするため二重書き換えにならない。判定規則は `public/sw.js` と揃え、差分が出ないよう対で保守する（SW は `importScripts` 不可のためロジック共有はできず、両ファイルに同等実装を持つ）。
- **fetch / XHR / sendBeacon の配線**: `fetch` シムは `input` が文字列・`URL`・`Request` のいずれでも URL を取り出して書き換える（`Request` は新 `Request` で再構築）。XHR シムは `open(method, url)` の `url` を書き換える。`navigator.sendBeacon` シム（#168）は第 1 引数 URL を書き換え、第 2 引数 `data` はそのまま委譲し、戻り値の `boolean` も元実装の結果を返す（`navigator` を `this` として呼ぶ）。`navigator.sendBeacon` が無い環境では上書きしない。いずれも非 GET のメソッド・ボディ・ヘッダーを保持する。書き換え不要（`null`）なら元の `fetch` / `open` / `sendBeacon` を素通しする。
- **`pg()` フォールバック（browse コンテキスト喪失への耐性・#172）**: 注入時（`location` は閲覧ページ＝reflect 形式）の URL を `initPage` にキャッシュし、各書き換えで `pg()` を `pageUrl` として渡す。`pg()` は現 `location.href` が `extractBrowseTarget` でターゲットを復元できればそれを、できなければ（SPA の `location.replace('/')` 等で枠を外れた状態）`initPage` を返す。これにより `location` が枠を外れた後のルート相対リクエストも正しく中継される。完全ページ遷移時はシムが再注入され `initPage` も更新される。
- **テスト**: `isProxyOwnPath` / `buildRequestInterceptUrl`（純粋関数）を単体テスト対象とする。`window.fetch` / XHR の上書き配線・`pg()` フォールバック（ブラウザ I/O）は[テスト方針](../testing/policy.md)によりテスト対象外（方式B で実測検証）。

### 動的挿入要素の src 横取り注入（SW 非依存・#174）

> 関連仕様: [プロキシ機能仕様 §動的挿入要素の src 横取り](../spec/features/proxy.md#動的挿入要素の-src-横取りsw-非依存174)

同じ `REQUEST_INTERCEPT_HTML`（`<head>` 最先頭注入）内で、JS が実行時に動的挿入・代入した要素のリソース属性（`src`/`href`/`srcset`）を、サーバー側 `rewriteHtml` と同一規則で中継 URL へ書き換える。`fetch`/XHR/sendBeacon を経由しない `<script>`/`<link>`/メディア/`<iframe>` の動的読み込みが初回ロードの SW ギャップで離脱するのを防ぐ。

| 純粋関数                                                                         | 役割                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildElementSrcRewrite(tagName, attr, value, rel, pageUrl, swOrigin, basePath)` | 要素 (tag, attr) 種別に応じて中継 URL を決める。`iframe[src]` は `buildClickNavDestination`（/browse）、それ以外のアセット（`video[poster]` 含む・#183）は `buildRequestInterceptUrl`（/api/proxy）、`srcset` は候補ごとに書き換え。対象外タグ・非リソース `link`・既に proxy 枠・復元不能は `null` |

- **共有ヘルパー**: `buildRequestInterceptUrl`（/api/proxy）・`buildClickNavDestination`（/browse・`browseNavPrefix`/`buildBrowseDest`/`extractBrowseTarget` 依存）を同シムで使う。`pg()` を fetch/XHR/sendBeacon と共有してターゲット origin を復元する。
- **横取り経路（重ねがけ）**: (1) 挿入メソッド（`Node.prototype.appendChild`/`insertBefore`/`replaceChild`、`Element.prototype.append`/`prepend`/`before`/`after`/`replaceWith`/`insertAdjacentElement`〔#180〕）で挿入ノード＋子孫を委譲前に書き換える（`<script>` は挿入時フェッチ＝主経路）、(2) `src`/`href`/`srcset`/`poster` プロパティ setter（#183）、(3) `Element.prototype.setAttribute`、(4) パーサ挿入（`insertAdjacentHTML`・`innerHTML`/`outerHTML` setter）の事前書き換え（#180。下記）、(5) `MutationObserver` バックストップ。いずれも `try/catch` で防御し、`buildElementSrcRewrite` が `null`（既に proxy 枠等）なら触らない（冪等）。
- **パーサ挿入の事前書き換え（#180）**: HTML 文字列を**フック前の元 `innerHTML` descriptor** で inert な `<template>` に解析し（template 内容は解析時フェッチなし）、`rwTree` 相当でサブツリーを書き換え、元 getter でシリアライズした文字列を元実装へ委譲する（再帰防止のため template 操作は元 descriptor 経由）。書き換えが 1 件も無ければ元の文字列をそのまま委譲する（ラウンドトリップ差異を持ち込まない）。接続済みサブツリーへのパーサ挿入は解析時に書き換え前 URL のフェッチが開始されるため、`MutationObserver` の事後補正では初回ロードの SW ギャップ中に離脱していた（#180。実測: GitHub テーマ CSS・Qiita スタイルシートの CDN 直行）。
- **`<script>` / `<link>` の SRI 除去**: `script[src]` / `link[href]` を書き換える際は `integrity`/`crossorigin` を除去する（サーバー側書き換えと同じ。/api/proxy 経由でハッシュ不一致ブロックを防ぐ。#188）。
- **既知の制限**: `document.write` / `document.writeln` は対象外（`MutationObserver` の事後補正のみ＝解析時の誤フェッチが先行し得る）。別オリジン iframe 内は当該フレームのシムが担う。CSS `url()`/`@import` は対象外。
- **テスト**: `buildElementSrcRewrite`（純粋関数）を単体テスト対象とする。挿入メソッド/setter/setAttribute/パーサ挿入/MutationObserver の配線（ブラウザ I/O）は[テスト方針](../testing/policy.md)により単体対象外（jsdom で代表配線を確認しつつ、最終的に方式B で実測検証）。

---

## `src/lib/proxy/rewritePool.ts`

> 関連仕様: [機能仕様 §HTML の処理時間とメモリの上限](../spec/features/proxy.md#html-の処理時間とメモリの上限)。

**役割**: HTML の処理（`rewriteHtml` と `shouldPromoteToBrowser`）を `worker_threads` で行い、時間とメモリの上限で打ち切る。同じスレッドの中では、動いている正規表現や解析を途中で止める手段が無い。

| ファイル                | 役割                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `rewritePool.ts`        | 割り当て・待ち行列・打ち切り・作り直し（`RewritePool`）、環境変数の解釈              |
| `startRewriteWorker.ts` | スレッドの起動。ビルドが入口を成果物に含める形（`new Worker(new URL(…))`）だけを置く |
| `rewriteWorker.ts`      | スレッドの入口                                                                       |
| `rewriteTask.ts`        | スレッドの中の処理。例外を結果に変える                                               |

- **使い回し**: スレッドは最初の要求で起動し、終わっても捨てない。捨てるのは、打ち切ったときと、異常終了したときだけ。代わりは、前のスレッドが止まり終えてから、次の要求で起動する（同時に使うメモリを「スレッドの数 × 上限」に収めるため）。
- **時間の上限**: 読み込みの遅い大きなページを巻き込まないよう、本文の長さに応じて延ばす。`setTimeout` は 2^31 以上の値を 1 ミリ秒として扱うため、環境変数の値に上限を設ける。
- **途中で止められない処理**: スレッドの中断は、JavaScript の実行の合間にしか効かない。1 回の呼び出しが長引く標準関数では、`terminate()` がその終わりを待つので、スレッドが塞がったままになる。URL の解析は、長い URL で長引くものがあるため、16,384 文字を超えるものは解析せずに置き換える（`resolveHttp`）。知らない形にも効くよう、形ではなく長さで決める。国際化ドメイン名などのホストの変換は、この長さの中でも手間がかかるので、先に見積もって（`hostCost`）断る。書き換えに標準関数の呼び出しを足すときは、入力の長さに比例する時間で終わるかを確かめる。
- **メモリの上限**: `resourceLimits.maxOldGenerationSizeMb`。超えるとそのスレッドだけが `ERR_WORKER_OUT_OF_MEMORY` で終わる。ただし、残りを大きく超える 1 回の確保では、V8 がプロセスごと止める。大きな確保が起きる所は、先に確かめて止める: 受け取り（`run` の本文の大きさの検査）、URL の展開（`spendGrowth`）、出力の連結（`ensureHeap`）。スクリプトを挟むのは、解析した結果を手放してから行う。書き換えに大きな文字列を作る処理を足すときは、同じ検査を足す。
- **IP ごとの待ち行列**: 同時に使う数だけを制限すると、1 つの IP が待ち行列を埋めて、ほかの利用者を `503` にできるため、待つ数も制限する。
- **共有範囲**: `relayConcurrencyLimiter` と同じく、プロセスごとに 1 つ。
- **テスト**: `RewritePool` は、起動の関数を差し替えて Jest で確かめる。Jest は `import.meta.url` を使う起動を読み込めないので、ほかのテストでは `startRewriteWorker.ts` を、同じ処理をその場で行う代役（`tests/stubs/`）に替える。本物のスレッドは、ビルド後の `tests/artifact/rewrite-worker.test.mjs` で確かめる。

---

## Service Worker: `public/sw.js`

> 関連仕様: [プロキシ機能仕様 §Service Worker による実行時リクエスト横取り](../spec/features/proxy.md#service-worker-による実行時リクエスト横取り)

**役割**: 閲覧ページ内で JS が実行時に発行するリクエスト（**ナビゲーションを除く全メソッド**）を横取りし、`/api/proxy` 経由へ振り向ける。サーバー側 `rewriteHtml` が捕捉できない動的ロード（画像・スクリプト・XHR・非 GET API 呼び出し）を補完し、同一オリジン化により CORS プリフライトを消す（[機能仕様 §CORS プリフライト対応](../spec/features/proxy.md#cors-プリフライト対応)）。

### 登録

`rewriteHtml` が閲覧ページの `<body>` 直後（アドレスバーに続けて）に登録用 `<script>` を注入する。登録 URL は `${BASE_PATH}/sw.js`、スコープは `${BASE_PATH}/`。

- SW スクリプトは `self.registration.scope` から自身の `BASE_PATH` を導出する（リバースプロキシのパスプレフィックス対応。`next.config.mjs` は `basePath` 未使用のため、ブラウザから見えるスコープ＝プレフィックス込みのパスになる）。

### `fetch` ハンドラの処理

```
1. request.mode === "navigate":
   - destination が iframe / frame（サブフレーム）→ rewriteSubframeNavUrl で /browse/<scheme>/<host>/<path>
     を組み立て、Response.redirect(dest, 302) で振り向ける（dest が null〔自前ルート・非 http(s)・
     ターゲット不明〕なら fetch(req) 素通し）。#162
   - それ以外（destination=document のトップレベル遷移）→ 素通し（ページ遷移・フォーム送信に委ねる）
2. 同一オリジンの自前ルート（/browse・/api/proxy 等。/_next/* は自前扱いしない〔#178〕）→ 素通し
3. clientId から要求元ページ URL（パス反映 /browse/<scheme>/<host>/<path>・後方互換 /browse?url=<target>）を取得し、extractTarget でターゲットを復元する
4. rewriteRequestUrl(requestUrl, pageUrl, swOrigin, basePath) で振り向け先を決定
   （振り向け先はパス反映形式 /api/proxy/<scheme>/<host>/<path>。#100）
   - クロスオリジンの絶対 URL → /api/proxy/<scheme>/<host>/<path>
   - 同一オリジンのルート絶対パス（自前ルート以外）→ ターゲット origin に解決し /api/proxy/<scheme>/<host>/<path>
   - 同一オリジンの /_next/*（static チャンク・data・image 等）→ ターゲット origin に解決し /api/proxy/<scheme>/<host>/_next/...（#102・#178）
   - 自前ルート（パス反映済みの相対 import /api/proxy/* を含む）→ 素通し（null）
5. 振り向け先があれば fetch で応答（非 GET はメソッド・ボディ・リクエストヘッダーを保持、
   credentials: "same-origin"）。なければ素通し。振り向け fetch が失敗しても未処理 reject に
   せず Response.error() を返す
```

> メソッド非依存の URL 書き換えは純粋関数 `rewriteRequestUrl` が担い（メソッドで分岐しない）、非 GET のボディ・ヘッダー保持は `fetch` ハンドラ（ランタイム配線）側で行う。

**サブフレーム（iframe）ナビゲーションの横取り（#162）**: ランタイムで動的生成された `<iframe>` の root 相対 / 絶対 src は `mode=navigate` になり、トップレベル遷移と同じく素通しするとプロキシ自身の origin へ 404 着地する（実測: Dailymotion のプレイヤー iframe `/player/xtv3w.html`）。これを防ぐため、`destination` が `iframe` / `frame` の navigate のみ純粋関数 `rewriteSubframeNavUrl(requestUrl, pageUrl, swOrigin, basePath)` で `/browse/<scheme>/<host>/<path>` を組み立て、`Response.redirect(dest, 302)` で振り向ける。`rewriteSubframeNavUrl` は `rewriteRequestUrl` と対称だが、出力が `/api/proxy`（アセット）ではなく `/browse`（ブラウズ中継）である点が異なる。これにより iframe はブラウズ中継経路で読み込まれ、中継・書き換え・SW 登録・シム注入がフル適用される。クロスオリジン絶対 URL はそのまま `/browse` へ、同一オリジン root 相対パスは `extractTarget(pageUrl)` でターゲット origin を復元してから解決する。自前ルート（`/browse`・`/api/proxy` 等）・非 http(s)（`about:blank`・`data:` 等）・ターゲット不明は `null` を返し素通し（リダイレクト再帰・スキーム破壊・誤振り向けを防ぐ）。トップレベル（`destination=document`）の素通しは不変。

`isProxyOwnPath` は `/_next/*` を**自前ルート扱いにしない**（#178。#102 の `/_next/image` 特例を一般化）。`rewriteRequestUrl` の既存フォールバック（同一オリジンの非自前パス → ターゲット origin に解決）に委ね、Next.js 製ターゲットのクライアントランタイムが発行する `/_next/image?url=<外部>`（hydration の srcset 再生成 → 400 回避。#102）・`/_next/static/*` 遅延チャンク・`/_next/data/<buildId>/*.json`（SPA クライアント遷移のページデータ → 404・空白ページ回避。#178。実測: react.dev）をターゲット自身の `/_next` へ中継する。ターゲット不明のページ（ホーム等）では `extractTarget` が `null` を返し素通しされるため、プロキシ自身の `/_next` 資産提供には影響しない（プロキシ経由の閲覧ページはプロキシ自身の `/_next` 資産を使わない: アドレスバー UI・各シムはインライン注入。[機能仕様 §Service Worker](../spec/features/proxy.md#service-worker-による実行時リクエスト横取り)）。

### 純粋ロジックの分離とテスト

横取り判定・URL 解決・`/api/proxy` への書き換えは純粋関数として `public/sw.js` 内に定義し、`module.exports`（CommonJS）で公開する。SW ランタイム配線（`addEventListener('fetch', ...)`）は `importScripts` の有無で**ガード**し、Node（テスト）環境では実行されないようにする。これにより、配信される SW 本体の純粋ロジックを Node 環境のテストで直接検証でき、ロジックの重複を避ける（[テスト方針](../testing/policy.md) / `tests/lib/proxy/sw-intercept.test.ts`）。

### 制約（MVP）

- **トップレベルのナビゲーションは対象外**。トップレベルのページ遷移・フォーム送信はサーバー側書き換えに委ねる。ただしサブフレーム（iframe）の navigate は `/browse` へリダイレクト横取りする（#162・上記）。
- **`credentials: "same-origin"` で振り向け**。振り向け先は常に同一オリジンの `/api/proxy` であり、セッション ID の Cookie が `/api/proxy` まで届く。これにより `credentials: "include"` 相当の Cookie ベース・クロスオリジン XHR が、サーバー側 jar からの現ターゲット origin 分の復元（`cookieJar.cookieHeader`）に限定されたうえで成立する（#28。[機能仕様 §認証情報の転送 §セキュリティ上の制約](../spec/features/proxy.md#セキュリティ上の制約-1)）。ブラウザの `Cookie` 自体は上流へ転送しないため、プロキシ自身のインフラ認証 cookie（Cloudflare Access の `CF_Authorization` 等）も漏れない。元リクエストの `credentials` モードは区別せず一律 `same-origin` で振り向ける（既知の制約は同機能仕様を参照）。
- **ランタイム相対 module import はパス反映で解消（#100）**。アセットがパス反映形式（`/api/proxy/<scheme>/<host>/<path>`）で配信されるため、チャンク分割 SPA の相対 import はブラウザがモジュールのディレクトリ基準で正しく解決し、自前ルートとして素通しされルートが中継する（[機能仕様 §プロキシ URL スキーム](../spec/features/proxy.md#プロキシ-url-スキームパス反映)）。残る best-effort はクロスオリジン module からのルート絶対参照（referrer 不在のためページ target origin に振り向ける）。

---

## `src/lib/proxy/headers.ts`

**役割**: ターゲットのレスポンスヘッダーから不要なものを除去する。加えて、リクエスト側で転送する認証ヘッダー（`Cookie` / `Authorization`）の組み立ても担う。中継 Cookie の保持そのものは `cookieJar.ts`（サーバー側 jar）が担当し、`headers.ts` は jar から復元済みの `Cookie` 文字列を受け取って転送ヘッダーへ載せる（#151 Phase 1）。

除去対象（`Speculation-Rules` を含む）は [プロキシ機能仕様 §レスポンスヘッダー処理](../spec/features/proxy.md) を参照。前段 CDN が後段で注入する `Speculation-Rules` はコードからは除去できないため CDN 側設定で無効化する（同仕様の注記参照）。中継レスポンスの `Set-Cookie` は**ブラウザへ返さず**除去対象とし、保持は `cookieJar.ts` が担う。

### `htmlUiHeaders()`（プロキシ UI のクリックジャッキング防止・#131）

> 関連仕様: [プロキシ機能仕様 §プロキシ UI レスポンスのクリックジャッキング防止](../spec/features/proxy.md#プロキシ-ui-レスポンスのクリックジャッキング防止131) / [§サイト間アイソレーションの構造的制約](../spec/features/proxy.md#サイト間アイソレーションの構造的制約131)

プロキシ自身が生成する HTML UI レスポンス用のヘッダーを組み立てる純粋関数。`Content-Type: text/html; charset=utf-8` に加えて `X-Frame-Options: DENY` を付与する。これを使うのは `browseRelay.ts` の `htmlResponse`（エラー）/ `loopGuidanceResponse`（ループ案内）と `browse/route.ts` の `url` 未指定案内ページ（`noUrlBrowseHtml`）。`sanitizeHeaders` が中継レスポンスから `X-Frame-Options` を**除去**する（iframe 埋め込み中継のため）のと対になり、UI レスポンスには逆に**付与**して枠外埋め込みを禁止する。ホーム `/` は React コンポーネントでレスポンスヘッダーを直接付与できないため、この関数ではなく `next.config.mjs` の `headers()`（`source: '/'` 限定）で付与する。

### `sanitizeHeaders(headers, targetUrl?)`

> 関連仕様: [プロキシ機能仕様 §認証情報の転送](../spec/features/proxy.md#認証情報の転送cookie--authorization) / [§サイト間 Cookie アイソレーション](../spec/features/proxy.md#サイト間-cookie-アイソレーション) / [§`Link` ヘッダーの書き換え](../spec/features/proxy.md#link-ヘッダーの書き換え181)

レスポンスヘッダーをサニタイズする純粋関数。`BLOCKED_HEADERS`（`Content-Security-Policy` / `X-Frame-Options` / `Content-Encoding` / `Transfer-Encoding` / `Content-Length` / `Speculation-Rules` / `Clear-Site-Data`）に加えて **`Set-Cookie` を除去**し、中継 Cookie をブラウザへ返さない。`Set-Cookie` の保持は呼び出し側（`relayBrowse` / `relayAsset`）が `cookieJar.store(...)` で行うため、本関数は握り潰すだけ（#151 Phase 1）。`Set-Cookie` のスコープ化（旧 `sanitizeSetCookie` による名前接頭辞付与）は廃止した。

**`Link` ヘッダー（#181）**: `targetUrl` が渡された場合は `rewriteLinkHeader(value, targetUrl)` で書き換えて維持し、渡されない・書き換え結果が空の場合は除去する（素の URL を残さない fail-closed）。

### `rewriteLinkHeader(value, targetUrl)`

> 関連仕様: [プロキシ機能仕様 §`Link` ヘッダーの書き換え](../spec/features/proxy.md#link-ヘッダーの書き換え181)

上流 `Link:` ヘッダー値（RFC 8288）をエントリ単位で処理する純粋関数（#181）。`<...>`・quoted-string 内のカンマを区切りとして扱わない分割を行い、各エントリの `rel` で振り分ける: `preload` / `prefetch` / `modulepreload` は `<URL>` を `targetUrl` 基準で解決し `buildProxyPath`（`/api/proxy/<scheme>/<host>/<path>`・パス反映形式）へ書き換えて維持、`preconnect` / `dns-prefetch` は削除、その他（`canonical` 等）はそのまま維持。http(s) に解決できないフェッチ系エントリは削除。残エントリが無ければ `null`（呼び出し側がヘッダーごと除去）。

### `authorizationAllowed(incoming, targetOrigin)` / `originFromProxiedReferer(referer)`

> 関連仕様: [プロキシ機能仕様 §Authorization のオリジンスコープ](../spec/features/proxy.md#authorization-のオリジンスコープ136)

`Authorization` を宛先ターゲット origin へスコープするための判定ヘルパー（#136）。`originFromProxiedReferer(referer)` は受信 `Referer` 文字列を `URL` としてパースし、その `pathname` / `search` から `targetFromBrowsePath` → `targetFromProxyPath` → 後方互換 `?url=` の順で中継元ターゲット絶対 URL を復元し、その `origin` を返す純粋関数（復元不能なら `null`）。`authorizationAllowed(incoming, targetOrigin)` は `originFromProxiedReferer(incoming.get("referer"))` が `targetOrigin` と**完全一致**する場合のみ `true` を返す（`Referer` 欠落・パース不能・不一致はすべて `false` ＝ fail-closed）。`forwardableRequestHeaders` / `relayRequestHeaders` の両方が往路 `Authorization` の転送可否に用いる。

### `forwardableRequestHeaders(incoming, targetOrigin, jarCookie)`

> 関連仕様: [プロキシ機能仕様 §認証情報の転送](../spec/features/proxy.md#認証情報の転送cookie--authorization)

ターゲットへ転送する認証ヘッダーを組み立てる純粋関数。`Cookie` はブラウザ受信分を一切使わず、呼び出し側が `cookieJar.cookieHeader(sessionId, targetOrigin)` で復元した `jarCookie`（空なら付けない）を載せる。`Authorization` は受信 `Headers` から取り、`authorizationAllowed(incoming, targetOrigin)`（中継元 `Referer` 由来オリジンと `targetOrigin` の完全一致判定）が真のときのみ転送する（#136）。`GET` 中継（`/browse` GET / `/api/proxy` GET）が `proxyFetch` の `options.headers` へ渡す（`/browse` POST は `content-type` も併せて渡す）。全ヘッダー素通しは避け、転送対象を明示的に限定する。

### `relayRequestHeaders(incoming, targetOrigin, jarCookie, clientIpConfig?)`

> 関連仕様: [プロキシ機能仕様 §CORS プリフライト対応](../spec/features/proxy.md#cors-プリフライト対応)

SW が `/api/proxy` へ振り向けた**非 GET 中継**向けに、リクエストヘッダーを**拒否リスト方式**で広めに転送する純粋関数。hop-by-hop・インフラ系（`host` / `connection` / `content-length` / `transfer-encoding` / `keep-alive` / `te` / `upgrade` / `accept-encoding`）に加え、プロキシ自身の文脈を漏らす `origin` / `referer`、ブラウザの `cookie`（プロキシ自身のセッション ID や `__pxy_auth` を上流へ漏らさないため）を除外し（#27）、さらに経路情報を漏らす `x-forwarded-*` / `forwarded` などを除外する（Next.js／リバースプロキシが受信リクエストへ自動付与し、転送すると上流のホスト検証で 403 になる。#198）。`X-Proxy-Token` と、前段が付ける利用者の IP・身元も除外する（#388。一覧は仕様 §非 GET 中継のリクエストヘッダー転送）。`x-forwarded-` と `cf-` は種類が多いので接頭辞で除く。`PROXY_TRUSTED_IP_HEADER` の名前は `clientIpConfigFromEnv()` から取る。`Content-Type` / `Authorization` / `X-*` 等のカスタムヘッダーは残す。`X-CSRF-Token` などカスタムヘッダー依存の API を動かすため、許可リスト（`forwardableRequestHeaders`）より広く取る。転送する `Cookie` は呼び出し側が jar から復元した `jarCookie`（空なら付けない）。`Authorization` はサーバー側のスコープ機構が無いため、`authorizationAllowed(incoming, targetOrigin)`（中継元 `Referer` 由来オリジンと `targetOrigin` の完全一致判定）が真のときのみ転送する（#136）。

### `allowedCorsOrigin(origin, host)`

> 関連仕様: [プロキシ機能仕様 §CORS プリフライト対応](../spec/features/proxy.md#cors-プリフライト対応)

要求 `Origin` が `/api/proxy` リクエスト自身の `Host` と**同一オリジン**の場合のみその `origin` を返し、不一致・いずれか欠落・不正値なら `null` を返す純粋関数（#27）。`Host` は scheme を含まないため `new URL(origin).host` の host 部のみで照合する（TLS 終端リバプロでも公開 Host 同士で一致する）。SW が正当なサブリソースを同一オリジンの `/api/proxy` へ振り向けるため、許可すべきは自プロキシ origin のみ。OPTIONS 応答・中継レスポンスの CORS 許可判定に用いる。

### `buildCorsPreflightHeaders(origin, requestHeaders)`

> 関連仕様: [プロキシ機能仕様 §CORS プリフライト対応](../spec/features/proxy.md#cors-プリフライト対応)

`OPTIONS` 応答用の CORS 許可ヘッダー（`Access-Control-Allow-Methods/-Headers`・`Max-Age`・`Vary`、および許可時の `Access-Control-Allow-Origin/-Credentials`）を組み立てる純粋関数。`origin` は呼び出し側が `allowedCorsOrigin` で検証済みの値（許可 Origin または `null`）を渡す。**`origin` が非 null の場合のみ** `Access-Control-Allow-Origin` をエコーし `Allow-Credentials: true` を付ける（無検証エコー・`*` フォールバックは行わない。#27）。`Access-Control-Request-Headers` は従来どおりエコーする（無ければ `*`）。

---

## `src/lib/proxy/cookieJar.ts`（サーバー側 Cookie jar・#151 Phase 1）

> 関連仕様: [プロキシ機能仕様 §サイト間 Cookie アイソレーション](../spec/features/proxy.md#サイト間-cookie-アイソレーション) / [§サイト間アイソレーションの構造的制約](../spec/features/proxy.md#サイト間アイソレーションの構造的制約131)

**役割**: 中継先の `Set-Cookie` をクライアントへ返さず、サーバー側のインメモリ jar に **セッション × origin** 別で保持する。これにより中継 Cookie が `document.cookie` に現れなくなり、脅威 (a)（server-set Cookie 分）を塞ぐ。`rateLimit.ts` 等と同じく単一プロセス前提・プロセス再起動でリセット・複数インスタンス非共有。

### データ構造

```ts
// Map<sessionId, { origins: Map<origin, Map<cookieName, StoredCookie>>, lastAccess }>
interface StoredCookie {
  name: string;
  value: string;
  expiresAt: number | null; // null = セッション cookie
  // 以下はブラウザティアが同じ Cookie として登録し直すための属性。中継ティアは見ない。
  httpOnly: boolean;
  partitioned: boolean;
  domain: string | null; // null = 発行したホストだけ
  path: string;
}
```

### セッション識別（純粋関数 + 生成）

- **`SESSION_COOKIE_NAME = "__pxy_sid"`** / **`SECURE_SESSION_COOKIE_NAME = "__Host-Http-pxy_sid"`**: jar を引くためのセッション ID Cookie 名。後者は HTTPS と分離モードで使う。`__Host-` ではなく `__Host-Http-` にしたのは、`__Host-` の Cookie は JS からも `Secure; Path=/` で書けるため。実ブラウザで確かめたところ、Chromium と Firefox では、大量の Cookie で正規のものを追い出すと、`__Host-` は JS から差し替えられ、`__Host-Http-` は拒まれた。
- **`newSessionId(): string`**: `crypto.randomUUID()` で不透明なセッション ID を生成する。
- **`buildSessionCookie(sessionId, basePath, secure?): string`**: `secure` なら `__Host-Http-pxy_sid=<id>; Secure; HttpOnly; SameSite=Lax; Path=/`（接頭辞の条件で、`BASE_PATH` によらず `Path=/`）。それ以外は `__pxy_sid=<id>; HttpOnly; SameSite=Lax; Path=<basePath || "/">`。
- **`resolveSession(headers): { id, isNew, secure }`**: `Sec-Fetch-Site` があるか、HTTPS 用の Cookie が届いていれば `secure` とし、HTTPS 用の名前だけを読む。値がちょうど 1 つなら既存のセッション、無いか複数なら新規。`isNew` の場合のみ呼び出し側がレスポンスへ `buildSessionCookie` を `Set-Cookie` する。
  - **HTTPS の判定に `X-Forwarded-Proto` を使わない**: 前段が上書きしない構成では、中継したページの JS が `fetch` で偽装でき、HTTP 用の名前へ落とされる。
  - **「サーバーが発行した ID か」は検査しない**: 攻撃者も自分で発行を受けられるため、植え付けを防げない（発行された ID を植えても成立することを確認した）。
- **`parseSetCookie(setCookie, now): ParsedSetCookie | null`**: 1 行の `Set-Cookie` を解析する純粋関数。`Max-Age`（相対）/ `Expires`（絶対）から `expiresAt` を算出し、`Max-Age<=0` や過去 `Expires` は `deleted` とする。`name=value` 形でなければ `null`。

### `CookieJar`（シングルトン `cookieJar`）

- **`store(sessionId, url, setCookies, now?)`**: `res.headers.getSetCookie()` の配列を `parseSetCookie` で解析し、`url` の origin の下で、`deleted` は除去・それ以外は upsert する。`Domain` が発行元のホストと合わない、またはホストが IP なら、発行したホストだけの Cookie とする。`Path` がなければ `url` から既定の Path を決める（RFC 6265 §5.1.4）。セッションの `lastAccess` を更新し、origin あたりの保持数に上限を設ける。`setCookies` が空なら何もしない（Cookie を返さない中継のたびにセッションを作ると、上限に達したとき使用中のものを追い出す）。
- **`cookieHeader(sessionId, origin, now?): string`**: 当該セッション × origin の未失効エントリを `name=value; …` で連結して返す（無ければ空文字）。
- **`storeMissing(sessionId, url, setCookies, now?)`**: `store` と同じだが、既に保持している名前は上書きしない。
- **`cookies(sessionId, origin, now?): StoredCookie[]`**: 同じエントリを属性つきで返す（ブラウザティア用）。
- **`remove(sessionId, origin, cookies)`**: ブラウザティアの中でサイトが削除した Cookie を取り除く。値が変わっているもの（取得中に別の応答が更新したもの）は残す。
- **GC**: 最終アクセスから `SESSION_TTL_MS` を過ぎたセッション・期限切れエントリを回収する。セッション総数の上限も設け、超過時は最古から退避する（`rateLimit.ts` の `evictExpired` と同方針）。スループット影響を避けるため `store` 呼び出し時に間引いて実行する。

### 呼び出し経路

- 往路: `relayAsset` / `browse` 系 route が `resolveSession(req.headers)` → `cookieJar.cookieHeader(id, targetOrigin)` で `jarCookie` を得て、`forwardableRequestHeaders` / `relayRequestHeaders` の第 3 引数へ渡す。
- 往路（ブラウザティア）: `relayBrowse` の `fetchViaBrowser` が、`browserFetch` を呼ぶ直前に `cookieJar.cookies(id, targetOrigin)` を読んで渡す。自動昇格では、直前の中継ティアの応答で得た Cookie も含まれる。
- 復路: `relayBrowse` / `relayAsset` が上流レスポンス取得後に `cookieJar.store(id, finalUrl, res.headers.getSetCookie())` で格納し、`isNew` セッションなら `outHeaders.append("Set-Cookie", buildSessionCookie(id, BASE_PATH, secure))` を付ける。

---

## `src/lib/proxy/retry.ts`（上流 429 リトライ・#166）

**役割**: アセット中継が上流から受けた `429` を `Retry-After` 尊重で再試行するための、純粋ロジックと待機ユーティリティ。判定・待機計算を純粋関数へ切り出し、リトライ回数・待機時間の網羅検証を下位レイヤで完結させる（[テスト方針](../testing/policy.md) §2.2「下位レイヤでのみ網羅する」）。`relayAsset` 本体も #250 でモジュールモックによるテスト対象になったが、そちらはステータス写像などオーケストレーションの検証に留め、待機計算の網羅は本モジュールのテストで行う。

> 関連機能仕様: [機能仕様 §アセット中継の上流 429 リトライ](../spec/features/proxy.md#アセット中継の上流-429-リトライretry-after-尊重166)。

### `parseRetryAfter(value, nowMs)`

`Retry-After` ヘッダー文字列を待機ミリ秒へ解釈する純粋関数。

- **秒数形式**（`"1"` 等の非負整数）: その秒数 × 1000 を返す。
- **HTTP-date 形式**（`"Wed, 21 Oct 2026 07:28:00 GMT"` 等）: `Date.parse` で解釈し、`nowMs` との差（負なら 0）を返す。
- **欠落（null）・解析不能**: `null` を返す（呼び出し側で既定待機にフォールバック）。

### `assetRetryConfigFromEnv(env = process.env)`

`PROXY_ASSET_RETRY_ATTEMPTS`（既定 1）/ `PROXY_ASSET_RETRY_MAX_WAIT_MS`（既定 2000）を読む純粋関数。`PROXY_ASSET_RETRY_ATTEMPTS` は **0 以上**の整数（0 は実質無効化）、`PROXY_ASSET_RETRY_MAX_WAIT_MS` は **正の整数**を受け付け、いずれも不正値・未設定は既定へフォールバック（`maxBufferBytesFromEnv` と同方針）。

### `computeRetryWaitMs(retryAfterHeader, nowMs, config)`

リトライ可否と待機 ms を一手に決める純粋関数。`relayAsset` のループはこの戻り値だけで分岐する。

- `parseRetryAfter` が `null`（欠落・解析不能）→ 短い既定待機 `min(DEFAULT_WAIT_MS=1000, config.maxWaitMs)`。
- 解析値が `config.maxWaitMs` 超 → **`null`（再試行しない＝429 即透過）**。
- それ以外 → 解析値（過去日時は 0）。

### `sleep(ms)`

`setTimeout` ベースの待機。I/O 相当のため純粋関数テストの対象外（`relayAsset` の配線でのみ使用）。

---

## `src/lib/proxy/rateLimit.ts`

**役割**: インメモリ・スライディングウィンドウによるレート制限。

### データ構造

```ts
// Map<ip, タイムスタンプ配列（直近 windowMs 分）>
const store = new Map<string, number[]>();
```

### `RateLimiter`（上限を設定可能）

`RateLimiter` は上限 `maxRequests` とウィンドウ `windowMs` をコンストラクタ引数で受け取る（既定: 60 件 / 60 秒）。ページ遷移とアセット中継で別々の上限・別々のバケット（独立インスタンス）を使うため、用途別に 2 つのインスタンスを公開する。

```ts
export const pageRateLimiter = new RateLimiter(60); // /browse 用
export const assetRateLimiter = new RateLimiter(600); // /api/proxy 用
```

`check(ip: string): void` の挙動:

- 現在時刻から `windowMs` 以内のタイムスタンプのみ残す
- `maxRequests` 件以上なら `RateLimitExceededError` を throw
- 現在時刻を追記

**eviction（#132）**: `check` 冒頭で、前回 eviction から `windowMs` 以上経過していれば `store` を走査し、全タイムスタンプがウィンドウ外（空）になったエントリを `delete` する。走査は `windowMs` ごとに間引くため毎リクエストの全走査は発生しない。テスト用に現在のエントリ数を返す `size` ゲッターを公開する。`ip` には `getClientIp` の解決値（信頼ヘッダー未設定時は定数 `"unknown"`）が渡る。

> 上限値の根拠・分離の理由は [機能仕様 §レート制限](../spec/features/proxy.md#レート制限)、IP 解決・eviction は [§クライアント IP の特定](../spec/features/proxy.md#クライアント-ip-の特定信頼ヘッダーの明示設定132) / [§store の eviction](../spec/features/proxy.md#store-の-evictionメモリ肥大対策132) を参照。

### 制約

- Node.js runtime のインメモリのみ。プロセス再起動でリセットされる。
- 複数 Next.js インスタンスをまたいだ共有は非対応（v2 以降）。

---

## `src/lib/proxy/targetPolicy.ts`（中継対象スキーム・ポート制限・#133）

**役割**: オープンプロキシ乱用対策として、中継先 URL のスキーム・ポートを許可リスト方式で検証する純粋関数群。入口（`relayAsset` / `browseGuards`）が上流取得の前に呼ぶ。転送先とブラウザの要求は、`fetch.ts` の `assertSsrfAllowed` と `egressFilter.ts` が、接続の前に同じ許可リストで検査する。仕様は [機能仕様 §中継対象スキーム・ポートの制限](../spec/features/proxy.md#中継対象スキームポートの制限133)。

- **`isAllowedTarget(parsed: URL, allowedPorts: Set<number>): boolean`**: スキームが `http:` / `https:` で、かつポート（明示なしはスキーム既定 80 / 443 を補完）が `allowedPorts` に含まれれば `true`。許可外は中継せず呼び出し側が `403` を返す。
- **`allowedPortsFromEnv(env = process.env): Set<number>`**: 既定の `{80, 443}` に、`PROXY_ALLOWED_PORTS`（カンマ区切り）の `1`〜`65535` の整数を追加した集合を返す。不正値は無視。既定の 80 / 443 は常に含まれ env で外せない。

`targetFromBrowsePath` / `targetFromProxyPath` は元から非対応スキームを `null`（→ 400）にするが、後方互換 `?url=` ルートやアセット入口を含む**全経路**でスキーム・ポートを揃えて検証するため本モジュールを共有する。

---

## `src/lib/proxy/concurrency.ts`（同時接続数の制限・#133）

**役割**: インメモリで「同時に処理中の中継数」をグローバル・IP 単位で制限する。レート制限（件数 / 分）と直交し、短時間の大量同時接続による資源枯渇・踏み台化を抑止する。仕様は [機能仕様 §同時接続数の制限](../spec/features/proxy.md#同時接続数の制限133)。

### データ構造

```ts
private global = 0;                       // グローバル同時処理数
private perIp = new Map<string, number>(); // IP 単位の同時処理数
```

### `ConcurrencyLimiter`（上限を設定可能）

`ConcurrencyLimiter(maxGlobal, maxPerIp)` をコンストラクタ引数で受け取る。`acquire(ip): () => void` の挙動:

- グローバルが `maxGlobal` 以上なら `ConcurrencyLimitExceededError("global")` を throw（→ 呼び出し側 `503`）。
- IP 単位が `maxPerIp` 以上なら `ConcurrencyLimitExceededError("ip")` を throw（→ 呼び出し側 `429`）。
- いずれにも達していなければ両カウンタを +1 し、**冪等な解放関数**を返す（複数回呼んでも 1 回だけ減算。`finally` での二重解放に耐える）。IP 単位が 0 になったエントリは `delete` してメモリ肥大を防ぐ。

環境から上限を読む純粋関数 **`concurrencyConfigFromEnv(env = process.env)`**（`PROXY_MAX_CONCURRENT` 既定 512 / `PROXY_MAX_CONCURRENT_PER_IP` 既定 64。正の整数以外・未設定は既定）を用い、シングルトン `relayConcurrencyLimiter` をモジュール読込時に生成する。中継本体は上流取得の直前に `acquire`、レスポンス構築後の `finally` で解放する（ストリーム透過本文の転送中は計上しない）。

### 制約

- インメモリ・単一プロセスのみ（`rateLimit.ts` と同様）。複数インスタンス構成では全体上限がインスタンス数倍になる。永続化・分散は v2 以降。

---

## `src/lib/proxy/isolation.ts`（サブドメインによる origin 分離・#156）

> 関連仕様: [プロキシ機能仕様 §サブドメインによる origin 分離](../spec/features/proxy.md#サブドメインによる-origin-分離156)

**役割**: 分離モードの判断（設定の解釈、割り当て、要求元の判定、応答ヘッダー）をまとめた純粋関数群。`Response` の組み立てと jar の操作は呼び出し側（`browseRelay.ts` / `relayAsset.ts` / `/unlock`）が持つ。

### 設計の要点

- **書き換えはサブドメインを知らない**: `rewrite.ts`・注入スクリプト・`public/sw.js` は、従来どおり `/browse/<scheme>/<host>/…` の相対パスを作る。別のサイトへの遷移は、いったん今のサブドメインに届き、`browseGuards` が正しいサブドメインへ `307` で送る。ラベルの計算と判定がサーバーの 1 か所で済み、書き換えの漏れが分離の穴にならない。代わりに、サイトをまたぐ遷移ごとに 1 往復増える。
- **ラベルはハッシュ**: Issue の案は `base32url(origin)` だったが、DNS ラベルは 63 文字までで、39 バイトを超える origin が入らない。中継先はパスに載っているため、ラベルから戻せる必要が無い。割り当て方を変えても、古い URL は新しいサブドメインへ転送される（失うのは、ブラウザが origin ごとに持つ保存データだけ）。
- **中継先の origin と 1 対 1 に保つ**: HTML を返すのは「`Host` のラベル = パスの中継先」かつ「応答の最終 URL が同じ origin」のときだけ。後者のために `proxyFetch` に `stopAtRedirect` を渡し、`relayBrowse` は中継ティア・ブラウザティア・自動昇格後のそれぞれで最終 URL を見る。経路を足すときは、この 2 つを通すこと。
- **素材は sandbox で守る**: `/api/proxy` は任意のサイトの内容を返すため、上の条件を課せない。文書として開かれたときに origin を持たせないことで守る。`text/javascript, text/html` のような値を Chromium は HTML として実行するため、JS の判定は値全体の一致で行う。JS を除くのは、CSP の仕様が sandbox つきの worker を起動させないため（Chromium 161 は起動した）。
- **`Sec-Fetch-*` に頼る**: サブドメイン同士は same-site で、`__Host-` Cookie も兄弟からの要求に付く。要求元を見分ける手段はこれしかなく、無ければ Cookie を使わない側に倒す。

### 関数

- **`isolationConfigFromEnv(env?)`**: 無効なら `null`、使えない値なら `IsolationConfigError`。ルートの入口（`browseGuards` / `browseRedirect` / `relayAsset`）で受けて `500` にする。
- **`isolationLabel(origin)`** / **`labelFromHost(host, config)`** / **`isolatedBrowseUrl(config, url, basePath)`** / **`homeUrl`** / **`isHomeHost`** / **`isIsolationHostname`**: 割り当てと、ホストの判定。
- **`cookieAccess(method, headers): { send, store }`**: jar をどこまで使ってよいか。`browseSession`（`browseRelay.ts`）と `relayAsset` が使う。`store` が偽なら、ブラウズ中継では `session` を渡さない。ブラウザティアは jar を直接読むため、`jarCookie` を空にするだけでは Cookie が渡る。
- **`isolatePageHeaders`** / **`isolateAssetHeaders`**: `sanitizeHeaders` の後に適用する。両モードで除くヘッダー（`Clear-Site-Data` など）は `sanitizeHeaders` に任せ、ここでは扱わない。

`document.cookie` の `Domain` を除くシムは `rewrite.ts`（`stripCookieDomain` / `COOKIE_DOMAIN_SHIM_HTML`）にあり、`rewriteHtml` に分離モードの設定を渡したときだけ注入する。

### テスト

`isolation.test.ts`（純粋関数）、`isolation.routes.test.ts`（上流だけを差し替え、ルートからセッション・jar・ヘッダーまで通す。無効時に従来と同じ応答になることも見る）、`rewrite.cookie.dom.test.ts`（シム）、`ssrfTarget.test.ts`（`stopAtRedirect`）。Same-Origin Policy と `__Host-` はブラウザが担うため、ここでは確かめられない。変えたら実ブラウザで確かめる。

---

## `src/lib/proxy/auth.ts`（認証 / 接続元許可制・#148）

**役割**: 任意の共有トークン認証（既定オフ）の純粋関数群。`PROXY_AUTH_TOKEN` を設定したときのみ全中継経路で認証を要求する。中継本体（`browseGuards` / `relayAsset`）と解錠ルート（`/unlock`）が共通利用する。仕様は [機能仕様 §認証 / 接続元許可制](../spec/features/proxy.md#認証--接続元許可制任意148)。

### 定数・設定

- **`AUTH_COOKIE_NAME = "__pxy_auth"`** / **`AUTH_HEADER_NAME = "x-proxy-token"`**: トークン受け渡しに使う Cookie 名・ヘッダー名。`__pxy_auth` はプロキシ自身の Cookie で、往路はブラウザの `Cookie` を一切上流へ転送しない（jar から復元する。`cookieJar.ts`・#151 Phase 1）ためターゲットへ漏れない。`__pxy_sid`（セッション ID）とも別名。
- **`proxyAuthConfigFromEnv(env = process.env): { token: string } | null`**: `PROXY_AUTH_TOKEN` を trim して返す純粋関数（`clientIp.ts` 等の `*FromEnv` パターンに倣う）。未設定・空白のみは `null`（＝認証無効・オープン）。

### トークン検証（純粋関数）

- **`tokensMatch(presented: string | null, expected: string): boolean`**: タイミング攻撃を避ける**定数時間比較**。長さが違っても早期 return せず全長を走査する。`presented` が `null` なら `false`。
- **`parseCookieValues(cookieHeader: string | null, name: string): string[]`**: `Cookie` ヘッダー値から、指定名の値を並んだ順にすべて取り出す純粋関数。
- **`presentedTokens(headerValue: string | null, cookieHeader: string | null): string[]`**: 提示トークンの候補を返す。`X-Proxy-Token` ヘッダーがあればそれだけ、無ければ `__pxy_auth` Cookie の値すべて。`Domain` や `Path` の違う同名の Cookie は並んで届くため、先頭だけを見ると、分離モードの切り替え前に発行したものなどが先に来たとき、解錠しても通らなくなる（#156）。

### 解錠 UI・Cookie・リダイレクト（純粋関数）

- **`buildAuthCookie(token: string, basePath: string, domain?: string): string`**: 分離モードでは `domain` を渡し、`Domain` と `Secure` を付ける。それ以外は `__pxy_auth=<token>; HttpOnly; SameSite=Lax; Path=<basePath || "/">` を組み立てる。`Secure` は TLS 終端構成（アプリは http で受ける）を壊さないため付けない（トランスポート層の責務）。
- **`safeRedirectPath(raw: string | null, basePath: string): string`**: 解錠後の戻り先を検証する純粋関数。`/` 始まりかつ `//`（プロトコル相対）でないアプリ相対パスのみ通し、それ以外は `${basePath || ""}/` へフォールバック（オープンリダイレクト防止）。
- **`unlockHtml(redirectTo: string, basePath: string, opts?: { error?: "denied" | "limited" }): string`**: トークン入力フォーム付き 401 ページ。フォームは `POST {basePath}/unlock`（ブラウザ送信 URL のため `BASE_PATH` を前置）、隠しフィールドに `redirect`（アプリ相対・`BASE_PATH` なし）を持つ。`opts.error` で、不一致か回数の超過のメッセージを表示。

### 配線

- **`browseGuards`（`browseRelay.ts`）**: 先頭でレート制限より前に認証を検査し（`authorizeRelay`）、誤りの回数の超過なら `429`、未認証なら `unlockHtml` を `401`（`htmlUiHeaders` で `X-Frame-Options: DENY`）で返す。`redirect` は `req.nextUrl.pathname + requestSearch(req)`（アプリ相対）。
- **`relayAsset`（`relayAsset.ts`）**: 入口で未認証なら `401`（プレーン）、誤りの回数の超過なら `429`。レート制限・同時接続スロットを消費する前に弾く。
- **`/unlock`（`src/app/unlock/route.ts`）**: `POST` は `readForm` で `token` / `redirect` を読み（上限超過は `413`）、`verifyTokens` で検証。一致なら `Set-Cookie: buildAuthCookie(...)` 付きで `safeRedirectPath(redirect)`（`BASE_PATH` なしのアプリ相対 Location。リバースプロキシが prefix を再付加するため。#74）へ `303`。不一致は `unlockHtml(..., { error })` を `401`、回数の超過は `429`。`GET` は手動解錠用にフォーム（`200`）を返す。認証無効時はホームへ `303`。
- **SW / 横取りシム carve-out**: `isProxyOwnPath`（`injectedHelpers.ts`）と `public/sw.js` の対の関数に `/unlock` を自前ルートとして追加し、フォーム POST が `/api/proxy` へ書き換えられないようにする。

### 制約

- 単一の共有トークン（利用者識別・個別失効なし）。トークンは Cookie 値・ヘッダーに平文で載るため TLS 終端必須。解錠の状態はサーバーに持たないため、複数インスタンスでも同一トークンで一貫動作する（誤りの回数は、インスタンスごとに数える）。

---

## `src/lib/proxy/authGuard.ts`（トークンの検証と、誤りの回数制限）

**役割**: 提示されたトークンを `tokensMatch` で確かめ、誤りが続いたら照合せずに断る。トークンを確かめる経路は、総当たりの抜け道を作らないよう、`tokensMatch` を直接呼ばずにここを通す。仕様は [機能仕様 §トークンの誤りの回数制限](../spec/features/proxy.md#トークンの誤りの回数制限)。

- **`authorizeRelay(headers): "ok" | "denied" | "limited"`**: `browseGuards` / `relayAsset` が使う。認証が無効なら常に `"ok"`。`presentedTokens(...)` のどれかが一致すれば通す。
- **`verifyTokens(channel, tokens, headers, config)`**: `/unlock` も使う共通部。キーは `channel`（`form` / `header` / `cookie`）と `getClientIp` の値。`PROXY_TRUSTED_IP_HEADER` が未設定なら回数を数えない。
- **`WrongTokenLimiter`**: キーごとに、誤った値の SHA-256 と最初に誤った時刻を持つ。1 つの要求で複数の値を試せるため、**比較の前に**、まだ数えていない値をすべて足して上限と比べる。比較の後に数えると、同名の Cookie を並べた 1 回の要求で、上限を超える数を試せてしまう。キーの eviction は `RateLimiter` と同じ方針。
- `RateLimiter` を使わないのは、数える単位が要求の回数ではなく異なる値の数で、成功を数えないため。

## `src/lib/proxy/formBody.ts`（`/unlock` の本文の読み取り）

**役割**: `readForm(req)` が、大きさ（64 KiB）と読み取りの回数（1024 回）を制限してフォームを読む。超えたら `"too-large"`、フォームとして解釈できなければ `null`。`Content-Length` が上限を超えていれば、本文を読まずに断る。`req.formData()` は、認証していない相手の本文も全量メモリに載せるため使わない。

---

## `src/lib/proxy/loopGuard.ts`

**役割**: `enablejs` のような JS 自己再ナビゲーション無限ループを検出する。`rateLimit.ts` と同じインメモリ・スライディングウィンドウ方式だが、キーが異なる。

### データ構造・キー

```ts
// Map<`${ip}\n${origin}${pathname}`, タイムスタンプ配列（直近 windowMs 分）>
const store = new Map<string, number[]>();
```

- キーは `IP + origin + パス`。**クエリは含めない**（`sei` 等が毎回変わってもループを同一視するため）。`http` から `https` への転送をブラウザに渡すと、1 回の遷移が 2 回届くので、スキームで分ける。
- 既定: ウィンドウ 10 秒 / 閾値 6 回。

### `NavigationLoopGuard`

`check(ip: string, target: URL): boolean` の挙動:

- 現在時刻から `windowMs` 以内のタイムスタンプのみ残し、現在時刻を追記する。
- 残存件数が閾値を超えたら `true`（ループ）を返す。それ以外は `false`。
- レート制限（60 req/分）に達する前に発火するよう、閾値はそれより十分小さく取る（既定 6 回 / 10 秒）。
- **eviction（#132）**: `RateLimiter` と同方式で、`check` 冒頭に `windowMs` ごとに間引いた空エントリ削除を行い、`size` ゲッターを公開する。キーの `ip` 部は `getClientIp` の解決値（未設定時は定数 `"unknown"`）。

`/browse`（GET / POST）は `pageRateLimiter.check` の後にこれを呼び、`true` なら中継 HTML を返さず**自動遷移を含まない静的案内ページ**（HTTP 200）を返してループを停止させる。上限値・誤検知・限界の根拠は [機能仕様 §ナビゲーションループの検出](../spec/features/proxy.md#ナビゲーションループの検出enablejs-対策) を参照。

### 制約

- `rateLimit.ts` と同じくインメモリのみ。プロセス再起動でリセットされ、複数インスタンス間共有は非対応（v2 以降）。

---

## `src/lib/proxy/clientIp.ts`

**役割**: リクエストヘッダーからレート制限・ループ検出のバケットキーに使うクライアント IP を解決する純粋関数 `getClientIp(headers, config?)` と、env から信頼ヘッダー設定を読む `clientIpConfigFromEnv(env?)`（#132）。

- `clientIpConfigFromEnv(env = process.env)`: `PROXY_TRUSTED_IP_HEADER`（小文字化）を `{ trustedHeader: string | null }` として返す純粋関数（`browserFetch.ts` の `*FromEnv` パターンに倣う）。未設定なら `trustedHeader: null`。
- `getClientIp(headers, config = clientIpConfigFromEnv())`: `config.trustedHeader` が設定されていればそのヘッダー値を採用し、未設定・値欠落なら定数 `"unknown"`（fail-safe グローバルバケット）を返す。`x-forwarded-for` 指定時は詐称可能な最左ではなく**最右の値**を採る。クライアント詐称ヘッダーの無条件信頼を避け、バケットキー詐称による全ガード回避を防ぐ（OWASP A04 / CWE-348）。
- `/browse`（`browseGuards`）と `/api/proxy`（`relayAsset`）の両 Route Handler から共通利用する。既定引数で env を解決するため呼び出し側は `getClientIp(req.headers)` のまま。

詳細は [機能仕様 §クライアント IP の特定](../spec/features/proxy.md#クライアント-ip-の特定信頼ヘッダーの明示設定132)。

---

## `src/lib/logger.ts`（共通ロガー・#138）

> 関連仕様: [プロキシ機能仕様 §エラーログとプライバシー](../spec/features/proxy.md#エラーログとプライバシー機微-url-のマスキング138)

**役割**: 中継処理の異常系ログを 1 か所に集約する横断ユーティリティ。閲覧先 URL・ホスト・IP は機微情報になり得る（OWASP A09:2021 / CWE-532）ため、出力前に**機微トークンを redact** し、**`PROXY_LOG_LEVEL` でレベル制御**する。`src/lib/proxy/` 配下ではなくクロスカッティングな `src/lib/` 直下に置く。

- `logLevelFromEnv(env = process.env)`: `PROXY_LOG_LEVEL` を読み、`silent` / `error` / `warn` / `info` / `debug` のいずれかを返す純粋関数（`*FromEnv` パターン）。未知値・未設定は既定 **`error`**。
- `maskSensitive(text)`: 任意文字列から **URL（`scheme://…`）・IPv4 / IPv6・素のホスト名（ドメイン）** を正規表現で検出し、`[redacted-url]` / `[redacted-ip]` / `[redacted-host]` へ置換する純粋関数。閲覧先ホスト自体が機微なため**全面 redact**（origin やパスを残さない）。安全側に倒すため過剰一致（例: メッセージ中の `foo.bar` 風トークン）は許容する。
  伏せる前に 4,000 文字へ切り詰める（`clip`）。正規表現の時間が長さの 2 乗で延び、メッセージには中継先が決めた長いホスト名が入り得るため。切れ目に掛かった語は、一部だけ残ると伏せられないので、丸ごと捨てる。
- `formatError(err, includeStack = false)`: `Error` を `name: maskSensitive(message)` へ整形する。`name`（エラークラス名）は機微でないため残し、`message` と `cause`（ネイティブ fetch 失敗は `cause` にホストを含む）は redact する。`includeStack` 時のみスタックを redact 付きで添える。**`cause` は上限付き（5 段）で連鎖を辿る**（#236）。上流 fetch の失敗は `FetchTimeoutError` → `TypeError: fetch failed` → ランタイム側の実エラー、と多段になるため、1 段だけの展開では根本原因が出力されない（実際に #236 の切り分けを困難にした）。上限は `findSsrfCause`（`src/lib/proxy/fetch.ts`）と揃え、循環参照でも停止する。
- `logError(label, err)`: `logLevelFromEnv()` が `error` 以上のときだけ `console.error(label, formatError(err, level === "debug"))` を出力する。`silent` では何も出さない。スタックは `debug` のみ。

中継の 5 箇所の `console.error("[proxy/…]", err)`（`browseRelay.ts` の `browser-fallback` / `browse` / `auto-promote` / `browse-render`、`relayAsset.ts` の `asset`）はすべて `logError("[proxy/…]", err)` に置き換える。これにより、本番では既定で**機微 URL/ホストを伏せたエラーログのみ**が出力され、`PROXY_LOG_LEVEL=silent` で抑止・`=debug` でスタック付き診断ができる。

---

## リバースプロキシ下でのパスプレフィックス

code-server のポート転送（`/proxy/3000/`）など、リバースプロキシがパスプレフィックスを付与する環境向けの設定。

### 環境変数

```bash
# .env.local
NEXT_PUBLIC_BASE_PATH=/proxy/3000
```

### `next.config.mjs` — `assetPrefix`

本番（`next start`）で TypeScript を要求しないよう `.mjs`（型は JSDoc）とする（#87。`.ts` 設定は起動時トランスパイルで `typescript` を必要とし、prune 済み本番イメージで起動失敗するため）。

```js
assetPrefix: process.env.NEXT_PUBLIC_BASE_PATH ?? "";
```

`basePath` ではなく `assetPrefix` を使う理由：

- **`basePath`** は `_next/static/...` の**サーブパス**を移動する。code-server はプレフィックスを除去してからポートへ転送するため `/_next/...` に来てしまい 404 になる。
- **`assetPrefix`** は HTML 内に出力される `<script src="...">` の参照先のみ変更し、実際のサーブパスは `/_next/...` のまま維持する。プレフィックス除去後の転送と整合する。

### `src/lib/proxy/rewrite.ts` — URL 書き換えへの影響

```ts
const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
// /browse → ${BASE_PATH}/browse
// /api/proxy → ${BASE_PATH}/api/proxy
```

`rewrite.ts` は HTML 書き換え時に `/browse` と `/api/proxy` の先頭に `BASE_PATH` を付ける。これにより、リバースプロキシ下でもリンクが正しいパスを指す。

アドレスバー HTML のフォーム `action` とホームリンクも同様に `BASE_PATH` を付与する。

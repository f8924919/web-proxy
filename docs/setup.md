# 環境構築ガイド

このプロジェクトを開発環境で動かすまでの手順を記載します。

---

## 1. 前提条件

| ツール             | 必要バージョン           | 確認コマンド     |
| ------------------ | ------------------------ | ---------------- |
| Node.js            | 18 以上（推奨: 22）      | `node --version` |
| npm                | 9 以上                   | `npm --version`  |
| Git                | 任意                     | `git --version`  |
| GitHub CLI（`gh`） | 任意（動作確認: 2.45.0） | `gh --version`   |

Node.js は [nodejs.org](https://nodejs.org/) または [nvm](https://github.com/nvm-sh/nvm) でインストールしてください。

**gh の版の前提**: 開発コンテナの gh は Ubuntu パッケージの 2.45.0 です。gh 2.45 では `--json` を付けない `gh issue view` / `gh pr view` と `gh pr view --json closingIssuesReferences` は失敗する（上流の修正は v2.71.0 / v2.72.0）。この版では、Issue・PR を読むときに必ず `--json <fields>` を付け、PR が閉じる Issue は `gh api graphql` で引いてください（#300）。

---

## 2. リポジトリのセットアップ

```bash
# リポジトリをクローン（GitHub リモート設定後）
git clone <リポジトリ URL>
cd web-proxy

# 依存パッケージをインストール
npm install
```

---

## 3. 開発サーバーの起動

```bash
npm run dev
```

起動後、ブラウザで [http://localhost:3000](http://localhost:3000) を開くとトップページが表示されます。

> **`next dev` が `AGENTS.md` を作らない設定にしています（[#375](https://github.com/f8924919/web-proxy/issues/375)）。** Next.js 16.5.3 の `next dev` は、既定でリポジトリ直下の `AGENTS.md` に、AI エージェント向けの英語のブロックを 2 つ書き込みます（ファイルが無ければ作り、消しても次の起動で書き戻します。`CLAUDE.md` には書きません）。`.gitignore` の対象外でコミットに混ざるため、`next.config.mjs` で両方を止めています（`tests/next.config.test.ts` が設定を固定）。
>
> | 設定                               | 止めるブロック                                                                                                                                                                                                                |
> | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
> | `agentRules: false`                | agent rules。要点は「この版の Next.js は API・規約が学習データと違うことがあるので、コードを書く前に `node_modules/next/dist/docs/` の該当ガイドを読む」。Next.js の API を使うコードを書くときは、この点を意識してください。 |
> | `experimental.agentUpgrade: false` | 更新の案内に従うよう求める文。この設定は、導入済みの next に脆弱性があるときに `next dev` / `next build` が出す案内も止めます。next の脆弱性は `npm audit` と Dependabot で確認してください。                                 |
>
> 設定を入れると、起動ログの Experiments に `⨯ agentUpgrade` と出ます。無効にしたことの表示で、エラーではありません。

---

## 4. 主要コマンド一覧

| コマンド                 | 内容                                                           |
| ------------------------ | -------------------------------------------------------------- |
| `npm run dev`            | 開発サーバー起動（ホットリロード有効）                         |
| `npm run build`          | 本番向けビルド（`.next/` に出力）                              |
| `npm start`              | ビルド済みアプリをサーバーモードで起動                         |
| `npm run lint`           | ESLint で静的解析                                              |
| `npm run lint:fix`       | ESLint 自動修正                                                |
| `npm run format`         | Prettier でコード整形                                          |
| `npm run format:check`   | フォーマット差異の確認（CI 向け）                              |
| `npm run typecheck`      | TypeScript 型チェック（`tsc --noEmit`）                        |
| `npm test`               | Jest テスト実行                                                |
| `npm run test:realm`     | 単一 realm の smoke（`node --test`。Node 22 以上が必要）       |
| `npm run test:build`     | 本番ビルドの注入スクリプトの検査（`npm run build` の後に実行） |
| `npm test -- --coverage` | カバレッジ付きテスト                                           |

---

## 5. 環境変数

プロジェクトルートに `.env.local` を作成して設定します（`.env.local` は `.gitignore` に含まれており、コミットされません）。

### `NEXT_PUBLIC_BASE_PATH`（任意）

リバースプロキシがパスプレフィックスを付与する環境で使用します。

```bash
# .env.local
NEXT_PUBLIC_BASE_PATH=/proxy/3000
```

| 設定しない場合 | `http://localhost:3000/` で直接アクセスする通常開発環境        |
| -------------- | -------------------------------------------------------------- |
| 設定する場合   | code-server ポート転送（`/proxy/3000/`）などリバースプロキシ下 |

> **重要**: `NEXT_PUBLIC_BASE_PATH` のポート番号は、**dev サーバが実際に listen しているポート**（= リバースプロキシが転送するポート）と一致させること。例えばポート 3000 が塞がっていて dev が 3001 で起動した場合、`/proxy/3000` 固定のままだとページ内リンク・アドレスバーの「移動」が `/proxy/3000/...`（別ポート）へ飛び **404** になる。その場合は `.env.local` を `/proxy/3001` に直すか、ポート 3000 を空けて 3000 で起動する。

設定すると以下に反映されます。

- `next.config.mjs` の `assetPrefix` — `_next/static/...` への HTML 参照パスにプレフィックスを付与
- `src/lib/proxy/rewrite.ts` — `/browse` / `/api/proxy` へのリンク書き換え時にプレフィックスを付与

詳細は [docs/arch/proxy.md §リバースプロキシ下でのパスプレフィックス](arch/proxy.md) を参照。

### ブラウザバック中継（browser-backed fetch・任意）

特定サイトの `/browse` GET をヘッドレスブラウザ（インプロセス Playwright）で中継し、JS 解決後の DOM を返す機能のサーバー専用 env（いずれも `NEXT_PUBLIC_` なし）。**未設定なら常に通常の中継（`proxyFetch`）で、既定挙動は変わりません**。仕様は [docs/spec/features/proxy.md §ブラウザバック中継](spec/features/proxy.md#ブラウザバック中継browser-backed-fetch)。

| 環境変数                        | 既定値        | 用途                                                                                                                                        |
| ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_BROWSER_MODE`            | `off`※        | `off`（常に通常中継）/ `allowlist`（host 一致時のみブラウザ）/ `on`（常にブラウザ）。※未設定で `PROXY_BROWSER_HOSTS` が非空なら `allowlist` |
| `PROXY_BROWSER_HOSTS`           | （空）        | カンマ区切りのホスト接尾辞リスト。`example.com` は `example.com` と `*.example.com` に一致                                                  |
| `PROXY_BROWSER_WAIT_UNTIL`      | `load`        | `page.goto` の待機戦略。`load` / `domcontentloaded` / `networkidle` / `commit`                                                              |
| `PROXY_BROWSER_TIMEOUT_MS`      | `15000`       | `page.goto` のタイムアウト（ミリ秒）                                                                                                        |
| `PROXY_BROWSER_SETTLE_MS`       | `1500`        | 読み込み後に DOM 取得まで待つ追加ミリ秒（JS の落ち着き待ち）                                                                                |
| `PROXY_BROWSER_MAX_CONCURRENCY` | `2`           | 同時に起動するブラウザ context の上限                                                                                                       |
| `PROXY_BROWSER_CDP_URL`         | （空）        | 設定すると `chromium.launch()` の代わりに外部ブラウザサービスへ `connectOverCDP` で接続（#71）。空なら自前 Chromium をインプロセス起動      |
| `PROXY_BROWSER_PROXY_SERVER`    | （空）        | 自前ブラウザの上流プロキシ（`http://` / `https://` / `socks5://`）。residential / クリーン IP を通す（#73）。空なら直アクセス（§9.4）       |
| `PROXY_BROWSER_PROXY_USERNAME`  | （空）        | 上流プロキシのユーザー名（任意・`http` / `https` のみ）                                                                                     |
| `PROXY_BROWSER_PROXY_PASSWORD`  | （空）        | 上流プロキシのパスワード（任意・シークレット）                                                                                              |
| `PROXY_USER_AGENT`              | （Chrome UA） | ブラウザ・通常中継の双方でターゲットへ送る既定 User-Agent を上書き                                                                          |

> **前提（Chromium バイナリ）**: 自前 Chromium で起動する場合（`PROXY_BROWSER_CDP_URL` 未設定）は Chromium 本体が必要なため、`npx playwright install chromium`（必要に応じ `--with-deps`、[§8.1](#81-セットアップ初回のみ) と同じ）を事前に実行しておくこと。`PROXY_BROWSER_CDP_URL` を設定して外部サービスへ接続する場合は Chromium 本体は不要。本番デプロイ（コンテナ・依存・シークレット）は [§9](#9-本番デプロイブラウザ実行基盤71) を参照。

### レート制限のクライアント IP 特定（信頼ヘッダー・任意だが本番で推奨）

レート制限・ナビゲーションループ検出のバケットキーに使うクライアント IP の信頼元を制御するサーバー専用 env（`NEXT_PUBLIC_` なし）。仕様は [docs/spec/features/proxy.md §クライアント IP の特定](spec/features/proxy.md#クライアント-ip-の特定信頼ヘッダーの明示設定132)。

| 環境変数                  | 既定値 | 用途                                                                                                                                                                                                     |
| ------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_TRUSTED_IP_HEADER` | （空） | 信頼するクライアント IP ヘッダー名を 1 つ指定（例 `cf-connecting-ip` / `x-real-ip` / `x-forwarded-for`）。前段の信頼プロキシが必ず上書きするヘッダーを設定する。`x-forwarded-for` 指定時は最右の値を採用 |

> **未設定時の挙動（fail-safe）**: 未設定だと転送ヘッダーを一切信頼せず、全クライアントが**単一のグローバルバケット**でレート制限を共有します（IP 詐称による回避は防げますが、個別レート制限は効きません）。本番では前段プロキシ構成に応じて必ず設定してください。接続元 TCP IP は Next.js 15 の `next start` 構成では取得できないため、信頼ヘッダーの明示設定が個別制限の前提になります。

### 中継本文のサイズ上限（メモリ枯渇 DoS 対策・任意）

書き換えのため全量メモリ展開する HTML / CSS の中継本文に上限を設けるサーバー専用 env（`NEXT_PUBLIC_` なし）。仕様は [docs/spec/features/proxy.md §中継本文のサイズ上限](spec/features/proxy.md#中継本文のサイズ上限メモリ枯渇-dos-対策134)。

| 環境変数                 | 既定値              | 用途                                                                                                                                                        |
| ------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_MAX_BUFFER_BYTES` | `10485760`（10MiB） | HTML / CSS 本文の全量バッファ上限（バイト）。超過時は本文を打ち切り `413` を返す。正の整数以外・未設定は既定値。画像・JS 等のストリーム透過アセットは対象外 |

### HTML の処理時間とメモリの上限（任意）

HTML の書き換えを行う別スレッドの上限を変えるサーバー専用 env（`NEXT_PUBLIC_` なし）。仕様は [docs/spec/features/proxy.md §HTML の処理時間とメモリの上限](spec/features/proxy.md#html-の処理時間とメモリの上限)。

| 環境変数                   | 既定値 | 用途                                                                                                                                                     |
| -------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_REWRITE_WORKERS`    | `2`    | 同時に処理する数（スレッドの数）。増やすと混雑に強くなるが、CPU とメモリを使う                                                                           |
| `PROXY_REWRITE_TIMEOUT_MS` | `1000` | 1 件の時間の上限のうち、本文の大きさによらない部分（ミリ秒）。本文 1024 文字ごとに 1 ミリ秒を足す。遅いサーバーで大きなページが `502` になるときに増やす |
| `PROXY_REWRITE_MEMORY_MB`  | `512`  | 1 スレッドのメモリの上限（MB）。8 MB 近いページには 384 以上が要る。下限は 64。`PROXY_MAX_BUFFER_BYTES` を大きくするときは、本文の上限の 8 倍以上にする  |

正の整数以外・未設定は既定値。プロセス全体では、ふだんの使用量に加えて、最大で「スレッドの数 × メモリの上限」を使う。合計が実メモリに収まるようにする。メモリが 1GB のコンテナでは、`PROXY_REWRITE_MEMORY_MB` を `384` にする。

### オープンプロキシ乱用対策（中継先スキーム・ポート / 同時接続数・任意）

認証なしオープンプロキシの踏み台・資源枯渇を緩和するサーバー専用 env（`NEXT_PUBLIC_` なし）。仕様は [docs/spec/features/proxy.md §オープンプロキシ乱用対策](spec/features/proxy.md#オープンプロキシ乱用対策133)。

| 環境変数                      | 既定値 | 用途                                                                                                                                                                                                                          |
| ----------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_ALLOWED_PORTS`         | （空） | 中継先に許可する**追加ポート**をカンマ区切りで列挙（例 `8080,8443`）。既定の 80 / 443 は常に許可され、これに追加する。`1`〜`65535` の整数以外は無視。許可外ポートは `403`。転送先と、ブラウザティアのページ内の通信にも掛かる |
| `PROXY_MAX_CONCURRENT`        | `512`  | **グローバル**同時処理数の上限。超過時は `503` を返す。正の整数以外・未設定は既定値。インスタンスの処理能力に合わせて調整                                                                                                     |
| `PROXY_MAX_CONCURRENT_PER_IP` | `64`   | **IP 単位**の同時処理数の上限。超過時は `429` を返す。1 ページが並列中継するアセット数を吸収できる値。正の整数以外・未設定は既定値                                                                                            |

> **計上範囲**: 同時接続スロットは上流取得〜レスポンス構築までを計上し、ストリーム透過アセットの本文転送中は計上しません。中継先スキームは `http` / `https` のみ許可します（許可外は `403`）。詳細・既知の制約は上記仕様を参照。

### 認証 / 接続元許可制（共有トークン・任意）

オープンプロキシを**制限環境で運用したい場合のみ**有効化する共有トークン認証のサーバー専用 env（`NEXT_PUBLIC_` なし）。**未設定なら従来どおり認証なし（オープン）**で後方互換。仕様は [docs/spec/features/proxy.md §認証 / 接続元許可制](spec/features/proxy.md#認証--接続元許可制任意148)。

| 環境変数           | 既定値 | 用途                                                                                                                                                                                                                           |
| ------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PROXY_AUTH_TOKEN` | （空） | 設定すると全中継経路（`/browse`・`/api/proxy`）で共有トークン認証を要求する。未設定・空白のみは無効（オープン）。利用者は 401 解錠ページでトークンを入力（`HttpOnly` Cookie を発行）するか、`X-Proxy-Token` ヘッダーで提示する |

> **TLS 必須**: トークンは Cookie 値・`X-Proxy-Token` ヘッダーに平文で載ります。盗聴を防ぐため、有効化する場合は前段で必ず TLS 終端してください。単一の共有トークンであり利用者ごとの識別・失効はできません（詳細・既知の制約は上記仕様を参照）。
>
> **トークンには長い乱数を使う**（例: `openssl rand -hex 32`）。誤ったトークンの回数制限は、`PROXY_TRUSTED_IP_HEADER` を設定したときだけ働きます（[仕様](spec/features/proxy.md#トークンの誤りの回数制限)）。

### サブドメインによる origin 分離（任意）

中継先ごとに別のサブドメインを割り当て、サイト間をブラウザの Same-Origin Policy で隔てるサーバー専用 env（`NEXT_PUBLIC_` なし）。**未設定なら従来どおり単一の origin で動く**。仕様は [docs/spec/features/proxy.md §サブドメインによる origin 分離](spec/features/proxy.md#サブドメインによる-origin-分離156)。

| 環境変数                 | 既定値 | 用途                                                                                                                                                                                                     |
| ------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_ISOLATION_ORIGIN` | （空） | 割り当てるサブドメインの親の origin（例 `https://proxy.example`）。https のみ（手元の確認用に `http://proxy.localhost:3000` のような `*.localhost` は http も可）。使えない値なら、中継を `500` で止める |

有効にする前に、[§9.5](#95-サブドメインによる-origin-分離156) の DNS・証明書・リバースプロキシを用意する。

### エラーログのレベル制御（機微 URL マスキング・任意）

中継の異常系ログ（`console.error`）の出力量を制御するサーバー専用 env（`NEXT_PUBLIC_` なし）。閲覧先 URL・ホスト・IP はログ出力前に常時 redact される（レベルに依らず）。仕様は [docs/spec/features/proxy.md §エラーログとプライバシー](spec/features/proxy.md#エラーログとプライバシー機微-url-のマスキング138)。

| 環境変数          | 既定値  | 用途                                                                                                                                                                             |
| ----------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROXY_LOG_LEVEL` | `error` | ログ出力レベル。`silent`（無出力）/ `error` / `warn` / `info` / `debug`（スタックトレース付き）。未設定・未知値は `error`。機微 URL/ホスト/IP の redact はレベルに依らず常時適用 |

---

## 6. IDE 設定（推奨）

### VS Code

以下の拡張機能を入れると、ESLint と Prettier がエディタと連携します。

- [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint)
- [Prettier - Code formatter](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode)

`.vscode/settings.json` に以下を追加すると保存時に自動フォーマットが走ります。

```json
{
  "editor.formatOnSave": true,
  "editor.defaultFormatter": "esbenp.prettier-vscode",
  "editor.codeActionsOnSave": {
    "source.fixAll.eslint": "explicit"
  }
}
```

---

## 7. よくあるトラブル

### `npm install` が失敗する

Node.js のバージョンを確認してください。Node.js 18 未満では動作しません。

```bash
node --version   # v18.0.0 以上であること
```

### ポート 3000 が使用中

別プロセスがポートを占有している場合、別ポートで起動できます。

```bash
npm run dev -- --port 3001
```

ただし `NEXT_PUBLIC_BASE_PATH` を設定している場合は、**そのポート番号も合わせて変更する**こと（例 `NEXT_PUBLIC_BASE_PATH=/proxy/3001`）。ポートと BASE_PATH が食い違うと、リンクやアドレスバーの「移動」が別ポートへ飛んで 404 になる（[§5 NEXT_PUBLIC_BASE_PATH](#next_public_base_path任意) の注記参照）。占有プロセスを止めて 3000 で起動し直すのが最も簡単。

```bash
# 3000 を占有しているプロセスを確認して停止する例
ss -ltnp | grep :3000
```

### TypeScript エラーが出る

`next-env.d.ts` が生成されていない場合は、一度 `npm run build` または `npm run dev` を実行してください（Next.js が自動生成します）。

### （Windows）`npm run format:check` が変更していないファイルまで警告する

改行コードの不一致が原因です。Prettier は LF を期待しますが、Git の `core.autocrlf=true` が有効だと作業ツリーが CRLF になり、**全ファイルが「整形崩れ」として警告されます**。この状態では実際の整形崩れがノイズに埋もれて見つけられません（CI は LF で checkout されるため再現せず、ローカル green のまま CI が red になります）。

リポジトリ直下の [.gitattributes](../.gitattributes) が `* text=auto eol=lf` で作業ツリーを LF に統一するため、通常はこの問題は起きません。それでも全件警告が出る場合は、`.gitattributes` 追加前にチェックアウトしたファイルが CRLF のまま残っています。再正規化してください。

```bash
git add --renormalize .
git status   # 改行コードのみの差分が出る場合はコミットする
```

どうしても解消しない場合は、変更したファイルだけを個別に確認します。

```bash
# 変更ファイルを列挙して個別にチェック
git diff --name-only origin/main | xargs npx prettier --check
```

`npm run format` は作業ツリー全体を書き換えるため、無関係な大量の差分が生まれます。整形崩れの調査目的では使わないでください。

---

## 8. ヘッドレスブラウザでのデバッグ（方式B）

プロキシの描画を確認・デバッグする手段は 2 系統あります。

| 経路              | 利用者                  | 概要                                                                                                                                       |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 方式A: 実ブラウザ | 人間                    | code-server のポート転送 `/proxy/3000/` を実ブラウザで開き、F12 DevTools でデバッグ（[§5](#5-環境変数) の `NEXT_PUBLIC_BASE_PATH` が前提） |
| 方式B: ヘッドレス | Claude 等（コンテナ内） | Playwright headless chromium で `http://localhost:3000` 経由ページを開き、各種記録を取得                                                   |

方式A は追加設定不要で最も確実です。コンテナ内から（実ブラウザを使わずに）描画後の状態・console エラー・network を機械的に取得したい場合に方式B を使います。とくに JS 実行後にしか再現しない不具合（例: リダイレクトループ）の調査に有効です。

### 8.1 セットアップ（初回のみ）

`playwright` は dependencies に含まれるため `npm install` で入りますが、chromium 本体は別途ダウンロードが必要です。

```bash
# chromium 本体 + 実行に必要な OS 依存ライブラリを取得（--with-deps は root/sudo 権限が必要）
npx playwright install --with-deps chromium
```

### 8.2 実行

dev サーバを起動した状態で実行します（方式B はサーバ起動済みを前提とします）。

```bash
# 別ターミナルで dev サーバを起動しておく
npm run dev

# プロキシ対象サイトを開く（http(s):// 始まりは自動で /browse?url= 経由になる）
npm run debug:browser -- https://example.com

# dev サーバ上のパスを直接開く（/ トップや /browse?url=... を指定）
npm run debug:browser -- /
npm run debug:browser -- '/browse?url=https://example.com'
```

実行ごとに `scripts/.debug-out/<timestamp>/` へ以下を出力します（このディレクトリは `.gitignore` 済み）。

| ファイル         | 内容                                      |
| ---------------- | ----------------------------------------- |
| `screenshot.png` | 描画後ページのフルスクリーンショット      |
| `console.log`    | console 出力・ページエラー                |
| `network.json`   | リクエスト / レスポンス（ステータス含む） |
| `page.html`      | 描画後の HTML                             |

| 環境変数                   | 既定値                                  | 用途                                                                                   |
| -------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------- |
| `DEBUG_BROWSER_ORIGIN`     | `http://localhost:3000`                 | dev サーバの接続先。ポート変更時に上書き                                               |
| `DEBUG_BROWSER_WAIT_MS`    | `1500`                                  | 読み込み後に状態取得まで待つミリ秒                                                     |
| `DEBUG_BROWSER_WAIT_UNTIL` | `load`                                  | `page.goto` の待機戦略（§8.4）。`load` / `domcontentloaded` / `networkidle` / `commit` |
| `DEBUG_BROWSER_TIMEOUT_MS` | `30000`                                 | `page.goto` のタイムアウト（ミリ秒）。重いサイトでは延長して使う                       |
| `DEBUG_BROWSER_BASE_PATH`  | `.env.local` の `NEXT_PUBLIC_BASE_PATH` | 方式B が再現する BASE_PATH（§8.3）。通常は指定不要（`.env.local` を読む）              |

> dev サーバを 3000 以外で起動した場合は `DEBUG_BROWSER_ORIGIN=http://localhost:3001 npm run debug:browser -- ...` のように接続先を合わせること。

> `page.goto` がタイムアウトしても、収集済みの最終 URL・スクリーンショット・console・network・HTML を**可能な範囲で出力**する（タイムアウト＝全損にしない）。出力後に終了コード `2` で終わるため、結果は確認できる。dev サーバ未起動などページ取得自体が成立しない場合は出力が空に近くなる。

### 8.3 BASE_PATH（リバースプロキシ）の再現（#34）

方式A は code-server のポート転送（`/proxy/3000/`）越しに実ブラウザで開くため、リバースプロキシが先頭の `/proxy/3000` を除去してから dev サーバへ転送する。一方、方式B は `http://localhost:3000` を直叩きするためこのプレフィックス除去を経由しない。そのまま `/proxy/3000/sw.js` 等の BASE_PATH 付きパスを取得すると dev サーバで **404** になる（[§5](#5-環境変数) の `NEXT_PUBLIC_BASE_PATH` 参照）。

このため `debug:browser` は方式A を次のように再現する。

1. `.env.local` の `NEXT_PUBLIC_BASE_PATH` を読み、方式A と同じく **プレフィックス込みの URL**（例 `…/proxy/3000/browse?url=…`）でページを開く。これにより Service Worker のスコープ（`${BASE_PATH}/`）がページを覆い、ページ内リンク・サブリソースも方式A と同じパスで解決される。
2. 同一オリジンへの BASE_PATH 付きリクエストを Playwright の `route` で横取りし、**プレフィックスを除去**して dev サーバへ中継する（リバースプロキシの肩代わり）。Service Worker スクリプトの取得も対象。

通常は `.env.local` を正本に自動解決するため設定不要。一時的に上書きしたい場合のみ `DEBUG_BROWSER_BASE_PATH` を使う（dev サーバ側の `NEXT_PUBLIC_BASE_PATH` と一致させること。食い違うと SW 登録などが 404 になる）。

### 8.4 待機戦略（waitUntil）とタイムアウト（#39）

`page.goto` の待機戦略は `DEBUG_BROWSER_WAIT_UNTIL` で切り替える。既定は `load`。

| 値                 | 完了条件                   | 使い分け                                                                       |
| ------------------ | -------------------------- | ------------------------------------------------------------------------------ |
| `load`（既定）     | `load` イベント発火        | 主要リソース読み込み後に確認。重いサイトでも完走しやすく、汎用的に使える       |
| `domcontentloaded` | DOM 構築完了               | 最速。リダイレクトの有無だけ確認したいときなど。画像等が未取得のことがある     |
| `networkidle`      | ネットワークが概ねアイドル | 遅延描画まで待ちたいとき。広告・計測で常時通信が走るサイトでは到達せず時間切れ |
| `commit`           | レスポンス受信・遷移確定   | 最終 URL（リダイレクト先）だけ早く知りたいとき                                 |

広告・計測・ストリーミング等で**常時通信が走るサイト**（例: `news.yahoo.co.jp`）は `networkidle` に到達せずタイムアウトする。既定を `load` にしているのはこのためで、`load` 到達後に `DEBUG_BROWSER_WAIT_MS`（既定 1500ms）だけ追加で待ち、JS 実行（リダイレクト等）の落ち着きを拾う。

タイムアウトは `DEBUG_BROWSER_TIMEOUT_MS`（既定 30000ms）で調整する。それでも時間切れになる場合でも、収集済みの結果はベストエフォートで出力される（§8.2 の注記）。

```bash
# 重いサイトを domcontentloaded 起点・タイムアウト延長で開く例
DEBUG_BROWSER_WAIT_UNTIL=domcontentloaded DEBUG_BROWSER_TIMEOUT_MS=60000 \
  npm run debug:browser -- https://news.yahoo.co.jp/categories/science
```

---

### 8.5 出口フィルタの検査（実際の Chromium）

```bash
npm run check:egress
```

ブラウザティアの自前 Chromium が、すべての通信を[出口フィルタ](arch/proxy.md#srclibproxyegressfilterts)に通していることを確かめます。外部と切り離した網の中に「公開」と「内部」のサーバーを立て、転送・WebSocket・Worker・WebRTC などの経路で、内部と、公開アドレスの許可していないポートに届いた通信を数えます。

- 同じページを、フィルタを外した**対照**でも開きます。対照で届かなければ、その経路は確かめられていないので失敗にします。
- Linux と Node 22.18 以上、非特権の user namespace（`unshare -rnm`）、`ip` / `mount` / `openssl` コマンドが要ります。CI では動かしません。
- 続けて、対象サイトの Cookie と Authorization が第三者に届かないことと、取得した Cookie が正しく保管されることも、自前の起動と CDP 接続の両方で確かめます（`scripts/check-browser-credentials.mjs`）。
- いつ動かすかは [quality.md](quality.md) にあります。

---

## 9. 本番デプロイ（ブラウザ実行基盤・#71）

ブラウザバック中継（[§5](#ブラウザバック中継browser-backed-fetch任意)）を本番で使う場合のブラウザ実行基盤を定める。`browserFetch` の**インターフェースは不変**で、バックエンドだけを env で差し替える（接合点は `getBrowser()` の 1 関数）。仕様は [spec §ブラウザ実行基盤](spec/features/proxy.md#ブラウザ実行基盤バックエンドの差し替え71)、実装は [arch §ブラウザ実行基盤の差し替え](arch/proxy.md#ブラウザ実行基盤の差し替え純粋関数--getbrowser71)。

### 9.1 採用方針（比較と決定）

| 観点                 | 自前 Chromium 同梱（既定）                 | 外部ブラウザサービス（CDP 接続）                                          |
| -------------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| 選択方法             | `PROXY_BROWSER_CDP_URL` 未設定             | `PROXY_BROWSER_CDP_URL` を CDP/WS エンドポイントに設定                    |
| コスト               | 無課金（自前資源）                         | 従量/月額課金（小〜中規模なら無料枠〜数十ドル/月）                        |
| 運用                 | RAM・Chromium 更新・クラッシュ復帰を自前で | 資源・更新は外部任せ。API キー/シークレット管理とネットワーク依存が増える |
| stealth/アンチボット | 標準ヘッドレス（突破力は低い）             | 指紋偽装・CAPTCHA 解決等を備える製品あり                                  |
| egress IP（#73）     | **サーバー IP のまま（#73 未解決）**       | residential/クリーン IP を持つ製品なら **#73 にも有効**                   |
| レイテンシ           | ローカル起動分のみ                         | 外部往復が加わる                                                          |

**決定**: 既定は**自前 Chromium 同梱（コンテナ）**。自己完結・無課金で、コンテナ（VPS/クラウド）デプロイ前提に合致する。**egress IP（[#73](https://github.com/f8924919/web-proxy/issues/73)）やアンチボット突破が要件になったときのみ**、`PROXY_BROWSER_CDP_URL` でクリーン IP を持つ外部 CDP サービスへ切り替える（コード変更不要）。

> **内部への到達の遮断（CDP 接続）**: 外部ブラウザの通信は、本アプリの出口フィルタを通らない。中継したページは、**そのブラウザから見える内部のアドレスへ通信できる**（[仕様 §SSRF（不弱化）](spec/features/proxy.md#ssrf不弱化)）。CDP 対応のブラウザを自前で内部網に置く場合は、そのブラウザの網で、内部とクラウドのメタデータ（`169.254.169.254` など）への通信を必ず遮断する。許可していないポートへの通信も、転送と WebSocket では起きうるので、必要なら同じ網で制限する。

外部サービスは `connectOverCDP` 互換であれば差し替え可能。代表例（採用時に最新の料金・条件を要確認）:

| サービス                     | 接続               | 向き                                                              |
| ---------------------------- | ------------------ | ----------------------------------------------------------------- |
| Browserless                  | 直接 WS/CDP        | 最も素直に `connectOverCDP`。無料枠あり・資源offloadに手軽        |
| Browserbase                  | Sessions API → CDP | CAPTCHA 解決込み。セッション生成の一手間あり                      |
| Cloudflare Browser Rendering | CDP                | Workers 利用時に低レート                                          |
| Bright Data Scraping Browser | CDP                | **residential IP・指紋偽装・CAPTCHA**。#73 重視ならこれ。帯域課金 |

### 9.2 コンテナデプロイ（自前 Chromium）

Playwright は本番でブラウザ中継を使うため **devDependency → dependency へ昇格**済み。コンテナは Chromium と OS 依存を同梱する Playwright 公式イメージ（タグは `package-lock.json` が解決する `playwright` の版と一致させる）を用いる。リポジトリの `Dockerfile` を使う。

> **`playwright` を更新するときは、`Dockerfile` のタグも同じ PR で上げる（[#372](https://github.com/f8924919/web-proxy/issues/372)）。** Playwright は版ごとに決まったリビジョンの Chromium だけを探すため、ずれるとブラウザティアは起動に失敗し、ログに `[proxy/browser-fallback]` を出して通常の中継に戻る。応答は 200 のままなので、画面では気づけない。Dependabot の PR は npm 側しか上げず、`tests/dockerfile.test.ts` が CI で落ちる。その PR の枝でタグを直し、イメージをビルドして、`PROXY_BROWSER_MODE=on` で `[proxy/browser-fallback]` が出ないことを確かめる。イメージの Node の版も一緒に変わる（v1.66.1-noble は Node 26.15.1）。

```bash
docker build -t web-proxy .
docker run -p 3000:3000 \
  -e PROXY_BROWSER_MODE=allowlist \
  -e PROXY_BROWSER_HOSTS=example.com \
  web-proxy
```

- **本番想定値**: `PROXY_BROWSER_MAX_CONCURRENCY` は RAM に合わせて設定する（Chromium は 1 context あたり数百 MB 目安。既定 2 は小規模向け）。`PROXY_BROWSER_TIMEOUT_MS`（既定 15000）/ `PROXY_BROWSER_SETTLE_MS`（既定 1500）はターゲット特性に合わせ調整。context はリクエスト単位で確実に close し、ブラウザはプロセス内で再利用・切断時は自動再接続する（リーク防止）。
- 外部サービスを使う場合は Chromium 同梱が不要になるため、より軽量な Node イメージ + `PROXY_BROWSER_CDP_URL` でも運用できる（その場合 `npx playwright install` は不要）。
- **sandbox（自前 Chromium）**: Playwright 公式イメージはそのまま Chromium sandbox 込みで動作する想定。root 実行や権限制約のあるコンテナで起動に失敗する場合は、適切な seccomp/capabilities を付与するか、公式イメージ推奨の実行方法（非 root `pwuser` で実行）に従うこと。

### 9.3 シークレット（外部サービス利用時）

- `PROXY_BROWSER_CDP_URL` には API キー/トークンを**クエリやベーシック認証として URL に含める**形が多い（例: `wss://chrome.browserless.io?token=<KEY>`、Bright Data は `wss://<user>:<pass>@...`）。**シークレットとして注入**し、リポジトリにコミットしない（`.env.local` はコミット対象外、本番はオーケストレータのシークレット機構で渡す）。
- ログに URL 全体を出さない（トークン漏えい防止）。`browserFetch` はエラー時もエンドポイント全文を出力しない。
- `PROXY_BROWSER_PROXY_PASSWORD` も同様にシークレットとして注入する。

### 9.4 アンチボット対策（egress IP / stealth・#73）

> 仕様は [spec §アンチボット対策](spec/features/proxy.md#アンチボット対策egress-ip--stealth73)。**ヘッドレス化＝アンチボット突破ではない**。実用阻害の主因は **egress IP レピュテーション**（データセンター IP は Google 等の no-JS / bot 判定で支配的に弾かれる。#52 の調査結論）で、次いでヘッドレス検出。

#### egress IP（クリーン IP の通し方）

| 方式                        | 設定                                                | 向き・コスト                                                            |
| --------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------- |
| 自前ブラウザ + 上流プロキシ | `PROXY_BROWSER_PROXY_SERVER`（+ USERNAME/PASSWORD） | 自前 Chromium のまま residential / クリーン IP を通す。プロキシ課金のみ |
| 外部ブラウザサービス（CDP） | `PROXY_BROWSER_CDP_URL`（§9.1）                     | IP プール・stealth ごと外部へ委譲。Bright Data 等は residential IP 内蔵 |

- residential プロキシ例: Bright Data / Oxylabs / Smartproxy 等（帯域/IP 数課金）。データセンタープロキシは安価だが bot 判定で弾かれやすく、Google 等には residential が要る。
- 上流プロキシは `http://` / `https://` / `socks5://` を指定できる。認証は `http` / `https` だけで、`socks4://` は使えない。`https://` の上流の証明書は Node が検証するため、独自の CA を使う場合は `NODE_EXTRA_CA_CERTS` で渡す。
- **上流プロキシを足しても、内部への到達の遮断は強くならない。** 宛先の検査は本アプリの出口フィルタが行い、上流はホスト名を解決し直す。内部網に届く場所に上流を置く場合は、上流の側でも内部宛てを拒否する。
- どちらも**規約・法令順守はデプロイ運用者の責任**。対象サイトの利用規約、residential プロキシ事業者の利用規約・取得元 IP の正当性を確認すること。

#### stealth（ヘッドレス検出回避・組み込み軽量）

- 自前 `chromium.launch()` に `--disable-blink-features=AutomationControlled` を付与し、全 context へ `navigator.webdriver` を隠す init script を注入する（依存追加なし）。単純なヘッドレス判定を緩和するが、**網羅的な突破は保証しない**。
- 網羅的 stealth（playwright-extra/stealth 相当）は **導入しない**（egress IP が支配的で費用対効果が低い）。より強い stealth が要る場合は外部ブラウザサービス（実ブラウザ系・指紋偽装込み）に委ねる。

#### Google 検索での実測（未実施・キー入手後）

egress IP の質に依存するため、実測は residential IP を持つ外部サービス/プロキシのアカウント・キー入手後に行う。手順:

1. クリーン IP を設定（`PROXY_BROWSER_PROXY_SERVER`=residential プロキシ、または `PROXY_BROWSER_CDP_URL`=residential IP 内蔵サービス）。
2. `PROXY_BROWSER_MODE=allowlist` / `PROXY_BROWSER_HOSTS=google.com` でブラウザティアを有効化。
3. `npm run debug:browser -- 'https://www.google.com/search?q=test'` または proxy 経由で実アクセスし、`/sorry/`（reCAPTCHA）・enablejs ループに落ちずに結果が出るかを確認。
4. 結果（通る / 通らない・どの IP 種別で）を `docs/task/archive/73-*.md` か後続メモに記録する。

### 9.5 サブドメインによる origin 分離（#156）

`PROXY_ISOLATION_ORIGIN=https://proxy.example` で有効にする（[§5](#5-環境変数)）。次の前提がそろわないデプロイでは設定しない。

- **専用の親ドメイン**: 配下に、ほかのアプリを置かない。解錠後の認証 Cookie（値は `PROXY_AUTH_TOKEN` そのもの）が配下の全ホストへ送られ、中継した JS は親ドメインへ Cookie を書ける。分離なしで公開していたドメインも使わない（中継先が登録した Service Worker が利用者のブラウザに残っている）。
- **DNS**: `*.proxy.example` をプロキシへ向ける。利用者の入口は `https://home.proxy.example/`（これもワイルドカードに含まれる）。親ドメイン自体のレコードは要らない。
- **証明書**: `*.proxy.example` のワイルドカード証明書。割り当てはどれも 1 階層なので、これ 1 枚で足りる。
  - Let's Encrypt のワイルドカード証明書は DNS 認証（DNS-01）でだけ取れる。更新を自動化するには、DNS を書き換える API トークンがサーバーに要る。
  - Cloudflare のプロキシを通す場合、ブラウザに見せる証明書は Cloudflare が用意する。無料の Universal SSL の対象は `*.<登録ドメイン>` までなので、親ドメインには登録ドメインそのものを使う（`*.proxy.example.com` は対象外）。オリジン側にも証明書が要る。SSL/TLS モードは Full (strict) にし、Cloudflare Origin CA の証明書などを置く。Full でも動くが、オリジンの証明書を検証しない。
- **リバースプロキシ**: `Host` を書き換えずに渡す。nginx の `proxy_pass` は既定で書き換えるため、`proxy_set_header Host $http_host;` を必ず書く。書き換わると、正しいサブドメインへの転送が終わらない。

```nginx
server {
    listen 443 ssl;
    server_name *.proxy.example;
    ssl_certificate     /etc/nginx/certs/wildcard.pem;
    ssl_certificate_key /etc/nginx/certs/wildcard.key;
    location / {
        proxy_pass http://web-proxy:3000;
        proxy_set_header Host $http_host;
    }
}
```

- **前段の認証（Cloudflare Access など）**: 認証がホスト単位だと、初めてのサブドメインへ移るたびに割り込む。ワイルドカードを 1 つのアプリケーションとして設定する。
- **ブラウザ**: `Sec-Fetch-*` を送るもの（2023 年以降の主要ブラウザ）。送らないブラウザでも表示はできるが、ログインは保たれない。
- **切り替え**: 有効・無効を切り替えると、中継先のログインと、ブラウザに保存されたデータは引き継がれない。

手元で試すには、`PROXY_ISOLATION_ORIGIN=http://proxy.localhost:3000` で起動し、`http://home.proxy.localhost:3000/` を開く（Chromium は `*.localhost` を自分で `127.0.0.1` に解決する）。`npm run debug:browser` の `BASE_PATH` の再現（§8.3）は、割り当てサブドメインには働かない。

import { getHeapStatistics } from "node:v8";
import { parse, type HTMLElement } from "node-html-parser";
import { buildProxyPath } from "./proxyPath";
import { buildBrowsePath } from "./browsePath";
import { INJECTED_HELPERS_JS } from "./injectedHelpers";
import { homeUrl, type IsolationConfig } from "./isolation";

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

// 1 つの URL の長さの上限（文字。# の後ろは除く）。1 回の解析は途中で打ち切れず、長さの 2 乗の時間がかかる形が
// ある。これより長い URL は、要求しても、ヘッダーの大きさの上限（Node の既定で 16 KiB）で断られる。
const MAX_URL_CHARS = 16 * 1024;
// 長すぎる URL の代わりに書く値。ブラウザは何も取得しない。元の URL を残すと、中継先へ直接つながる。
const INVALID_URL = "about:invalid";

// http(s) の URL へ解決する。解決できない、または別のスキームなら null。長すぎれば INVALID_URL。
// 国際化ドメイン名などの変換は、長さの上限の中でも手間がかかるので、解析する前に断る。
function resolveHttp(href: string, base: string): string | null {
  if (isTooLong(href)) return INVALID_URL;
  if (hostCost(hostPart(withoutTabs(href))) > MAX_HOST_COST)
    throw new RewriteCostError();
  const url = parseUrl(href, base);
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  // 解決すると、基点の分と、% での符号化の分だけ長くなる。
  return sentLength(url.href) > MAX_URL_CHARS ? INVALID_URL : url.href;
}

// 解析できなければ null。URL.canParse は使わない（Node の版によって、正しい URL にも false を返す）。
// 例外は、不正な URL が多いページと CSS で遅くなるので、URL.parse の無い古い Node だけで使う。
function parseUrl(href: string, base: string): URL | null {
  if (typeof URL.parse === "function") return URL.parse(href, base);
  try {
    return new URL(href, base);
  } catch {
    return null;
  }
}

// タブと改行は、URL の解析で無視される。
function withoutTabs(href: string): string {
  return href.replace(/[\t\n\r]/g, "");
}

// パスを持たない URL（data: や javascript: の直後が / でないもの）か。長くても解析は遅くならず、
// 中継先へもつながらない。
function isOpaque(href: string): boolean {
  return /^[\0- ]*(?!(?:https?|wss?|ftp|file):)[a-z][a-z0-9+.-]*:(?!\/)/i.test(
    withoutTabs(href)
  );
}

// 要求で送られる部分の長さ。# の後ろは送られず、長くても解析は遅くならない。
function sentLength(url: string): number {
  const hash = url.indexOf("#");
  return hash < 0 ? url.length : hash;
}

function isTooLong(href: string): boolean {
  return sentLength(href) > MAX_URL_CHARS && !isOpaque(href);
}

// 1 ページの書き換えで増えてよい文字数。URL は中継先が決めるので、長さの合計に上限を設ける。
const MAX_GROWTH_CHARS = 16 * 1024 * 1024;
// CSS ファイルは応答を返すスレッドで書き換えるので、小さくする。
const MAX_CSS_GROWTH_CHARS = 1024 * 1024;
// 1 つの CSS ファイルで URL の解決に使ってよい手間（rewriteCss の spendCost の合計）。
const MAX_CSS_COST = 50_000_000;
// 1 つの URL のホストの変換に使ってよい手間（hostCost）。約 2,900 文字にあたる。
const MAX_HOST_COST = 50_000_000;

export class RewriteGrowthError extends Error {
  constructor() {
    super("rewritten output grew too much");
    this.name = "RewriteGrowthError";
  }
}

export class RewriteCostError extends Error {
  constructor() {
    super("too much work to rewrite URLs");
    this.name = "RewriteCostError";
  }
}

export class RewriteMemoryError extends Error {
  constructor() {
    super("not enough memory to rewrite HTML");
    this.name = "RewriteMemoryError";
  }
}

// withGrowthLimit の実行中だけ有限にする。つなげた後で数えると、つなげる時点の 1 回の大きな確保で
// メモリが尽きるため、URL を作るたびに減らす。
let growthLeft = Infinity;

function withGrowthLimit(max: number, rewrite: () => string): string {
  growthLeft = max;
  try {
    return rewrite();
  } finally {
    growthLeft = Infinity;
  }
}

// URL のホストになり得る部分（ユーザー情報を含む）。スキームか // の後ろから、次の区切りまで。
// URL の解析と同じく、\ を / とみなす。相対参照と、ホストを変換しない
// スキーム（javascript: など）なら空文字。
function hostPart(url: string): string {
  const host =
    /^[\0- ]*(?:(?:https?|wss?|ftp|file):[/\\]*|[/\\]{2,})([^/\\?#]*)/i.exec(
      url
    );
  return host ? host[1] : "";
}

// エスケープと、URL の解析で無視されるタブと改行は、1 つずつ取り除くので、重く数える。
function textCost(raw: string): number {
  return (/[\\\t\n\r]/.test(raw) ? 50 : 10) * raw.length;
}

// 変換の要るホスト（国際化ドメイン名、% を含むもの）と、ユーザー情報は、重く数える。
function hostCost(host: string): number {
  return /[^\0-\x7f]|[%@]|xn--/i.test(host)
    ? 100 * host.length + 6 * host.length ** 2
    : 0;
}

// .. で前に戻る URL の解析は、長さの 2 乗の時間がかかる。基点の後ろから戻る分も数える。
function dotCost(url: string, base: string): number {
  return !isOpaque(url) && /(?:\.|%2e){2}/i.test(url)
    ? (url.length * (url.length + base.length)) / 240
    : 0;
}

// CSS ファイルの 1 つの URL の解決にかかる手間の見積もり。長すぎる URL は解析しない。
function resolveCost(href: string, base: string): number {
  if (isTooLong(href)) return 0;
  const url = withoutTabs(href);
  return hostCost(hostPart(url)) + dotCost(url, base);
}

function spendGrowth(before: string, after: string): string {
  growthLeft -= after.length - before.length;
  if (growthLeft < 0) throw new RewriteGrowthError();
  return after;
}

function browseUrl(href: string, base: string): string {
  const resolved = resolveHttp(href, base);
  if (resolved === null) return href;
  if (resolved === INVALID_URL) return spendGrowth(href, INVALID_URL);
  // パス反映ナビ形式（/browse/<scheme>/<host>/<path>）。閲覧ページの location が
  // ターゲットを反映し、SPA が location を読んで再構築するリンクが proxy 専用
  // パラメータ（url=）で汚染されないようにする（#115）。
  // 仕様: docs/spec/features/proxy.md §ページ遷移のパス反映
  return spendGrowth(href, buildBrowsePath(resolved, BASE_PATH));
}

// <meta http-equiv="refresh"> の content（"<遅延>;url=<TARGET>"）内の url を
// browseUrl() で書き換える。url が無い純粋な遅延 refresh はそのまま返す。
// url= の前後空白・大文字小文字・クォート（' / "）を許容し、遅延部は保持する。
// 仕様: docs/spec/features/proxy.md §meta refresh の書き換え
export function rewriteMetaRefreshContent(
  content: string,
  base: string
): string {
  return content.replace(
    /(url\s*=\s*)(['"]?)([^'"]*)\2/i,
    (whole, prefix: string, quote: string, target: string) => {
      const trimmed = target.trim();
      if (!trimmed) return whole;
      const rewritten = browseUrl(trimmed, base);
      // browseUrl は http(s) に解決できない URL は素通しする。素通し時は無変更。
      if (rewritten === trimmed) return whole;
      return `${prefix}${quote}${rewritten}${quote}`;
    }
  );
}

// http(s) の取得を起こす URL か。ページ内参照（#id）は除く。
function isFetchedUrl(href: string, base: string): boolean {
  return !href.startsWith("#") && resolveHttp(href, base) !== null;
}

// ページの JS が後から値を埋めるひな形（{{x}} / ${x} / <%= x %>）。URL に変えると壊れる。
const TEMPLATE_PLACEHOLDER = /\{\{|\$\{|<%/;

function assetUrl(href: string, base: string): string {
  const resolved = resolveHttp(href, base);
  if (resolved === null) return href;
  if (resolved === INVALID_URL) return spendGrowth(href, INVALID_URL);
  // パス反映形式（/api/proxy/<scheme>/<host>/<path>）。ランタイム相対 import が
  // ブラウザ上で正しく解決されるようにする（#100）。
  // 仕様: docs/spec/features/proxy.md §プロキシ URL スキーム（パス反映）
  return spendGrowth(href, buildProxyPath(resolved, BASE_PATH));
}

// srcset 属性（`url [記述子]` のカンマ区切りリスト）の各候補の URL 部のみを
// assetUrl() で書き換え、記述子（1x / 2x / 640w 等）はそのまま保持して再結合する。
// WHATWG の srcset 解析に準じ、URL 部は空白以外の連続文字として取り出すため、
// data: URL 内のカンマでも誤分割しない。src だけ書き換えて srcset を放置すると
// ブラウザが srcset 側の未書き換え候補を採用してしまう（Next.js <Image> の
// /_next/image?url=… がプロキシ origin 直下へ解決され 400 になる等。#98）。
// 仕様: docs/spec/features/proxy.md §srcset の書き換え
export function rewriteSrcset(value: string, base: string): string {
  const isWs = (c: string) =>
    c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";
  const candidates: string[] = [];
  let pos = 0;
  const len = value.length;
  while (pos < len) {
    // 先頭の空白・カンマ（候補区切り）を読み飛ばす。
    while (pos < len && (isWs(value[pos]) || value[pos] === ",")) pos++;
    if (pos >= len) break;
    // URL 部: 空白以外の連続文字。
    const urlStart = pos;
    while (pos < len && !isWs(value[pos])) pos++;
    let url = value.slice(urlStart, pos);
    let descriptor = "";
    if (url.endsWith(",")) {
      // 末尾カンマは「記述子なし」の候補区切り。URL から外す。
      url = url.replace(/,+$/, "");
    } else {
      // URL 直後の空白を読み飛ばし、次のカンマまでを記述子として保持する。
      while (pos < len && isWs(value[pos])) pos++;
      const descStart = pos;
      while (pos < len && value[pos] !== ",") pos++;
      descriptor = value.slice(descStart, pos).trim();
      if (pos < len) pos++; // 候補区切りのカンマを消費する。
    }
    const rewritten = assetUrl(url, base);
    candidates.push(descriptor ? `${rewritten} ${descriptor}` : rewritten);
  }
  return candidates.join(", ");
}

// アドレスバーはビューポート上部へ常に固定する（position: fixed）。
// position: sticky はターゲットが `html, body { height:100% }` を指定すると包含ブロックが
// 1 ビューポート分に制限され、スクロールでバーが画面外へ消える（#108。ipleak.net 等）。
// fixed はコンテンツに重なるため、直後のスペーサー（#proxy-addressbar-spacer）の高さを
// バーの実レンダリング高へ同期し（初期 + resize / load）、重なりを防ぐ。
// 末尾 IIFE は高さ同期に加え自己修復（#201）を担う: App Router 等の全体 hydration サイトは
// SSR 出力に無い注入ノードを React のクライアント側再レンダリングが removeChild で物理削除する
// （note.com で実測）。注入時に取得したノード参照を保持し、documentElement の MutationObserver
// （childList+subtree。#124 バックストップと同型）で離脱を検知したら同一ノードを現在の body
// 先頭へ再挿入し、直後に高さを再同期する。同一ノード再挿入のため冪等（重複生成なし）で、
// 入力中の値も保持される。再挿入は「同 id の要素が不在のとき」だけ行い、多重実行時も安全。
// 仕様: docs/spec/screens/browse.md §コンテンツエリア / docs/arch/proxy.md §アドレスバー注入
// HTML テキスト/属性値コンテキストへ動的文字列を埋め込む際の出力エスケープ。
// & < > " ' を一括して実体参照へ変換する（& を最先頭に処理し二重実体化を防ぐ）。
// 仕様: docs/spec/screens/browse.md §アドレスバー / docs/arch/proxy.md §アドレスバー注入（#137・CWE-116）
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const ADDRESS_BAR_HTML = (currentUrl: string, home = `${BASE_PATH}/`) =>
  `
<div id="proxy-addressbar" style="position:fixed;top:0;left:0;right:0;z-index:99999;background:#1e1e2e;padding:6px 12px;display:flex;gap:8px;align-items:center;font-family:sans-serif;box-shadow:0 2px 4px rgba(0,0,0,.4)">
  <form onsubmit="(function(e){e.preventDefault();var v=e.target.querySelector('input').value;if(!v)return;window.location.href='${BASE_PATH}/browse?url='+encodeURIComponent(v.startsWith('http')?v:'https://'+v)})(event)" style="display:flex;flex:1;gap:8px">
    <input value="${escapeHtml(currentUrl)}" style="flex:1;padding:4px 10px;border:1px solid #555;border-radius:4px;background:#2a2a3e;color:#fff;font-size:14px" />
    <button type="submit" style="padding:4px 14px;background:#0070f3;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:14px">移動</button>
  </form>
  <a href="${home}" style="color:#aaa;font-size:13px;text-decoration:none">ホーム</a>
</div>
<div id="proxy-addressbar-spacer" style="height:44px"></div>
<script>(function(){var b=document.getElementById('proxy-addressbar'),s=document.getElementById('proxy-addressbar-spacer');if(!b||!s)return;function f(){s.style.height=b.offsetHeight+'px';}f();addEventListener('resize',f);addEventListener('load',f);try{new MutationObserver(function(){try{var d=document,y=d.body;if(!y)return;if(!d.getElementById('proxy-addressbar')){y.insertBefore(b,y.firstChild);y.insertBefore(s,b.nextSibling);f();}else if(!d.getElementById('proxy-addressbar-spacer')){b.parentNode&&b.parentNode.insertBefore(s,b.nextSibling);f();}}catch(e){}}).observe(document.documentElement||document,{childList:true,subtree:true});}catch(e){}})();</script>`.trim();

// url 未指定の GET /browse 用の案内ページ HTML（HTTP 200・自動遷移なし）。
// 以前はホーム（${BASE_PATH}/）へ 307 リダイレクトしていたが、リバースプロキシ
// （code-server のポート転送 /proxy/3000）配下では戻り先が末尾スラッシュ正規化で
// 404 になっていた。リダイレクトせず、アドレスバー（フォームは ${BASE_PATH}/browse?url=
// へ遷移＝正しく解決される経路）を含む 200 ページをその場で返して 404 を解消する。
// アドレスバー HTML は ADDRESS_BAR_HTML を再利用し重複させない。
// 仕様: docs/spec/features/proxy.md §url 未指定時の案内ページ（GET）（#74）
export function noUrlBrowseHtml(): string {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>URL を入力</title></head><body style="margin:0;background:#f5f5f5">
${ADDRESS_BAR_HTML("")}
<div style="padding:2rem;font-family:sans-serif;color:#333">
<p>閲覧する URL が指定されていません。上のアドレスバーに URL を入力して「移動」を押してください。</p>
</div>
</body></html>`;
}

// GET フォーム送信を横取りする注入スクリプト。
// 純粋ロジック（injectedHelpers.ts の buildGetFormDestination）を埋め込み、ブラウザでは
// 3 経路で捕捉する:
//  (A) document への submit イベント委任（capture）。動的フォーム・ネイティブ submit・
//      requestSubmit（submit イベントを発火する）を含めて捕捉する。横取り時は
//      preventDefault に加え stopImmediatePropagation を呼び、SPA（React 等）が
//      バブルの自前 submit ハンドラで実サイトへ後勝ち遷移するのを阻止する（#93。
//      クリック横取りと同方式）。
//  (B) HTMLFormElement.prototype.submit のオーバーライド。form.submit()（プログラム送信）は
//      submit イベントを発火しないため (A) で捕捉できない（例: Google 検索）。同じ
//      buildGetFormDestination を適用して振り向ける（#78）。
//  (C) document への keydown イベント委任（capture・Enter キー）。submit イベントも
//      form.submit() も介さず、自前の keydown ハンドラで location.href へ実サイト絶対 URL を
//      直接代入して遷移するサイト（例: www.yahoo.co.jp トップ検索）対策（#164）。location 系は
//      改変不能でフックできないため、Enter をサイトのハンドラより先に capture で奪い、フォーム内
//      input の暗黙送信相当のときだけ stopImmediatePropagation して同じ振り向けロジックで遷移する。
//      IME 変換中・修飾キー併用・textarea・送信を伴わない input 型・フォーム外 input は素通しする。
// 自前のアドレスバー（#proxy-addressbar 内のフォーム）は独自の onsubmit を持つため
// 全経路で横取り対象から除外する（横取りすると入力 URL が無視され得る）。
const GET_FORM_INTERCEPT_HTML =
  `<script>(function(){` +
  INJECTED_HELPERS_JS +
  `var build=H.buildGetFormDestination;` +
  `document.addEventListener('submit',function(e){` +
  `var f=e.target;if(!f||f.tagName!=='FORM')return;` +
  `if(f.closest&&f.closest('#proxy-addressbar'))return;` +
  `var fd;try{fd=new FormData(f,e.submitter)}catch(_){fd=new FormData(f)}` +
  `var dest=build(f.getAttribute('method')||'get',f.getAttribute('action')||'',location.href,Array.from(fd.entries()));` +
  `if(dest){e.preventDefault();e.stopImmediatePropagation();location.href=dest;}` +
  `},true);` +
  // (C) Enter キー押下（submit/form.submit() を介さず location.href 直接代入で遷移するサイト対策。#164）。
  `document.addEventListener('keydown',function(e){` +
  `if(e.key!=='Enter'||e.isComposing||e.keyCode===229)return;` +
  `if(e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;` +
  `var t=e.target;if(!t||t.tagName!=='INPUT')return;` +
  `var ty=(t.getAttribute('type')||'text').toLowerCase();` +
  `if(ty==='button'||ty==='submit'||ty==='reset'||ty==='checkbox'||ty==='radio'||ty==='file'||ty==='image')return;` +
  `var f=t.form||(t.closest&&t.closest('form'));if(!f)return;` +
  `if(f.closest&&f.closest('#proxy-addressbar'))return;` +
  `var fd;try{fd=new FormData(f)}catch(_){fd=null}` +
  `var dest=fd?build(f.getAttribute('method')||'get',f.getAttribute('action')||'',location.href,Array.from(fd.entries())):null;` +
  `if(dest){e.preventDefault();e.stopImmediatePropagation();location.href=dest;}` +
  `},true);` +
  // (B) form.submit()（プログラム送信）。submit イベントを出さないので prototype を上書きする。
  `var _s=HTMLFormElement.prototype.submit;` +
  `HTMLFormElement.prototype.submit=function(){` +
  `try{` +
  `if(!(this.closest&&this.closest('#proxy-addressbar'))){` +
  `var fd;try{fd=new FormData(this)}catch(_){fd=null}` +
  `var dest=fd?build(this.getAttribute('method')||'get',this.getAttribute('action')||'',location.href,Array.from(fd.entries())):null;` +
  `if(dest){location.href=dest;return;}` +
  `}` +
  `}catch(_){}` +
  `return _s.apply(this,arguments);` +
  `};` +
  `})()</script>`;

// <a> クリックによるナビゲーションを横取りする注入スクリプト。
// 純粋ロジック（injectedHelpers.ts の buildClickNavDestination）を埋め込み、document への
// click イベント委任（capture）で動的描画リンクも含めて捕捉する。capture は SPA（React 等）の
// onClick（バブル）より先に発火し、dest を得たら stopImmediatePropagation で SPA ルーターの
// クリック横取りを阻止して確実に proxy 経由フルナビゲーションにする。自前 UI（アドレスバー）・
// 修飾キー付き・中クリック・target="_blank" は素通しし、ブラウザ標準の挙動を尊重する。
const CLICK_NAV_INTERCEPT_HTML =
  `<script>(function(){` +
  INJECTED_HELPERS_JS +
  `var build=H.buildClickNavDestination;` +
  `var buildNavApiRedirect=H.buildNavApiRedirect;` +
  `document.addEventListener('click',function(e){` +
  `if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;` +
  `var a=e.target&&e.target.closest&&e.target.closest('a[href]');if(!a)return;` +
  `if(a.closest('#proxy-addressbar'))return;` +
  `var t=a.getAttribute('target');if(t&&t.toLowerCase()==='_blank')return;` +
  `var dest=build(a.getAttribute('href')||'',location.href);` +
  `if(dest){e.preventDefault();e.stopImmediatePropagation();location.href=dest;}` +
  `},true);` +
  // history.pushState / replaceState 上書き（#172）。SPA は history API で URL を書き換えるが、
  // これらは History.prototype のメソッドのため上書き可能（改変不能な location.* と異なる）。
  // 第 3 引数 url を click ナビと同一規則（build=buildClickNavDestination）でパス反映ナビ形式へ
  // 書き換えてから元実装へ委譲し、location が browse コンテキスト（ターゲット origin）を喪失して
  // 以降のルート相対 fetch/XHR/sendBeacon が素通し＝離脱するのを防ぐ。url 省略（null/undefined）・
  // # アンカー・非 http・復元不能は素通し。state/title はそのまま委譲しナビゲーションは発生させない。
  `var wrap=function(orig){return function(state,title,url){` +
  `if(url!=null){try{var dest=build(String(url),location.href);` +
  `if(dest){return orig.call(this,state,title,dest);}}catch(_){}}` +
  `return orig.apply(this,arguments);};};` +
  `if(window.history){` +
  `if(history.pushState){history.pushState=wrap(history.pushState);}` +
  `if(history.replaceState){history.replaceState=wrap(history.replaceState);}` +
  `}` +
  // Navigation API による離脱の復元（#172）。location.replace('/') 等の location.* 駆動遷移は
  // setter 自体がフック不能だが、結果生じる navigation は window.navigation の navigate イベントで
  // 捕捉できる。プログラム起因（!userInitiated）・同一オリジンで、プロキシ枠を外れる**別ページ**への
  // 遷移（buildNavApiRedirect が非 null かつ現在地と異なる）だけを reflect 形式へフルナビゲーションで
  // 振り向ける。補正先が現在地と同一の自己遷移（YouTube の replace('/') 等）は preventDefault しない。
  // preventDefault はサイト自身の e.intercept() ハンドラ（SPA の描画）も同時にキャンセルしてしまい
  // 表示を壊すため。自己遷移後にコンテキストを失っても、リクエストシムの pg() フォールバックが
  // ルート相対リクエストを正しく中継するため離脱しない。ユーザー操作由来は尊重し介入しない。
  `if(window.navigation&&navigation.addEventListener){` +
  `navigation.addEventListener('navigate',function(e){try{` +
  `if(e.userInitiated||e.hashChange||e.downloadRequest!=null||e.formData)return;` +
  `if(!e.canIntercept||!e.cancelable||!e.destination)return;` +
  `var dest=buildNavApiRedirect(e.destination.url,location.href);` +
  `if(dest&&dest!==location.pathname+location.search+location.hash){` +
  `e.preventDefault();location.href=dest;}` +
  `}catch(_){}});}` +
  `})()</script>`;

// 実行時リクエスト横取りシム（SW 非依存・#124）。window.fetch / XMLHttpRequest.prototype.open を
// 上書きし、リクエスト URL を SW と同一規則で /api/proxy へ振り向ける。SW は初回ロードで
// clients.claim() 確立前のサブリソース要求を横取りできないため、そのギャップを埋める。
// ページ内スクリプトより先に実行させるため <head> 最先頭へ注入する。
// 純粋ロジック（injectedHelpers.ts の buildRequestInterceptUrl など）を埋め込む。書き換え先
// （同一オリジンの /api/proxy）は SW が自前ルートと判定して素通しするため二重書き換えにならない。
// 仕様: docs/spec/features/proxy.md §実行時リクエスト横取りシム（SW 非依存・#124）
const REQUEST_INTERCEPT_HTML =
  `<script>(function(){` +
  `var bp=${JSON.stringify(BASE_PATH)};` +
  `var origin=location.origin;` +
  INJECTED_HELPERS_JS +
  `var extractBrowseTarget=H.extractBrowseTarget;` +
  `var fetchInputUrl=H.fetchInputUrl;` +
  `var build=H.buildRequestInterceptUrl;` +
  `var buildElementSrcRewrite=H.buildElementSrcRewrite;` +
  // browse コンテキスト喪失への耐性（#172）。SPA は location.replace('/') 等（location.* は
  // フック不能）や Navigation API で URL を proxy origin 直下へ書き換え、location が browse
  // コンテキスト（…/browse/<scheme>/<host>/…）を失うことがある。その状態で発行される
  // ルート相対 fetch/XHR/sendBeacon は build が対象 origin を復元できず素通し＝離脱する。
  // そこで注入時（location は閲覧ページ＝reflect 形式）の URL をキャッシュし、現 location が
  // コンテキストを失っていればキャッシュを基準ページとして用いる。pg() が build の pageUrl。
  `var initPage=location.href;` +
  `var pg=function(){try{return extractBrowseTarget(location.href)!=null?location.href:initPage;}catch(_){return location.href;}};` +
  // fetch 上書き（input は string / URL / Request を許容）。
  `var _fetch=window.fetch;` +
  `if(_fetch){window.fetch=function(input,init){try{` +
  `var url=fetchInputUrl(input);` +
  `if(url!=null){var dest=build(url,pg(),origin,bp);if(dest){` +
  `if(typeof input==='string'||(typeof URL!=='undefined'&&input instanceof URL)){return _fetch(dest,init);}` +
  `return _fetch(new Request(dest,input),init);` +
  `}}}catch(e){}return _fetch(input,init);};}` +
  // XMLHttpRequest.open 上書き（第 2 引数 url を書き換える）。
  `var _open=XMLHttpRequest.prototype.open;` +
  `XMLHttpRequest.prototype.open=function(method,url){try{` +
  `var dest=build(url,pg(),origin,bp);if(dest){arguments[1]=dest;}` +
  `}catch(e){}return _open.apply(this,arguments);};` +
  // navigator.sendBeacon 上書き（#168）。テレメトリ等の POST ping は fetch/XHR を
  // 経由しないため、ここで第 1 引数 url を書き換える。data（第 2 引数）はそのまま委譲し、
  // 戻り値（送信キュー投入可否の boolean）も元実装の結果を返す。navigator を this として呼ぶ。
  `var _sb=navigator.sendBeacon;` +
  `if(_sb){navigator.sendBeacon=function(url){try{` +
  `var dest=build(url,pg(),origin,bp);if(dest){arguments[0]=dest;}` +
  `}catch(e){}return _sb.apply(navigator,arguments);};}` +
  // 動的挿入要素の src 横取り（#174）。fetch/XHR/sendBeacon を経由しない要素のリソース読み込み
  // （<script>/<link>/メディア/<iframe>）を、代入・挿入の時点で buildElementSrcRewrite で
  // 中継 URL へ書き換える。挿入メソッド・プロパティ setter・setAttribute・MutationObserver を重ねる。
  // 元の setAttribute を保持（rwEl から再帰せず使うため・自身の上書きにも使う）。
  `var _setAttr=Element.prototype.setAttribute;` +
  // リソース属性を持つ要素タグ → 主属性のマップ。
  `var RES={SCRIPT:'src',IMG:'src',SOURCE:'src',VIDEO:'src',AUDIO:'src',LINK:'href',IFRAME:'src'};` +
  // 1 要素の src/href（＋ img/source の srcset）を書き換える。script / link は SRI 属性を除去（#188）。
  `var rwEl=function(el){try{if(!el||el.nodeType!==1)return;var tag=el.tagName;var attr=RES[tag];if(!attr)return;` +
  `var rel=tag==='LINK'?(el.getAttribute('rel')||''):'';` +
  `var v=el.getAttribute(attr);` +
  `if(v){var d=buildElementSrcRewrite(tag,attr,v,rel,pg(),origin,bp);if(d!=null&&d!==v){if(tag==='SCRIPT'||tag==='LINK'){el.removeAttribute('integrity');el.removeAttribute('crossorigin');}_setAttr.call(el,attr,d);}}` +
  `if(tag==='IMG'||tag==='SOURCE'){var ss=el.getAttribute('srcset');if(ss){var d2=buildElementSrcRewrite(tag,'srcset',ss,'',pg(),origin,bp);if(d2!=null&&d2!==ss){_setAttr.call(el,'srcset',d2);}}}` +
  `if(tag==='VIDEO'){var ps=el.getAttribute('poster');if(ps){var d3=buildElementSrcRewrite(tag,'poster',ps,'',pg(),origin,bp);if(d3!=null&&d3!==ps){_setAttr.call(el,'poster',d3);}}}` +
  `}catch(_){}};` +
  // ノード＋子孫（挿入サブツリー）をまとめて書き換える。
  `var rwTree=function(node){try{if(!node||node.nodeType!==1)return;rwEl(node);` +
  `if(node.querySelectorAll){var ns=node.querySelectorAll('script,img,source,video,audio,link,iframe');for(var i=0;i<ns.length;i++)rwEl(ns[i]);}}catch(_){}};` +
  // (1) 挿入メソッド: 挿入されるノードを委譲前に書き換える（<script> は挿入時フェッチ＝主経路）。
  `var hookIns=function(proto,name){var o=proto&&proto[name];if(!o)return;` +
  `proto[name]=function(){try{for(var i=0;i<arguments.length;i++)rwTree(arguments[i]);}catch(_){}return o.apply(this,arguments);};};` +
  `hookIns(Node.prototype,'appendChild');hookIns(Node.prototype,'insertBefore');hookIns(Node.prototype,'replaceChild');` +
  // insertAdjacentElement は第 1 引数が位置文字列だが、rwTree は要素ノード以外を無視するため
  // 他の挿入メソッドと同じフックで安全に処理できる（#180）。
  `if(typeof Element!=='undefined'){var insN=['append','prepend','before','after','replaceWith','insertAdjacentElement'];for(var k=0;k<insN.length;k++)hookIns(Element.prototype,insN[k]);}` +
  // (2) src/href/srcset/poster プロパティ setter: 接続済み要素への代入を代入時点で書き換える。
  `var hookProp=function(ctor,name){try{if(typeof ctor==='undefined'||!ctor)return;var p=ctor.prototype;var dsc=Object.getOwnPropertyDescriptor(p,name);if(!dsc||!dsc.set)return;` +
  `Object.defineProperty(p,name,{configurable:true,enumerable:dsc.enumerable,get:dsc.get,set:function(v){var nv=v;try{var tag=this.tagName;var rel=tag==='LINK'?(this.getAttribute('rel')||''):'';` +
  `var d=buildElementSrcRewrite(tag,name,String(v),rel,pg(),origin,bp);if(d!=null){if((tag==='SCRIPT'&&name==='src')||(tag==='LINK'&&name==='href')){this.removeAttribute('integrity');this.removeAttribute('crossorigin');}nv=d;}}catch(_){}return dsc.set.call(this,nv);}});}catch(_){}};` +
  `hookProp(window.HTMLScriptElement,'src');hookProp(window.HTMLImageElement,'src');hookProp(window.HTMLImageElement,'srcset');` +
  `hookProp(window.HTMLMediaElement,'src');hookProp(window.HTMLSourceElement,'src');hookProp(window.HTMLSourceElement,'srcset');` +
  `hookProp(window.HTMLLinkElement,'href');hookProp(window.HTMLIFrameElement,'src');hookProp(window.HTMLVideoElement,'poster');` +
  // (3) setAttribute: src/href/srcset/poster 属性の代入を書き換える。
  `Element.prototype.setAttribute=function(name,value){try{if(name==='src'||name==='href'||name==='srcset'||name==='poster'){` +
  `var tag=this.tagName;var rel=tag==='LINK'?(this.getAttribute('rel')||''):'';` +
  `var d=buildElementSrcRewrite(tag,name,String(value),rel,pg(),origin,bp);if(d!=null){arguments[1]=d;if((tag==='SCRIPT'&&name==='src')||(tag==='LINK'&&name==='href')){this.removeAttribute('integrity');this.removeAttribute('crossorigin');}}}}catch(_){}return _setAttr.apply(this,arguments);};` +
  // (4) パーサ挿入（insertAdjacentHTML・innerHTML/outerHTML setter）の事前書き換え（#180）。
  // 接続済みサブツリーへのパーサ挿入は解析時に書き換え前 URL のフェッチが始まるため、
  // MutationObserver の事後補正では SW ギャップ中に離脱する。HTML 文字列をフック前の
  // 元 innerHTML descriptor で inert な <template> に解析（解析時フェッチなし）→ rwEl で
  // サブツリーを書き換え → シリアライズして元実装へ委譲する。書き換えが無ければ元の
  // 文字列をそのまま返し、シリアライズのラウンドトリップ差異を持ち込まない。
  `var _ihDsc=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');` +
  `var rwHtml=function(html){try{if(typeof html!=='string'||html.indexOf('<')===-1||!_ihDsc||!_ihDsc.set||!_ihDsc.get)return html;` +
  `var t=document.createElement('template');_ihDsc.set.call(t,html);` +
  `var ns=t.content.querySelectorAll('script,img,source,video,audio,link,iframe');if(!ns.length)return html;` +
  `var s0=_ihDsc.get.call(t);for(var i=0;i<ns.length;i++)rwEl(ns[i]);` +
  `var s1=_ihDsc.get.call(t);return s1===s0?html:s1;}catch(_){return html;}};` +
  `var _iah=Element.prototype.insertAdjacentHTML;` +
  `if(_iah){Element.prototype.insertAdjacentHTML=function(pos,html){try{arguments[1]=rwHtml(html);}catch(_){}return _iah.apply(this,arguments);};}` +
  `var hookHtmlProp=function(name){try{var dsc=Object.getOwnPropertyDescriptor(Element.prototype,name);if(!dsc||!dsc.set)return;` +
  `Object.defineProperty(Element.prototype,name,{configurable:true,enumerable:dsc.enumerable,get:dsc.get,set:function(v){var nv=v;try{nv=rwHtml(v);}catch(_){nv=v;}return dsc.set.call(this,nv);}});}catch(_){}};` +
  `hookHtmlProp('innerHTML');hookHtmlProp('outerHTML');` +
  // (5) MutationObserver バックストップ: document.write 等の未フック経路を事後に書き換える（ベストエフォート）。
  `try{if(typeof MutationObserver!=='undefined'){var mo=new MutationObserver(function(muts){for(var i=0;i<muts.length;i++){var a=muts[i].addedNodes;for(var j=0;j<a.length;j++)rwTree(a[j]);}});` +
  `var startMO=function(){try{mo.observe(document.documentElement||document,{childList:true,subtree:true});}catch(_){}};` +
  `if(document.documentElement){startMO();}else{document.addEventListener('readystatechange',startMO);}}}catch(_){}` +
  `})()</script>`;

// 実行時リクエスト横取り Service Worker（public/sw.js）の登録スニペット。
// 登録スコープは ${BASE_PATH}/。SW 側は scope から BASE_PATH を導出する。
const SW_REGISTER_HTML =
  `<script>` +
  `if('serviceWorker' in navigator){` +
  `navigator.serviceWorker.register('${BASE_PATH}/sw.js',{scope:'${BASE_PATH}/'}).catch(function(){});` +
  `}` +
  `</script>`;

// document.domain ベースのドメインガードを無効化するシム。
// 一部サイト（例 Yahoo の yjsecure.js）は document.domain を正規表現で検査し、自オリジン外と
// 判定するとトップフレームを実サイトへリダイレクトする。プロキシ配下では document.domain が
// プロキシのホスト名になりガードが誤発火するため、Document.prototype.domain の getter を
// ターゲットのホスト名返却に上書きして無効化する（document.domain への代入は一部オリジンで
// 禁止され得るため getter 上書き方式を採る）。例外は握り潰す。
// ページ内スクリプトより先に実行させるため <head> 最先頭へ注入する。
// 仕様: docs/spec/features/proxy.md §document.domain ドメインガードの無効化
const DOMAIN_SHIM_HTML = (hostname: string) =>
  `<script>(function(){try{Object.defineProperty(Document.prototype,'domain',` +
  `{configurable:true,get:function(){return ${JSON.stringify(hostname)};},set:function(){}});` +
  `}catch(_){}})()</script>`;

// document.cookie へ代入する文字列から Domain 属性を除く純粋関数。注入スクリプトに toString() で
// 埋め込むため、外側の変数・関数を参照しない（最小化で名前が変わる。#387）。
export function stripCookieDomain(cookie: string): string {
  return cookie
    .split(";")
    .filter((part, i) => i === 0 || !/^\s*domain\s*(=|$)/i.test(part))
    .join(";");
}

// 分離モード（#156）で、ページの JS が書く Cookie をそのサブドメインだけのものにするシム。
// location.hostname から上位ドメインを求めて Domain に付けるスクリプト（解析タグなど）は、
// プロキシの親ドメインへ書くことになり、ほかの中継先の JS から document.cookie で読める。
// 仕様: docs/spec/features/proxy.md §サブドメインによる origin 分離（#156）
const COOKIE_DOMAIN_SHIM_HTML =
  `<script>(function(){try{var strip=${stripCookieDomain.toString()};` +
  `var d=Object.getOwnPropertyDescriptor(Document.prototype,'cookie');` +
  `if(d&&d.set){Object.defineProperty(Document.prototype,'cookie',{configurable:true,enumerable:d.enumerable,get:d.get,` +
  `set:function(v){return d.set.call(this,strip(String(v)));}});}}catch(_){}` +
  `try{var p=window.CookieStore&&CookieStore.prototype;['set','delete'].forEach(function(n){var o=p&&p[n];if(!o)return;` +
  `p[n]=function(a){if(a&&typeof a==='object'){var c=Object.assign({},a);delete c.domain;return o.call(this,c);}return o.apply(this,arguments);};});}catch(_){}` +
  `})()</script>`;

function targetHostname(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "";
  }
}

// スニペットを <head> 最先頭へ注入する。<head> が無ければ <html> 直後、
// それも無ければ文書先頭へフォールバックする。
function injectAtHeadStart(html: string, snippet: string): string {
  return (
    insertAfterTag(html, /<head/i, snippet) ??
    insertAfterTag(html, /<html/i, snippet) ??
    snippet + html
  );
}

// 最初に現れる開始タグの直後へ挿入する。タグが無ければ null。開始タグの先頭から ">" までを
// 1 つの正規表現で探すと、閉じないタグの数だけ末尾まで読み直すため、2 段に分けて探す。
// 最初のタグの後ろに ">" が無ければ、それより後ろのタグにも無い。
// replace() は使わない（最小化したコードやホスト名に含まれる $& などが、置換の記号になる）。
function insertAfterTag(
  html: string,
  tagStart: RegExp,
  snippet: string
): string | null {
  const start = html.search(tagStart);
  const end = start < 0 ? -1 : html.indexOf(">", start);
  if (end < 0) return null;
  return html.slice(0, end + 1) + snippet + html.slice(end + 1);
}

// 要素をまとめて取り除く。1 つずつの remove() は、そのたびに兄弟をすべて走査する。
function removeAll(elements: HTMLElement[]): void {
  const removed = new Set<unknown>(elements);
  for (const parent of new Set(elements.map((el) => el.parentNode))) {
    if (!parent) continue;
    parent.childNodes = parent.childNodes.filter((n) => !removed.has(n));
  }
}

interface UrlAttributeRule {
  names: string[];
  toProxy: (
    href: string,
    base: string,
    type: string,
    isolated: boolean
  ) => string;
  onlyType?: RegExp;
}

// <object> / <embed> の送り先。中身が HTML でも書き換えて返せるよう <iframe> と同じ /browse を
// 基本とし、画像と分かるものは <img> と同じ素材として中継する。/browse のままだと、分離モードでは
// 別サイトの画像をブラウザが CORP で拒み、通常モードでもループ検出が同じ画像の並びを止める。
// SVG は文書として開かれるため、分離モードでは素材に付く sandbox を避けて /browse にする。
function embeddedUrl(
  href: string,
  base: string,
  type: string,
  isolated: boolean
): string {
  const resolved = resolveHttp(href, base);
  if (resolved === null) return href;
  const kind = type
    ? /^image\/([\w.+-]+)/i.exec(type)?.[1]
    : /\.(png|apng|jpe?g|jfif|pjpe?g|pjp|gif|webp|avif|bmp|ico|svg)$/i.exec(
        new URL(resolved).pathname
      )?.[1];
  const asAsset = kind && !(isolated && /^svg/i.test(kind));
  return asAsset ? assetUrl(href, base) : browseUrl(href, base);
}

// 要素ごとの、読み込みを起こす属性（#391）。
// - object / embed: SW は object / embed の取得を横取りできない（仕様）ため、ここで書き換えないと 2 回目
//   以降の訪問でも実サイトへ直接取りに行く。
// - background: body と表の要素だけが画像として扱う。
const URL_ATTRIBUTES = new Map<string, UrlAttributeRule>([
  ["object", { names: ["data"], toProxy: embeddedUrl }],
  ["embed", { names: ["src"], toProxy: embeddedUrl }],
  ["input", { names: ["src"], toProxy: assetUrl, onlyType: /^image$/i }],
  ["image", { names: ["href", "xlink:href"], toProxy: assetUrl }],
  ...["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th"].map(
    (tag): [string, UrlAttributeRule] => [
      tag,
      { names: ["background"], toProxy: assetUrl },
    ]
  ),
]);

// isolation は分離モードの設定（無効なら null）。
function tagName(el: HTMLElement): string {
  return el.rawTagName.toLowerCase();
}

export function rewriteHtml(
  html: string,
  baseUrl: string,
  isolation: IsolationConfig | null = null
): string {
  return withGrowthLimit(MAX_GROWTH_CHARS, () => {
    // 解析した結果を手放してから、スクリプトを挟む（rewriteElements の中で続けない）。
    const rewritten = rewriteElements(html, baseUrl, isolation);
    return injectHelpers(rewritten, baseUrl, isolation);
  });
}

// 閉じタグの無い要素（<br> など）の綴りのうち、文書に現れるもの。パーサーは、すべて小文字か
// すべて大文字の綴りしか知らず、<Br> の後ろを子要素とみなして、出力で捨てる。
const VOID_TAGS =
  "area base br col embed hr img input link meta param source track wbr".split(
    " "
  );
const VOID_TAG_START = new RegExp(`<(${VOID_TAGS.join("|")})(?=[\\s/>])`, "gi");

function voidTagSpellings(html: string): string[] {
  const names = new Set(VOID_TAGS);
  for (const [, name] of html.matchAll(VOID_TAG_START)) names.add(name);
  return [...names];
}

// スレッドのメモリが上限に達したとき、小さな確保ならそのスレッドだけが終わるが、残りを大きく
// 超える 1 回の確保では、V8 がプロセスごと止める。大きな確保の前に、空きを確かめる。
function ensureHeap(bytes: number): void {
  const { heap_size_limit, used_heap_size } = getHeapStatistics();
  if (used_heap_size + bytes > heap_size_limit) throw new RewriteMemoryError();
}

function rewriteElements(
  html: string,
  baseUrl: string,
  isolation: IsolationConfig | null
): string {
  // 閉じないタグは、ブラウザと同じく文書の終わりまで続くものとして残す。既定では、閉じない
  // <body> などのタグが消えて、アドレスバーなどの注入先を失う。
  const root = parse(html, {
    parseNoneClosedTags: true,
    voidTag: { tags: voidTagSpellings(html) },
  });
  // 要素の一覧は 1 回だけ作る。querySelectorAll は、入れ子の深さの 2 乗の時間がかかる。
  const elements = root.getElementsByTagName("*");
  const withAttribute = (tag: string, name: string) =>
    elements.filter((el) => tagName(el) === tag && el.hasAttribute(name));

  // <base href> は相対 URL 解決の基点を変えるため最初に処理する（#135）。
  // 文書内の最初の <base href>（HTML 仕様上、有効なのは最初の 1 つ）を baseUrl で
  // 解決し、http(s) に解決できればそれを以降の全書き換えの実効解決基点とする。
  // そのうえで全 <base> から href を除去する。残すと取りこぼし属性・実行時生成の
  // 相対 URL がブラウザによって <base href> 基準で解決され、プロキシ枠を外れた
  // 実サイト直アクセスを誘発し得る（注入シムは location.href 基準で <base> を見ない）。
  // 仕様: docs/spec/features/proxy.md §<base href> の処理（枠外離脱防止・#135）
  let effectiveBase = baseUrl;
  const bases = withAttribute("base", "href");
  const firstBaseHref = bases[0]?.getAttribute("href");
  if (firstBaseHref) {
    const resolved = resolveHttp(firstBaseHref, baseUrl);
    // 長すぎる基点は、無いものとして扱う。
    if (resolved && resolved !== INVALID_URL) effectiveBase = resolved;
  }
  bases.forEach((el) => {
    el.removeAttribute("href");
  });

  withAttribute("a", "href").forEach((el) => {
    const href = el.getAttribute("href");
    if (href && !href.startsWith("#") && !href.startsWith("javascript:")) {
      el.setAttribute("href", browseUrl(href, effectiveBase));
    }
  });

  withAttribute("form", "action").forEach((el) => {
    const action = el.getAttribute("action");
    if (action) el.setAttribute("action", browseUrl(action, effectiveBase));
  });

  // <iframe src>: 埋め込みページもブラウズ画面で開く（<a href> と同じ browseUrl）。
  // 書き換えないと <base href> 除去後もブラウザが文書 URL 基準で実サイトへ解決し、
  // プロキシ枠を外れた埋め込みになる（#135）。
  withAttribute("iframe", "src").forEach((el) => {
    const src = el.getAttribute("src");
    if (src && !src.startsWith("#") && !src.startsWith("javascript:")) {
      el.setAttribute("src", browseUrl(src, effectiveBase));
    }
  });

  // <meta http-equiv="refresh" content="<遅延>;url=<TARGET>"> の url を /browse へ。
  // 書き換えないと url=/... のルート相対 refresh がプロキシ自身のオリジン直下へ
  // 解決され、閲覧ページから離脱する（例 Google の enablejs リトライ）。
  // 仕様: docs/spec/features/proxy.md §meta refresh の書き換え
  const removed: HTMLElement[] = [];
  withAttribute("meta", "http-equiv").forEach((el) => {
    const httpEquiv = (el.getAttribute("http-equiv") ?? "")
      .trim()
      .toLowerCase();
    // inline CSP（enforce）を除去する。残すと注入スクリプト（nonce 無し）や
    // /api/proxy へ書き換えた src が CSP でブロックされ得る。Report-Only は
    // 実際のブロックを行わずレポートのみのため残す。
    // 仕様: docs/spec/features/proxy.md §inline CSP（meta）の除去
    if (httpEquiv === "content-security-policy") {
      removed.push(el);
      return;
    }
    if (httpEquiv !== "refresh") return;
    const content = el.getAttribute("content");
    if (!content) return;
    const rewrittenContent = rewriteMetaRefreshContent(content, effectiveBase);
    if (rewrittenContent !== content)
      el.setAttribute("content", rewrittenContent);
  });

  // 静的アセットの src を /api/proxy へ。<source src> は <picture> だけでなく
  // <video>/<audio> 配下も同じセレクタでヒットし、直属の <video src>/<audio src> も
  // メディアの透過中継として書き換える（#135）。
  for (const tag of ["img", "source", "video", "audio"]) {
    withAttribute(tag, "src").forEach((el) => {
      const src = el.getAttribute("src");
      if (src) el.setAttribute("src", assetUrl(src, effectiveBase));
    });
  }

  // <video poster>: ポスター画像も /api/proxy へ。未書き換えだと初回ロードの SW ギャップ中に
  // 素の URL へ直接ロード＝プロキシ離脱する（プロトコル相対値では http/https の二重リクエスト
  // にもなる）（#183）。
  withAttribute("video", "poster").forEach((el) => {
    const poster = el.getAttribute("poster");
    if (poster) el.setAttribute("poster", assetUrl(poster, effectiveBase));
  });

  // <img> / <source> の srcset を書き換える。src だけ書き換えて srcset を放置すると
  // ブラウザが srcset 側の未書き換え候補を採用してしまう（#98）。
  for (const tag of ["img", "source"]) {
    withAttribute(tag, "srcset").forEach((el) => {
      const srcset = el.getAttribute("srcset");
      if (srcset)
        el.setAttribute("srcset", rewriteSrcset(srcset, effectiveBase));
    });
  }

  // <script src>: src を書き換えたうえで integrity / crossorigin を除去する。
  // 書換後は /api/proxy 経由の中継レスポンスとなり SRI ハッシュが元 URL と
  // 一致せずブロックされる。crossorigin も同一 origin 化で不整合・不要になる。
  // 仕様: docs/spec/features/proxy.md §サブリソース整合性（SRI）属性の除去
  withAttribute("script", "src").forEach((el) => {
    const src = el.getAttribute("src");
    if (src) el.setAttribute("src", assetUrl(src, effectiveBase));
    el.removeAttribute("integrity");
    el.removeAttribute("crossorigin");
  });

  // <link> の rel 別取り扱い（#189。Link ヘッダー #181 と対称）。書き換え系 rel は
  // href を /api/proxy 形式へ、接続ヒント系 rel は要素ごと削除（接続先はプロキシ自身に
  // なるためヒントとして意味を成さず、素の URL を残すと利用者のブラウザが対象ホストへ
  // 直接 DNS/TLS 接続を張る）。icon 系 / manifest はブラウザ UI が SW を経由せず直接
  // 取得するため、未書き換えだと対象ホストへの直接アクセス（IP 露出）になる。
  // 仕様: docs/spec/features/proxy.md §<link> の rel 別取り扱い（#189）
  const RESOURCE_LINK_RELS = new Set([
    "stylesheet",
    "preload",
    "modulepreload",
    "prefetch",
    "icon",
    "apple-touch-icon",
    "apple-touch-icon-precomposed",
    "mask-icon",
    "manifest",
  ]);
  const CONNECTION_LINK_RELS = new Set([
    "preconnect",
    "dns-prefetch",
    "compression-dictionary",
  ]);
  withAttribute("link", "href").forEach((el) => {
    const rels = (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    if (rels.some((r) => CONNECTION_LINK_RELS.has(r))) {
      removed.push(el);
      return;
    }
    if (!rels.some((r) => RESOURCE_LINK_RELS.has(r))) return;
    const href = el.getAttribute("href");
    if (href) el.setAttribute("href", assetUrl(href, effectiveBase));
    // script[src] と同様、書換後は中継レスポンス（CSS は rewriteCss で内容も変化）となり
    // SRI ハッシュが一致せずブロックされるため integrity / crossorigin を除去する（#188）。
    el.removeAttribute("integrity");
    el.removeAttribute("crossorigin");
  });
  removeAll(removed);

  // インライン <style> のテキストへ fetch した CSS と同一規則（rewriteCss）を適用する（#185）。
  // 未書き換えだと絶対 / プロトコル相対の url() が初回ロードの SW ギャップ中に素の URL へ
  // 直接ロード＝プロキシ離脱する。テキストノードの rawText を直接差し替え、CSS 中の
  // < 等を HTML として再解釈させない（CSSOM 動的操作は対象外）。
  elements
    .filter((el) => tagName(el) === "style")
    .forEach((el) => {
      const node = el.firstChild as { rawText?: string } | undefined;
      if (!node || typeof node.rawText !== "string" || !node.rawText) return;
      const rewrittenCss = rewriteCss(node.rawText, effectiveBase);
      if (rewrittenCss !== node.rawText) node.rawText = rewrittenCss;
    });

  // style 属性と、URL_ATTRIBUTES の属性（#391）。要素が多いページで属性の解析を繰り返さない
  // よう、1 回の走査にまとめ、"url" を含まない要素では style を読まない。
  elements.forEach((el) => {
    // setAttribute は & をエスケープしないので、クエリの &copy などが文字実体参照として
    // 読まれないよう先に直す。
    const set = (name: string, value: string) =>
      el.setAttribute(name, value.replace(/&/g, "&amp;"));
    const rule = URL_ATTRIBUTES.get(tagName(el));
    for (const name of rule?.names ?? []) {
      const value = el.getAttribute(name)?.trim();
      if (!rule || !value || TEMPLATE_PLACEHOLDER.test(value)) continue;
      if (!isFetchedUrl(value, effectiveBase)) continue;
      const type = el.getAttribute("type")?.trim() ?? "";
      if (rule.onlyType && !rule.onlyType.test(type)) continue;
      set(name, rule.toProxy(value, effectiveBase, type, isolation !== null));
    }
    if (!/url/i.test(el.rawAttrs)) return;
    const style = el.getAttribute("style");
    if (!style) return;
    const rewrittenStyle = rewriteCss(
      style,
      effectiveBase,
      TEMPLATE_PLACEHOLDER
    );
    if (rewrittenStyle !== style) set("style", rewrittenStyle);
  });

  // 属性は、エスケープでも長くなる。
  const attrs = elements.reduce((n, el) => n + el.rawAttrs.length, 0);
  if (attrs > html.length + MAX_GROWTH_CHARS) throw new RewriteGrowthError();
  // 出力の文字（最大 2 バイト）と、つなげる前の断片の一覧（1 要素に最大 3 つ）。一覧は伸びる
  // たびに写される。
  ensureHeap((html.length + attrs) * 2 + elements.length * 3 * 8 * 3);
  return root.toString();
}

function injectHelpers(
  rewritten: string,
  baseUrl: string,
  isolation: IsolationConfig | null
): string {
  const bar = ADDRESS_BAR_HTML(
    baseUrl,
    isolation ? homeUrl(isolation, `${BASE_PATH}/`) : undefined
  );
  const withBody =
    insertAfterTag(
      rewritten,
      /<body/i,
      bar +
        GET_FORM_INTERCEPT_HTML +
        CLICK_NAV_INTERCEPT_HTML +
        SW_REGISTER_HTML
    ) ?? rewritten;

  // <head> 最先頭へのシム注入（ページ内スクリプトより先に実行させる）。
  // 実行時リクエスト横取りシム（#124）は常に注入し、document.domain シム（#69）は
  // ターゲットのホスト名が判明する場合のみ注入する。
  const hostname = targetHostname(baseUrl);
  const headInjection =
    REQUEST_INTERCEPT_HTML +
    (isolation ? COOKIE_DOMAIN_SHIM_HTML : "") +
    (hostname ? DOMAIN_SHIM_HTML(hostname) : "");
  return injectAtHeadStart(withBody, headInjection);
}

// url( "…" ) / url( '…' ) / url( … )。中身は CSS のエスケープを含み得る。
// 信頼できない CSS に当てるため、同じ文字列を複数の選択肢で読めないようにする（読めると
// 閉じない url( で処理時間が指数的に増える）。16 進エスケープは、続く空白を含むときだけ別に扱う。
// また、1 文字ずつの選択の繰り返しにすると、数 MB の data: URL でスタックがあふれるため、
// エスケープ以外はまとめて読む。
const CSS_URL =
  /url\(\s*(?:"([^"\\\n]*(?:\\[^\n][^"\\\n]*)*)"|'([^'\\\n]*(?:\\[^\n][^'\\\n]*)*)'|((?:[^"'()\\\s]|\\[0-9a-f]{1,6}\s|\\[^\n])[^"'()\\\s]*(?:\\(?:[0-9a-f]{1,6}\s|[^\n])[^"'()\\\s]*)*))\s*\)/gi;

// CSS のエスケープ（\3a や \( など）を元の文字へ戻す。
function unescapeCss(value: string): string {
  return value.replace(
    /\\(?:([0-9a-f]{1,6})\s?|([^\n]))/gi,
    (_, hex: string | undefined, char: string) => {
      if (!hex) return char;
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "\ufffd";
    }
  );
}

// 中継する CSS ファイルの書き換え。増えすぎたら RewriteGrowthError、手間がかかりすぎたら
// RewriteCostError を投げる。
export function rewriteCssFile(css: string, baseUrl: string): string {
  let costLeft = MAX_CSS_COST;
  const spendCost = (cost: number) => {
    costLeft -= cost;
    if (costLeft < 0) throw new RewriteCostError();
  };
  return withGrowthLimit(MAX_CSS_GROWTH_CHARS, () =>
    rewriteCss(css, baseUrl, undefined, spendCost)
  );
}

// replace() は、一致をすべて集めてから関数を呼ぶ。途中で打ち切れるように、1 つずつ置き換える。
function replaceEach(
  text: string,
  pattern: RegExp,
  replacer: (match: RegExpExecArray) => string
): string {
  let out = "";
  let pos = 0;
  for (const match of text.matchAll(pattern)) {
    out += text.slice(pos, match.index) + replacer(match);
    pos = match.index + match[0].length;
  }
  return out + text.slice(pos);
}

// spendCost には、手間をかける前に、その見積もりを渡す（超えたら例外で打ち切るため）。
// skip に当たる url() は元の記述のまま残す（HTML の属性に書かれた JS のひな形など）。
export function rewriteCss(
  css: string,
  baseUrl: string,
  skip?: RegExp,
  spendCost?: (cost: number) => void
): string {
  // 解決のたびに基点も読み直される（1 つの参照で 2 回以上）ので、参照ごとに基点の分も数える。
  const perReference = spendCost
    ? 1000 + 3 * baseUrl.length + hostCost(hostPart(baseUrl))
    : 0;
  const urls = replaceEach(css, CSS_URL, ([whole, dq, sq, bare]) => {
    const raw = dq ?? sq ?? bare ?? "";
    spendCost?.(perReference);
    // data: は数 MB になり得るので、ほかの処理をする前に返す。
    if (/^\s*data:/i.test(raw) || skip?.test(raw)) return whole;
    spendCost?.(textCost(raw));
    const href = unescapeCss(raw).trim();
    // #id はページ内の SVG（塗り・フィルター等）への参照で、URL に変えると効かなくなる。
    spendCost?.(resolveCost(href, baseUrl));
    if (!href || !isFetchedUrl(href, baseUrl)) return whole;
    // クエリとフラグメントの \ は URL の正規化で残る。CSS の文字列を閉じ損ねないよう戻す。
    return `url("${assetUrl(href, baseUrl).replace(/["\\]/g, "\\$&")}")`;
  });
  return replaceEach(urls, /@import\s+(['"])([^'"]+)\1/g, ([, , href]) => {
    spendCost?.(perReference + textCost(href));
    spendCost?.(resolveCost(href, baseUrl));
    return `@import "${assetUrl(href, baseUrl)}"`;
  });
}

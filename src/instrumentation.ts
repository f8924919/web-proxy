// Next.js がサーバーの起動時に 1 回呼ぶ。
// 実装意図: docs/arch/proxy.md §クエリをそのまま渡す
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { keepRawUrl } = await import("@/lib/proxy/rawUrl");
    keepRawUrl();
  }
}

// 中継先の応答だけを差し替える（外部へ接続しない）。next start に --import で読み込ませる。
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? input));
  if (url.hostname !== process.env.STUB_UPSTREAM_HOST) {
    return original(input, init);
  }
  // /echo/… は、受けた URL とヘッダーをそのまま返す。
  if (url.pathname.startsWith("/echo/")) {
    return Response.json({
      url: typeof input === "string" ? input : url.href,
      headers: Object.fromEntries(new Headers(init?.headers)),
    });
  }
  // ?unit=<文字列>&kb=<大きさ> は、その文字列を繰り返した本文を返す。head はその前に、tail は後ろに置く。
  // head の中の LONG は、&long=<文字数> の長さにする。
  const unit = url.searchParams.get("unit");
  if (unit) {
    const size = Number(url.searchParams.get("kb")) * 1024;
    const head = (url.searchParams.get("head") ?? "").replace(
      "LONG",
      "p".repeat(Number(url.searchParams.get("long") ?? 0))
    );
    const tail = url.searchParams.get("tail") ?? "";
    return new Response(head + unit.repeat(size / unit.length) + tail, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
  return new Response(
    "<!DOCTYPE html><html><head><title>stub upstream</title></head>" +
      '<body><p>stub</p><form action="/search"><input name="q" value="x"></form></body></html>',
    { headers: { "content-type": "text/html; charset=utf-8" } }
  );
};

// 中継先の応答だけを差し替える（外部へ接続しない）。next start に --import で読み込ませる。
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? input));
  if (url.hostname !== process.env.STUB_UPSTREAM_HOST) {
    return original(input, init);
  }
  return new Response(
    "<!DOCTYPE html><html><head><title>stub upstream</title></head>" +
      '<body><p>stub</p><form action="/search"><input name="q" value="x"></form></body></html>',
    { headers: { "content-type": "text/html; charset=utf-8" } }
  );
};

// 仕様: docs/spec/features/proxy.md §認証 / 接続元許可制（任意・#148）

// /unlock が受け取る本文の上限（64 KiB）。要求ヘッダー全体の上限（Node の既定で 16 KiB）から、
// 戻り先の URL は長くても 16 KB ほどで、urlencoded で 3 倍に膨らんでも収まる。
export const MAX_FORM_BYTES = 64 * 1024;
// 読み取りの回数の上限。数バイトずつに刻んだ本文は、上限内の大きさでも 1 回ごとの処理で CPU を
// 使い、全体の応答を止める。通常のフォームは、TCP の小さい区切り（536 バイト）でも百数十回で届く。
const MAX_READS = 1024;

// 本文の大きさと刻み方を制限してフォームを読む。上限を超えたら、残りを読まずに "too-large" を返す。
// フォームとして解釈できなければ null。
// req.formData() は、認証していない相手の本文も全量メモリに載せるため使わない。
export async function readForm(
  req: Request,
  maxBytes: number = MAX_FORM_BYTES
): Promise<FormData | "too-large" | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return "too-large";
  if (!req.body) return null;

  const buffer = new Uint8Array(maxBytes);
  let total = 0;
  const reader = req.body.getReader();
  try {
    for (let reads = 0; ; reads++) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes || reads >= MAX_READS) {
        await reader.cancel();
        return "too-large";
      }
      buffer.set(value, total);
      total += value.byteLength;
    }
    return await new Response(buffer.subarray(0, total), {
      headers: { "content-type": req.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    return null;
  }
}

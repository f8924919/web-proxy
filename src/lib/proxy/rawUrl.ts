import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import type { NextRequest } from "next/server";

// 要求の URL を、届いた形のままルートへ渡すための内部ヘッダー。Next.js は、クエリを分解して組み立て
// 直した URL をルートに渡すため、UTF-8 でない値が壊れ、?flag が ?flag= になり、順序も変わる。
// 実装意図: docs/arch/proxy.md §クエリをそのまま渡す
export const RAW_URL_HEADER = "x-pxy-raw-url";

// Node が要求を受けた時点で、元の URL を写す。クライアントが同じ名前で送った値は、ここで上書きされる。
export function keepRawUrl(): void {
  subscribe("http.server.request.start", (message) => {
    const { request } = message as { request: IncomingMessage };
    request.headers[RAW_URL_HEADER] = request.url ?? "";
  });
}

// 要求のクエリ（? を含む。無ければ空文字）を、届いた形のまま返す。
export function requestSearch(req: NextRequest): string {
  const raw = req.headers.get(RAW_URL_HEADER);
  if (raw === null) return req.nextUrl.search;
  return /^[^?#]*(\?[^#]*)?/.exec(raw)?.[1] ?? "";
}

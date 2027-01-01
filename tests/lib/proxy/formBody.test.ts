/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §認証 / 接続元許可制（任意・#148）

import { MAX_FORM_BYTES, readForm } from "@/lib/proxy/formBody";

const URLENCODED = "application/x-www-form-urlencoded";

// chunks を順に流す本文。読まれた量と、途中で打ち切られたかを記録する。
function streamed(chunks: Iterable<Uint8Array>, headers = {}) {
  const seen = { bytes: 0, cancelled: false };
  const it = chunks[Symbol.iterator]();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const { done, value } = it.next();
        if (done) return controller.close();
        seen.bytes += value.byteLength;
        controller.enqueue(value);
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  const req = new Request("http://proxy.test/unlock", {
    method: "POST",
    headers: { "content-type": URLENCODED, ...headers },
    body,
    duplex: "half",
  } as RequestInit);
  return { req, seen };
}

const bytes = (text: string) => new TextEncoder().encode(text);
// ちょうど size バイトの "token=aaa…"
const formOf = (size: number) => bytes("token=".padEnd(size, "a"));

function* endless(size: number) {
  for (;;) yield new Uint8Array(size).fill(97);
}

describe("readForm", () => {
  test("終わらない本文は、上限を超えた時点で読むのをやめる", async () => {
    const { req, seen } = streamed(endless(16 * 1024));
    await expect(readForm(req)).resolves.toBe("too-large");
    expect(seen.bytes).toBeLessThanOrEqual(MAX_FORM_BYTES + 16 * 1024);
    expect(seen.cancelled).toBe(true);
  });

  test("Content-Length が上限を超えていれば、本文を読まない", async () => {
    const { req, seen } = streamed(endless(1024), {
      "content-length": String(MAX_FORM_BYTES + 1),
    });
    await expect(readForm(req)).resolves.toBe("too-large");
    expect(seen.bytes).toBe(0);
  });

  test("Content-Length が実際より小さくても、実際の大きさで止める", async () => {
    const { req } = streamed(endless(16 * 1024), { "content-length": "10" });
    await expect(readForm(req)).resolves.toBe("too-large");
  });

  test("上限ちょうどは読み、1 バイトでも超えたら断る", async () => {
    const exact = await readForm(streamed([formOf(MAX_FORM_BYTES)]).req);
    expect((exact as FormData).get("token")).toHaveLength(MAX_FORM_BYTES - 6);
    await expect(
      readForm(streamed([formOf(MAX_FORM_BYTES), bytes("a")]).req)
    ).resolves.toBe("too-large");
  });

  test("細かく刻んだ本文は、大きさが上限内でも 1024 回で読むのをやめる", async () => {
    const { req, seen } = streamed(endless(1));
    await expect(readForm(req)).resolves.toBe("too-large");
    expect(seen).toEqual({ bytes: 1025, cancelled: true });

    const pieces = Array.from(formOf(1024), (byte) => Uint8Array.of(byte));
    const form = (await readForm(streamed(pieces).req)) as FormData;
    expect(form.get("token")).toHaveLength(1024 - 6);
  });

  test("文字の途中で分かれた本文も、つないで読む", async () => {
    const all = bytes("token=あ&redirect=%2Fbrowse");
    const { req } = streamed([all.slice(0, 7), all.slice(7)]);
    const form = (await readForm(req)) as FormData;
    expect(form.get("token")).toBe("あ");
    expect(form.get("redirect")).toBe("/browse");
  });

  test("multipart も読む", async () => {
    const body = new FormData();
    body.set("token", "tok");
    const form = await readForm(
      new Request("http://proxy.test/unlock", { method: "POST", body })
    );
    expect((form as FormData).get("token")).toBe("tok");
  });

  test("本文なし、フォームでない本文、途中で切れた本文は null", async () => {
    const post = { method: "POST" };
    const url = "http://proxy.test/unlock";
    await expect(readForm(new Request(url, post))).resolves.toBeNull();
    await expect(
      readForm(new Request(url, { ...post, body: "token=tok" }))
    ).resolves.toBeNull();
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new Error("aborted"));
      },
    });
    await expect(
      readForm(
        new Request(url, {
          ...post,
          headers: { "content-type": URLENCODED },
          body: broken,
          duplex: "half",
        } as RequestInit)
      )
    ).resolves.toBeNull();
  });
});

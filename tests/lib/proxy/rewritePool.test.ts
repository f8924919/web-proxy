/** @jest-environment node */
// 仕様: docs/spec/features/proxy.md §HTML の処理時間とメモリの上限
// 実装意図: docs/arch/proxy.md §src/lib/proxy/rewritePool.ts
//
// スレッドの割り当て・打ち切り・作り直しを、手で応答を返す代役で確かめる。本物のスレッドは
// tests/artifact/rewrite-worker.test.mjs（ビルド後）で確かめる。

import {
  RewriteBusyError,
  RewriteLimitError,
  RewritePool,
  rewritePoolConfigFromEnv,
  type RewriteWorker,
} from "@/lib/proxy/rewritePool";
import type { RewriteReply, RewriteTask } from "@/lib/proxy/rewriteTask";

class FakeWorker implements RewriteWorker {
  tasks: RewriteTask[] = [];
  terminated = false;
  stopped = () => {};
  private listeners = new Map<string, (arg?: unknown) => void>();

  on(event: string, listener: unknown) {
    // 同じイベントへ二重に登録すると、1 つの応答で 2 件が終わったことになる。
    expect(this.listeners.has(event)).toBe(false);
    this.listeners.set(event, listener as () => void);
  }
  postMessage(task: RewriteTask) {
    this.tasks.push(task);
  }
  terminate() {
    this.terminated = true;
    return new Promise<void>((resolve) => (this.stopped = resolve));
  }
  unref() {}
  emit(event: string, arg?: unknown) {
    this.listeners.get(event)?.(arg);
  }
  reply(value: string) {
    this.emit("message", { ok: true, value } satisfies RewriteReply);
  }
}

const task = (html = "x"): RewriteTask => ({
  kind: "rewrite",
  html,
  baseUrl: "https://a.example/",
  isolation: null,
});

function setup(workers = 2, memoryMb = 1024) {
  const started: FakeWorker[] = [];
  const pool = new RewritePool(
    { workers, baseTimeoutMs: 1000, memoryMb },
    () => {
      started.push(new FakeWorker());
      return started[started.length - 1];
    }
  );
  // 結果を {value} か {error} で受け取り、未処理の拒否を残さない。
  const run = (ip = "unknown", html?: string) => {
    const result: { value?: unknown; error?: Error } = {};
    pool.run(task(html), ip).then(
      (value) => (result.value = value),
      (error) => (result.error = error)
    );
    return result;
  };
  return { started, run };
}

const flush = () => jest.advanceTimersByTimeAsync(0);

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("スレッドの割り当て", () => {
  test("上限の数まで起動し、残りは空いたスレッドで順に処理する", async () => {
    const { started, run } = setup(2);
    const results = [run(), run(), run(), run()];
    expect(started.map((w) => w.tasks.length)).toEqual([1, 1]);

    started[1].reply("2");
    await flush();
    expect(results[1].value).toBe("2");
    expect(started.map((w) => w.tasks.length)).toEqual([1, 2]);

    started[1].reply("3");
    started[1].reply("4");
    await flush();
    expect(results.map((r) => r.value)).toEqual([undefined, "2", "3", "4"]);
    expect(started).toHaveLength(2);
  });

  test("同じ IP は、スレッドを 1 つ残して使い、ほかの IP を待たせない", async () => {
    const { started, run } = setup(3);
    for (let i = 0; i < 5; i++) run("192.0.2.1");
    expect(started).toHaveLength(2);

    const other = run("192.0.2.2");
    expect(started).toHaveLength(3);
    started[2].reply("other");
    await flush();
    expect(other.value).toBe("other");
    // 空いても、同じ IP の続きは渡さない。
    expect(started[2].tasks).toHaveLength(1);

    started[0].reply("first");
    await flush();
    expect(started.map((w) => w.tasks.length)).toEqual([2, 1, 1]);
  });

  test("スレッドが 1 つの設定でも、IP の分かる要求を処理する", () => {
    const { started, run } = setup(1);
    run("192.0.2.1");
    expect(started[0].tasks).toHaveLength(1);
  });

  test("IP が分からない要求は、すべてのスレッドを使える", () => {
    const { started, run } = setup(2);
    run("unknown");
    run("unknown");
    expect(started).toHaveLength(2);
  });
});

describe("待ち行列", () => {
  test("32 件まで待たせ、超えた要求を断る", async () => {
    const { run } = setup(1);
    run();
    const waiting = Array.from({ length: 32 }, () => run());
    const rejected = run();
    await flush();
    expect(rejected.error).toBeInstanceOf(RewriteBusyError);
    expect(waiting.every((r) => r.error === undefined)).toBe(true);
  });

  test("1 つの IP で待ち行列を埋められない", async () => {
    const { run } = setup(1);
    run("192.0.2.1");
    const same = Array.from({ length: 17 }, () => run("192.0.2.1"));
    const other = run("192.0.2.2");
    await flush();
    expect(same.map((r) => r.error !== undefined)).toEqual([
      ...Array(16).fill(false),
      true,
    ]);
    expect(other.error).toBeUndefined();
  });

  test("待っている本文の合計が 32Mi 文字を超える要求を断る", async () => {
    const { run } = setup(1);
    const big = "x".repeat(16 * 1024 * 1024);
    run();
    const waiting = [run("unknown", big), run("unknown", big)];
    const rejected = run("unknown", "x");
    await flush();
    expect(waiting.every((r) => r.error === undefined)).toBe(true);
    expect(rejected.error).toBeInstanceOf(RewriteBusyError);
  });

  test("合計の上限より大きい本文も、ほかに待ちがなければ待てる", async () => {
    const { started, run } = setup(1);
    run();
    const big = run("unknown", "x".repeat(33 * 1024 * 1024));
    await flush();
    expect(big.error).toBeUndefined();
    started[0].reply("done");
    expect(started[0].tasks).toHaveLength(2);
  });

  test("10 秒待った要求を断り、後から処理しない", async () => {
    const { started, run } = setup(1);
    // 処理中の 1 件が先に打ち切られないよう、本文を大きくする。
    run("unknown", "x".repeat(12 * 1024 * 1024));
    const waiting = run();
    await jest.advanceTimersByTimeAsync(9_999);
    expect(waiting.error).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    expect(waiting.error).toBeInstanceOf(RewriteBusyError);
    started[0].reply("done");
    expect(started[0].tasks).toHaveLength(1);
  });
});

describe("打ち切りと作り直し", () => {
  test("上限の時間は、基本の値に 1024 文字ごとに 1ms を足したもの", async () => {
    const { started, run } = setup(1);
    const result = run("unknown", "x".repeat(500 * 1024));
    await jest.advanceTimersByTimeAsync(1_499);
    expect(result.error).toBeUndefined();
    expect(started[0].terminated).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(result.error).toBeInstanceOf(RewriteLimitError);
    expect(started[0].terminated).toBe(true);
  });

  test("上限の時間に、待っていた時間を含めない", async () => {
    const { started, run } = setup(1);
    run();
    const second = run();
    await jest.advanceTimersByTimeAsync(900);
    started[0].reply("first");
    await jest.advanceTimersByTimeAsync(900);
    expect(second.error).toBeUndefined();
  });

  test("処理を終えたスレッドは、後から打ち切られない", async () => {
    const { started, run } = setup(1);
    run();
    started[0].reply("done");
    await jest.advanceTimersByTimeAsync(60_000);
    expect(started[0].terminated).toBe(false);
  });

  test("打ち切ったスレッドが止まり終えてから、代わりを起動する", async () => {
    const { started, run } = setup(1);
    run();
    const next = run();
    await jest.advanceTimersByTimeAsync(1_000);
    // 止まる途中のスレッドへ、新しい要求を渡さない。
    run();
    expect(started).toHaveLength(1);
    expect(started[0].tasks).toHaveLength(1);
    // 打ち切った後に届いた古い結果を、次の要求に渡さない。
    started[0].reply("stale");
    started[0].stopped();
    await flush();
    expect(started).toHaveLength(2);
    started[1].reply("next");
    await flush();
    expect(next.value).toBe("next");
  });

  test.each([
    [
      "メモリの上限",
      Object.assign(new Error("oom"), { code: "ERR_WORKER_OUT_OF_MEMORY" }),
      RewriteLimitError,
    ],
    ["そのほかの異常", new Error("crash"), Error],
  ])(
    "%s で落ちたら、その要求だけを失敗にして作り直す",
    async (_label, error, expected) => {
      const { started, run } = setup(2);
      const [dead, alive] = [run(), run()];
      started[0].emit("error", error);
      started[0].emit("exit");
      started[0].stopped();
      await flush();
      expect(dead.error).toBeInstanceOf(expected);
      expect(dead.error instanceof RewriteLimitError).toBe(
        expected === RewriteLimitError
      );
      expect(alive.error).toBeUndefined();

      const next = run();
      expect(started).toHaveLength(3);
      started[2].reply("next");
      await flush();
      expect(next.value).toBe("next");
    }
  );

  test("エラーを出さずに終わったスレッドの要求も失敗にする", async () => {
    const { started, run } = setup(1);
    const result = run();
    started[0].emit("exit");
    await flush();
    expect(result.error).toBeInstanceOf(Error);
  });

  test("待機中に終わったスレッドへ、次の要求を渡さない", async () => {
    const { started, run } = setup(1);
    run();
    started[0].reply("done");
    started[0].emit("exit");
    started[0].stopped();
    await flush();
    run();
    expect(started).toHaveLength(2);
    expect(started[1].tasks).toHaveLength(1);
  });

  test("同じ IP の枠を、打ち切りの後に返す", async () => {
    const { started, run } = setup(2);
    run("192.0.2.1");
    run("192.0.2.1");
    await jest.advanceTimersByTimeAsync(1_000);
    started[0].stopped();
    await flush();
    expect(started).toHaveLength(2);
    expect(started[1].tasks).toHaveLength(1);
  });

  test("処理の中の例外は、スレッドを捨てずに失敗にする", async () => {
    const { started, run } = setup(1);
    const results = [run(), run(), run(), run()];
    started[0].emit("message", { ok: false, reason: "error", message: "deep" });
    started[0].emit("message", { ok: false, reason: "growth", message: "big" });
    started[0].emit("message", { ok: false, reason: "memory", message: "big" });
    started[0].reply("ok");
    await flush();
    expect(results[0].error).not.toBeInstanceOf(RewriteLimitError);
    expect(results[1].error).toBeInstanceOf(RewriteLimitError);
    expect(results[2].error).toBeInstanceOf(RewriteLimitError);
    expect(results[3].value).toBe("ok");
    expect(started).toHaveLength(1);
  });

  test("メモリの上限に対して大きすぎる本文は、スレッドに渡さない", async () => {
    const { started, run } = setup(1, 64);
    const max = 8 * 1024 * 1024;
    run("unknown", "x".repeat(max));
    const over = run("unknown", "x".repeat(max + 1));
    await flush();
    expect(over.error).toBeInstanceOf(RewriteLimitError);
    started[0].reply("done");
    expect(started[0].tasks).toHaveLength(1);
  });

  test("作り直しに失敗したら、待っていた要求を失敗にする", async () => {
    const first = new FakeWorker();
    const start = jest
      .fn<RewriteWorker, []>()
      .mockReturnValueOnce(first)
      .mockImplementation(() => {
        throw new Error("cannot start");
      });
    const pool = new RewritePool(
      { workers: 1, baseTimeoutMs: 1000, memoryMb: 64 },
      start
    );
    const settled = Promise.allSettled([
      pool.run(task(), "unknown"),
      pool.run(task(), "unknown"),
      pool.run(task(), "unknown"),
    ]);
    await jest.advanceTimersByTimeAsync(1_000);
    first.stopped();
    await flush();
    const reasons = (await settled).map((r) =>
      r.status === "rejected" ? (r.reason as Error).message : "resolved"
    );
    expect(reasons).toEqual([
      expect.stringContaining("limit"),
      "cannot start",
      "cannot start",
    ]);
  });
});

describe("rewritePoolConfigFromEnv", () => {
  const defaults = { workers: 2, baseTimeoutMs: 1000, memoryMb: 512 };

  test.each([undefined, "", "  ", "0", "-1", "1.5", "abc", "1e400"])(
    "%p は既定値にする",
    (raw) => {
      expect(
        rewritePoolConfigFromEnv({
          PROXY_REWRITE_WORKERS: raw,
          PROXY_REWRITE_TIMEOUT_MS: raw,
          PROXY_REWRITE_MEMORY_MB: raw,
        })
      ).toEqual(defaults);
    }
  );

  test("正の整数で変えられる", () => {
    expect(
      rewritePoolConfigFromEnv({
        PROXY_REWRITE_WORKERS: "3",
        PROXY_REWRITE_TIMEOUT_MS: " 2500 ",
        PROXY_REWRITE_MEMORY_MB: "1024",
      })
    ).toEqual({ workers: 3, baseTimeoutMs: 2500, memoryMb: 1024 });
  });

  test("小さすぎるメモリを、スレッドが動く大きさに上げる", () => {
    expect(rewritePoolConfigFromEnv({ PROXY_REWRITE_MEMORY_MB: "1" })).toEqual({
      ...defaults,
      memoryMb: 64,
    });
  });

  test("大きすぎる時間を、setTimeout が扱える値に抑える", () => {
    const { baseTimeoutMs } = rewritePoolConfigFromEnv({
      PROXY_REWRITE_TIMEOUT_MS: "99999999999",
    });
    expect(baseTimeoutMs + 1024 * 1024).toBeLessThan(2 ** 31);
  });
});

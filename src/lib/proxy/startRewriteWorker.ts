import { Worker } from "node:worker_threads";

// 別スレッドを起動する。ビルドは new Worker(new URL("…", import.meta.url)) の形を読み取って
// 入口を成果物に含めるので、引数を変数にしない。Jest はこの形を読み込めないため、このファイル
// だけを代役に差し替える（jest.config.ts）。
export function startRewriteWorker(memoryMb: number): Worker {
  return new Worker(new URL("./rewriteWorker.ts", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: memoryMb },
  });
}

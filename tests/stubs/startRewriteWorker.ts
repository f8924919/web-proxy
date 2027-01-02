// src/lib/proxy/startRewriteWorker.ts の代役（jest.config.ts）。スレッドを起動せず、同じ処理を
// 非同期に行う。上限による打ち切りは再現しない。
import type { RewriteWorker } from "@/lib/proxy/rewritePool";
import { runRewriteTask, type RewriteReply } from "@/lib/proxy/rewriteTask";

export function startRewriteWorker(): RewriteWorker {
  let onMessage: ((reply: RewriteReply) => void) | undefined;
  return {
    on(event: string, listener: unknown) {
      if (event === "message") onMessage = listener as typeof onMessage;
    },
    postMessage: (task) =>
      void Promise.resolve().then(() => onMessage?.(runRewriteTask(task))),
    terminate: async () => {},
    unref: () => {},
  };
}

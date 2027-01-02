import type { IsolationConfig } from "./isolation";
import { shouldPromoteToBrowser } from "./promotion";
import {
  rewriteHtml,
  RewriteCostError,
  RewriteGrowthError,
  RewriteMemoryError,
} from "./rewrite";

// 別スレッドで行う処理と、その結果の型。スレッドの入口（rewriteWorker.ts）と、単体テストの
// 代役（tests/stubs/）が、同じ runRewriteTask を呼ぶ。
// 仕様: docs/spec/features/proxy.md §HTML の処理時間とメモリの上限

export type RewriteTask =
  | {
      kind: "rewrite";
      html: string;
      baseUrl: string;
      isolation: IsolationConfig | null;
    }
  | { kind: "promote"; html: string; status: number; contentType: string };

export type RewriteFailure = "growth" | "memory" | "cost" | "error";

export type RewriteReply =
  | { ok: true; value: string | boolean }
  | { ok: false; reason: RewriteFailure; message: string };

function run(task: RewriteTask): string | boolean {
  return task.kind === "promote"
    ? shouldPromoteToBrowser(task.html, task.status, task.contentType)
    : rewriteHtml(task.html, task.baseUrl, task.isolation);
}

function reasonOf(err: unknown): RewriteFailure {
  if (err instanceof RewriteGrowthError) return "growth";
  if (err instanceof RewriteCostError) return "cost";
  return err instanceof RewriteMemoryError ? "memory" : "error";
}

// 例外は結果として返し、スレッドを使い続けられるようにする。
export function runRewriteTask(task: RewriteTask): RewriteReply {
  try {
    return { ok: true, value: run(task) };
  } catch (err) {
    return { ok: false, reason: reasonOf(err), message: String(err) };
  }
}

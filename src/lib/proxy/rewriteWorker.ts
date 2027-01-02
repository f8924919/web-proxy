import { parentPort } from "node:worker_threads";
import { runRewriteTask, type RewriteTask } from "./rewriteTask";

// 別スレッドの入口。1 件ずつ受け取り、結果を返す。
parentPort?.on("message", (task: RewriteTask) => {
  parentPort?.postMessage(runRewriteTask(task));
});

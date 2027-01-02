import { UNKNOWN_CLIENT_IP } from "./clientIp";
import type { IsolationConfig } from "./isolation";
import type { RewriteReply, RewriteTask } from "./rewriteTask";
import { startRewriteWorker } from "./startRewriteWorker";

// HTML の処理を、数を決めた別スレッドで行い、時間とメモリの上限で打ち切る。中継先の HTML は
// 信頼できず、処理の重さを入力の大きさだけでは抑えられない。
// 仕様: docs/spec/features/proxy.md §HTML の処理時間とメモリの上限
// 実装意図: docs/arch/proxy.md §src/lib/proxy/rewritePool.ts

// 1 件の処理が上限を超えた（応答は 502）。
export class RewriteLimitError extends Error {
  constructor(readonly limit: "time" | "memory" | "growth" | "cost") {
    super(`HTML processing exceeded the limit (${limit})`);
    this.name = "RewriteLimitError";
  }
}

// 待ち行列がいっぱいか、待ち時間が上限に達した（応答は 503）。
export class RewriteBusyError extends Error {
  constructor(readonly reason: "queue" | "wait") {
    super(`HTML processing is busy (${reason})`);
    this.name = "RewriteBusyError";
  }
}

export interface RewritePoolConfig {
  workers: number;
  baseTimeoutMs: number;
  memoryMb: number;
}

const DEFAULT_WORKERS = 2;
const DEFAULT_BASE_TIMEOUT_MS = 1000;
const DEFAULT_MEMORY_MB = 512;
// これより小さいと、スレッドが起動できずにプロセスごと落ちることがある。
const MIN_MEMORY_MB = 64;
// setTimeout は、これより大きい値を 1ms として扱う。本文の分を足しても超えないよう半分にする。
const MAX_BASE_TIMEOUT_MS = 2 ** 30;

const CHARS_PER_EXTRA_MS = 1024;
const MAX_WAITING = 32;
const MAX_WAITING_PER_IP = MAX_WAITING / 2;
// 1 文字を最大の 2 バイトとして数える。
const MAX_WAITING_CHARS = (64 * 1024 * 1024) / 2;
const MAX_WAIT_MS = 10_000;

function positiveIntFromEnv(raw: string | undefined, fallback: number): number {
  const n = Number(raw?.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

// 正の整数以外と未設定は既定値。
export function rewritePoolConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): RewritePoolConfig {
  return {
    workers: positiveIntFromEnv(env.PROXY_REWRITE_WORKERS, DEFAULT_WORKERS),
    baseTimeoutMs: Math.min(
      positiveIntFromEnv(env.PROXY_REWRITE_TIMEOUT_MS, DEFAULT_BASE_TIMEOUT_MS),
      MAX_BASE_TIMEOUT_MS
    ),
    memoryMb: Math.max(
      positiveIntFromEnv(env.PROXY_REWRITE_MEMORY_MB, DEFAULT_MEMORY_MB),
      MIN_MEMORY_MB
    ),
  };
}

// Worker のうち使う部分。単体テストでは代役を渡す。
export interface RewriteWorker {
  on(event: "message", listener: (reply: RewriteReply) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: () => void): unknown;
  postMessage(task: RewriteTask): void;
  terminate(): Promise<unknown>;
  unref(): void;
}

interface Job {
  task: RewriteTask;
  ip: string;
  resolve: (value: string | boolean) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

interface Slot {
  worker: RewriteWorker;
  job: Job | null;
  stopping: boolean;
}

export class RewritePool {
  // 起動中のスレッド。止めている途中のものも、終わるまで数に含める。
  private slots = new Set<Slot>();
  private waiting: Job[] = [];
  private runningPerIp = new Map<string, number>();

  constructor(
    private readonly config: RewritePoolConfig,
    private readonly start: (memoryMb: number) => RewriteWorker
  ) {}

  run(task: RewriteTask, ip: string): Promise<string | boolean> {
    return new Promise((resolve, reject) => {
      // スレッドが受け取る時点の 1 回の確保で上限を超えると、プロセスごと落ちる。本文の写しが
      // 4 つ（1 文字 2 バイト）入らない大きさは、渡さない。
      if (task.html.length * 2 * 4 > this.config.memoryMb * 1024 * 1024) {
        return reject(new RewriteLimitError("memory"));
      }
      const job: Job = { task, ip, resolve, reject };
      if (this.canRun(job) && this.dispatch(job)) return;
      if (!this.canWait(job)) return reject(new RewriteBusyError("queue"));
      job.timer = setTimeout(() => {
        this.waiting = this.waiting.filter((j) => j !== job);
        reject(new RewriteBusyError("wait"));
      }, MAX_WAIT_MS);
      this.waiting.push(job);
    });
  }

  // 1 つの IP にすべてのスレッドを使わせない。IP が分からないときは、全員が同じ値になり、
  // 1 件ずつしか処理できなくなるため制限しない。
  private canRun({ ip }: Job): boolean {
    if (ip === UNKNOWN_CLIENT_IP) return true;
    const max = Math.max(1, this.config.workers - 1);
    return (this.runningPerIp.get(ip) ?? 0) < max;
  }

  private canWait({ task, ip }: Job): boolean {
    // 1 件だけなら、本文の上限を大きくした設定でも待てるようにする。
    if (this.waiting.length === 0) return true;
    if (this.waiting.length >= MAX_WAITING) return false;
    const sameIp = this.waiting.filter((j) => j.ip === ip).length;
    if (ip !== UNKNOWN_CLIENT_IP && sameIp >= MAX_WAITING_PER_IP) return false;
    const chars = this.waiting.reduce((n, j) => n + j.task.html.length, 0);
    return chars + task.html.length <= MAX_WAITING_CHARS;
  }

  // 空いたスレッドへ、待っているものを先に来た順で渡す。
  private drain(): void {
    for (;;) {
      const job = this.waiting.find((j) => this.canRun(j));
      if (!job || !this.dispatch(job)) return;
      this.waiting = this.waiting.filter((j) => j !== job);
    }
  }

  // 空きが無ければ false。
  private dispatch(job: Job): boolean {
    let slot = [...this.slots].find((s) => !s.job && !s.stopping);
    if (!slot) {
      if (this.slots.size >= this.config.workers) return false;
      try {
        slot = this.open();
      } catch (err) {
        clearTimeout(job.timer);
        job.reject(err as Error);
        return true;
      }
    }
    const current = slot;
    clearTimeout(job.timer);
    current.job = job;
    this.runningPerIp.set(job.ip, (this.runningPerIp.get(job.ip) ?? 0) + 1);
    const { baseTimeoutMs } = this.config;
    job.timer = setTimeout(
      () => this.discard(current, new RewriteLimitError("time")),
      baseTimeoutMs + job.task.html.length / CHARS_PER_EXTRA_MS
    );
    current.worker.postMessage(job.task);
    return true;
  }

  private open(): Slot {
    const slot: Slot = {
      worker: this.start(this.config.memoryMb),
      job: null,
      stopping: false,
    };
    this.slots.add(slot);
    // 待機中のスレッドで、プロセスの終了を妨げない。
    slot.worker.unref();
    slot.worker.on("message", (reply) => {
      const job = this.finish(slot);
      if (!job) return;
      if (reply.ok) job.resolve(reply.value);
      else if (reply.reason === "error") job.reject(new Error(reply.message));
      else job.reject(new RewriteLimitError(reply.reason));
      this.drain();
    });
    slot.worker.on("error", (err: Error & { code?: string }) =>
      this.discard(
        slot,
        err.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? new RewriteLimitError("memory")
          : err
      )
    );
    slot.worker.on("exit", () =>
      this.discard(slot, new Error("rewrite worker exited"))
    );
    return slot;
  }

  // 処理中の仕事をスレッドから外して返す。
  private finish(slot: Slot): Job | null {
    const { job } = slot;
    if (!job) return null;
    slot.job = null;
    clearTimeout(job.timer);
    const running = (this.runningPerIp.get(job.ip) ?? 1) - 1;
    if (running > 0) this.runningPerIp.set(job.ip, running);
    else this.runningPerIp.delete(job.ip);
    return job;
  }

  // スレッドを捨てる。処理中なら、その要求だけを失敗にする。代わりのスレッドは、止まり終えてから
  // 次の要求で起動する（先に起動すると、同時に使うメモリが上限を超える）。
  private discard(slot: Slot, err: Error): void {
    if (slot.stopping) return;
    slot.stopping = true;
    this.finish(slot)?.reject(err);
    const stopped = () => {
      this.slots.delete(slot);
      this.drain();
    };
    slot.worker.terminate().then(stopped, stopped);
  }
}

// 中継の全経路が共有する。上限は、モジュールの読み込み時に環境変数から決める。
const pool = new RewritePool(rewritePoolConfigFromEnv(), startRewriteWorker);

// 別スレッドで rewriteHtml を行う。
export async function rewriteHtmlInWorker(
  html: string,
  baseUrl: string,
  isolation: IsolationConfig | null,
  ip: string
): Promise<string> {
  const task: RewriteTask = { kind: "rewrite", html, baseUrl, isolation };
  return (await pool.run(task, ip)) as string;
}

// 別スレッドで shouldPromoteToBrowser を行う。
export async function shouldPromoteInWorker(
  html: string,
  status: number,
  contentType: string,
  ip: string
): Promise<boolean> {
  const task: RewriteTask = { kind: "promote", html, status, contentType };
  return (await pool.run(task, ip)) as boolean;
}

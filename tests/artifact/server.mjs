// 本番ビルド（.next）を起動して要求を送る、tests/artifact の共通処理。
// 方針: docs/testing/policy.md §1.5
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// 公開アドレスを直接書き、名前解決を起こさない。応答は upstream-stub.mjs が返す。
export const UPSTREAM = "1.1.1.1";

// 古いビルドを見て通るのを防ぐ。
export function assertFreshBuild() {
  const buildId = `${ROOT}.next/BUILD_ID`;
  assert.ok(existsSync(buildId), "先に npm run build を実行する");
  const builtAt = statSync(buildId).mtimeMs;
  const newer = readdirSync(`${ROOT}src`, { recursive: true }).filter(
    (f) => statSync(`${ROOT}src/${f}`).mtimeMs > builtAt
  );
  assert.deepEqual(
    newer,
    [],
    "ビルドの後に変更されている。npm run build をやり直す"
  );
}

const children = [];

export async function startServer(env) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      new URL("./upstream-stub.mjs", import.meta.url).href,
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      "0",
    ],
    {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        PROXY_BROWSER_MODE: "off",
        STUB_UPSTREAM_HOST: UPSTREAM,
        // 手元の .env.local の値を使わせない（空でも、先に設定した側が優先される）。
        PROXY_AUTH_TOKEN: "",
        PROXY_ISOLATION_ORIGIN: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  children.push(child);
  return new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(
      () => reject(new Error(`起動しない:\n${log}`)),
      30_000
    );
    const onData = (chunk) => {
      log += chunk;
      const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(log)?.[1];
      if (!port || !log.includes("Ready")) return;
      clearTimeout(timer);
      resolve(Number(port));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`next start が終了した（${code}）:\n${log}`));
    });
  });
}

export function stopServers() {
  for (const child of children) child.kill();
}

// Host を指定するため、fetch ではなく http を使う。
export const get = (port, path, host, headers) =>
  request(port, path, host, headers);

export function request(port, path, host, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    http
      .request(
        {
          method,
          host: "127.0.0.1",
          port,
          path,
          headers: { host, ...headers },
          agent: false,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              location: res.headers.location,
              body,
            })
          );
        }
      )
      .on("error", reject)
      .end();
  });
}

/** @jest-environment node */
// 仕様: docs/setup.md §9.2 コンテナデプロイ（自前 Chromium）
//
// Playwright は版ごとに決まったリビジョンの Chromium だけを探す。Dockerfile のイメージの
// タグと npm の playwright がずれると、ブラウザティアは起動に失敗し、通常の中継に戻って
// 200 を返すため、動かしていても気づけない（#372）。Dependabot の npm の PR は
// Dockerfile を変えないので、その PR の CI をここで落として、ずれを知らせる。

import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("Dockerfile の Playwright イメージ（#372）", () => {
  test("タグの版が、package-lock.json が解決する playwright の版と一致する", () => {
    const tags = [
      ...read("Dockerfile").matchAll(
        /^FROM\s+mcr\.microsoft\.com\/playwright:v([^\s-]+)/gm
      ),
    ].map((m) => m[1]);
    const { packages } = JSON.parse(read("package-lock.json"));

    expect(tags).toEqual([packages["node_modules/playwright"].version]);
  });
});

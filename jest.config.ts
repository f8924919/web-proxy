import type { Config } from "jest";
import nextJest from "next/jest.js";

const createJestConfig = nextJest({ dir: "./" });

const config: Config = {
  coverageProvider: "v8",
  // 計測対象はロジック層（src/lib）のモジュール単位。純粋関数と外部 I/O が
  // 同居するモジュールも丸ごと含める（閾値は設けない。docs/testing/policy.md §5）
  collectCoverageFrom: ["src/lib/**/*.ts"],
  testEnvironment: "jsdom",
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],
  testMatch: ["<rootDir>/tests/**/*.test.ts", "<rootDir>/src/**/*.test.ts"],
  moduleNameMapper: {
    // Jest は import.meta.url を使う Worker の起動を読み込めない。同じ処理を、同じスレッドで
    // 行う代役に差し替える。本物は npm run test:build で確かめる。
    "/startRewriteWorker$": "<rootDir>/tests/stubs/startRewriteWorker.ts",
    "^@/(.*)$": "<rootDir>/src/$1",
  },
};

export default createJestConfig(config);

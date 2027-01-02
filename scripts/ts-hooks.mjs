// src/ の TypeScript を、Next.js のビルドを通さずに読み込む（@/ と、拡張子の無い import を解決する）。
// node --import で渡す。HTML を書き換える別スレッドにも引き継がれる。
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = new URL("../src/", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/server") return next("next/server.js", context);
    const target = specifier.replace(/^@\//, SRC);
    try {
      return next(target, context);
    } catch (err) {
      if (/^(\.|file:)/.test(target)) return next(`${target}.ts`, context);
      throw err;
    }
  },
  // Node の型の取り除きは、一部の構文（コンストラクター引数での宣言）に対応していない。
  load(url, context, next) {
    if (!url.startsWith(SRC)) return next(url, context);
    const { outputText } = ts.transpileModule(
      fs.readFileSync(fileURLToPath(url), "utf8"),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
        },
      }
    );
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

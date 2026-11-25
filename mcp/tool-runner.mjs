import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const proc = require("../lib/proc.js");

const file = process.argv[2];
const cwd = process.env.APO_CWD || process.cwd();

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let args = {};
  try {
    args = input.trim() ? JSON.parse(input) : {};
  } catch {
    throw new Error("argumentos inválidos (JSON)");
  }
  const mod = await import(pathToFileURL(file).href);
  const fn = mod.default;
  if (typeof fn !== "function") throw new Error("a ferramenta não exporta uma função default");
  const ctx = {
    cwd,
    path: (p) => resolve(cwd, p),
    read: (p) => readFileSync(resolve(cwd, p), "utf8"),
    write: (p, data) => writeFileSync(resolve(cwd, p), data),
    exists: (p) => existsSync(resolve(cwd, p)),
    list: (p) => readdirSync(resolve(cwd, p || ".")),
    join,
    exec: (command, list, opts) => proc.run(command, list || [], { cwd, timeoutMs: (opts && opts.timeoutMs) || 60000, input: opts && opts.input }),
  };
  const result = await fn(args, ctx);
  const out = typeof result === "string" ? result : JSON.stringify(result === undefined ? null : result, null, 2);
  process.stdout.write("\n@@APO_RESULT@@\n" + out);
}

main().then(
  () => process.exit(0),
  (e) => {
    process.stderr.write(String((e && e.stack) || e));
    process.exit(1);
  }
);

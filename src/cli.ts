#!/usr/bin/env node
/** 命令行骨架：后续提供本地诊断与维护入口。 */
import { createRequire } from "node:module";

const USAGE = `用法：dsh-compact-cat <命令>

命令：
  --help, -h      显示本帮助
  --version, -v   显示版本号

当前还没有其它可用命令。`;

function version(): string {
  try {
    const require = createRequire(import.meta.url);
    return (require("../package.json") as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const [command] = process.argv.slice(2);

if (command === undefined) {
  console.log(USAGE);
  process.exit(0);
}

if (command === "--help" || command === "-h") {
  console.log(USAGE);
  process.exit(0);
}

if (command === "--version" || command === "-v") {
  console.log(version());
  process.exit(0);
}

console.error(`未知命令：${command}\n\n${USAGE}`);
process.exit(1);

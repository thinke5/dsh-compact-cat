/**
 * 诊断写入通道：config 层只声明"我需要往诊断里写"，不依赖 host 的任何模块。
 *
 * 通道由入口（`src/host/entry.ts`）在激活时注入。这样 config 层保持零 host 依赖：
 * 早期让 `settings.ts` 直接 `import { writeTrace } from "../host/routes.js"`，
 * 把整个 routes 模块（webServer handler、围栏、installRoutes）拖进了 config 的打包产物，
 * 是真实的分层倒置，不只是体积问题。
 */
let sink: ((message: string) => void) | undefined;

/** 注入诊断通道，返回还原函数（测试用完必须还原，否则会污染并行用例）。 */
export function setConfigTrace(next: ((message: string) => void) | undefined): () => void {
  const previous = sink;
  sink = next;
  return () => {
    sink = previous;
  };
}

/** 往当前诊断通道写一条消息；通道未注入或写入失败都不影响主流程。 */
export function writeConfigTrace(message: string): void {
  try {
    sink?.(message);
  } catch {
    // 诊断写入失败不影响主流程。
  }
}

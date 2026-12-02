/**
 * token 估算。与宿主 token-meter 的固定启发式同一口径：每个 block 4 token 结构开销，
 * 文本按 4 字符折 1 token，每条消息另有 4 token 的角色开销。
 * 仅在没有 tokenMeter 时作兜底；有宿主计量时以 `measure` 的结果为准。
 */
const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;

export const ROLE_OVERHEAD = 4;

export function estimateText(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

export function estimateMessage(text: string): number {
  return text.length === 0 ? 0 : estimateText(text) + ROLE_OVERHEAD;
}

export function estimateToolCall(name: string, args: string): number {
  return (
    Math.ceil(name.length / CHARS_PER_TOKEN) +
    Math.ceil(args.length / CHARS_PER_TOKEN) +
    BLOCK_OVERHEAD
  );
}

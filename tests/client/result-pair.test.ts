import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { buildDetail } from "../../src/trajectory/detail.js";
import type { RawEvent } from "../../src/trajectory/events.js";

/**
 * 详情“结果”tab 与工具轨迹同构：同时给出原始结果与渲染结果，渲染结果在前。
 * 原始结果必须是进入上下文前的结构（结果内容块 / 参数对象），渲染结果是纯文本。
 */
const events: RawEvent[] = [
  {
    type: "tool/call",
    seq: 2,
    data: { callId: "call_1", name: "read", arguments: { file_path: "src/a.ts" } },
  },
  {
    type: "tool/result",
    seq: 3,
    data: {
      message: {
        role: "tool",
        source: { kind: "tool", callId: "call_1" },
        toolCallId: "call_1",
        content: [
          { type: "text", text: "第一行\n第二行" },
          { type: "image", source: { type: "base64", data: "AAAA" } },
        ],
      },
    },
  },
];

describe("结果 tab 的原始结果与渲染结果", () => {
  it("渲染结果是纯文本，原始结果保留内容块结构", () => {
    // 调用条目取的也是这份结果
    const view = buildDetail(events, 2);
    expect(view?.result).toBe("第一行\n第二行");
    const raw = JSON.parse(view?.resultRaw ?? "null") as { type: string }[];
    // 图片块在纯文本里消失，但原始结果里仍能看到它
    expect(raw.map((block) => block.type)).toEqual(["text", "image"]);
  });

  it("调用条目的结果是它自己的结果，没有文本块时回退到结构化数据", () => {
    const view = buildDetail(events, 2);
    expect(view?.result).toBe("第一行\n第二行");
    // 参数对象仍在参数里
    expect(view?.arguments).toContain('"file_path": "src/a.ts"');
  });

  it("结果被压缩时渲染结果仍是读回的原文", () => {
    const withReplace: RawEvent[] = [
      ...events,
      { type: "compaction/prune", seq: 9, data: { shadowedRange: { start: 3, end: 3 } } },
    ];
    // 遮蔽的是结果事件的 seq，所以看结果条目自己的详情
    const view = buildDetail(withReplace, 3);
    expect(view?.shadowed).toBe("第一行\n第二行");
    expect(view?.result).toBe("第一行\n第二行");
    expect(view?.resultRaw).toContain('"type": "image"');
  });

  it("视图先渲染结果、后渲染原始结果", () => {
    const source = readFileSync(
      new URL("../../src/client/TrajectoryView.tsx", import.meta.url),
      "utf8",
    );
    const pair = source.slice(source.indexOf("function ResultPair"));
    const renderedAt = pair.indexOf('data-part="rendered"');
    const rawAt = pair.indexOf('data-part="raw"');
    expect(renderedAt).toBeGreaterThan(-1);
    expect(rawAt).toBeGreaterThan(renderedAt);
    // 两栏都按纯文本渲染，不注入 HTML
    expect(pair).not.toContain("dangerouslySetInnerHTML");
  });
});

/**
 * 调用条目的 seq 是 `tool/call`：它自己没有结果，结果在同 callId 的 `tool/result` 上。
 * 早期直接按 seq 取事件，导致渲染结果退化成调用 JSON（截图里 bash 条目就是这样）。
 */
const callEvents: RawEvent[] = [
  {
    type: "tool/call",
    seq: 10,
    data: { callId: "call_a", name: "bash", arguments: '{"command":"ls"}' },
  },
  {
    type: "tool/call",
    seq: 11,
    data: { callId: "call_b", name: "bash", arguments: '{"command":"pwd"}' },
  },
  {
    type: "tool/result",
    seq: 12,
    data: {
      message: {
        role: "tool",
        toolCallId: "call_a",
        source: { kind: "tool", callId: "call_a" },
        content: [{ type: "text", text: "AGENTS.md\nlib\nsrc" }],
      },
    },
  },
  {
    type: "tool/result",
    seq: 13,
    data: {
      message: { role: "tool", toolCallId: "call_b", content: [{ type: "text", text: "/repo" }] },
    },
  },
];

describe("调用条目的结果按 callId 取", () => {
  it("渲染结果是该调用自己的结果，不是调用 JSON", () => {
    const view = buildDetail(callEvents, 10);
    expect(view?.result).toBe("AGENTS.md\nlib\nsrc");
    expect(view?.result).not.toContain("callId");
    expect(JSON.parse(view?.resultRaw ?? "null")).toEqual([
      { type: "text", text: "AGENTS.md\nlib\nsrc" },
    ]);
  });

  it("每个调用只拿自己的结果", () => {
    expect(buildDetail(callEvents, 11)?.result).toBe("/repo");
  });

  it("还没有结果时显示无结果，不拿调用 JSON 顶替", () => {
    const pending: RawEvent[] = callEvents.slice(0, 2);
    const view = buildDetail(pending, 10);
    expect(view?.result).toBeUndefined();
    expect(view?.resultRaw).toBeUndefined();
    // 参数仍可在“参数”标签页看到
    expect(view?.arguments).toBe('{"command":"ls"}');
  });

  it("原始 JSON 同时给出调用与结果", () => {
    const raw = JSON.parse(buildDetail(callEvents, 10)?.raw ?? "null") as {
      call: { seq: number };
      result: { seq: number };
    };
    expect(raw.call.seq).toBe(10);
    expect(raw.result.seq).toBe(12);
  });

  it("结果条目自己的详情不受影响", () => {
    const view = buildDetail(callEvents, 12);
    expect(view?.result).toBe("AGENTS.md\nlib\nsrc");
    expect(view?.raw).toContain('"type": "tool/result"');
  });
});

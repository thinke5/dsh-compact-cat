/**
 * `pathWrittenAfter`：同一路径之后有没有**成功**写入（`read/stale` 的判据）。
 *
 * 三类必须同时成立：
 * 1. 工具在白名单里（`WRITE_TOOLS`）；
 * 2. 那条调用成功（失败/无结果都不算）；
 * 3. 路径逐字符相等（不归一化）。
 *
 * 反向案例比正向更重要：失败的写入没改文件，拿它当"已更新"会让模型丢掉唯一的旧版本。
 */
import { describe, expect, it } from "vite-plus/test";
import {
  WRITE_TOOLS,
  buildPathWriteIndex,
  isWriteTool,
  writePathOf,
  type WriteScanEvent,
} from "../../src/policy/write-index.js";

const BIG = "x".repeat(4000);

function call(seq: number, name: string, args: unknown): WriteScanEvent {
  return {
    type: "tool/call",
    seq,
    data: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  };
}

function result(seq: number, callSeq: number, over: Record<string, unknown> = {}): WriteScanEvent {
  return {
    type: "tool/result",
    seq,
    data: {
      message: { role: "tool", content: [{ type: "text", text: "ok" }], ...over },
    },
    surfaceOp: "append",
    sourceEventSeqs: [callSeq],
  };
}

describe("写入工具名录", () => {
  it("覆盖宿主实际提供的写文件工具", () => {
    // 名录来自宿主实测：dsh-tool-fs 的 write/edit/apply_patch、
    // dsh-tool-str-replace-editor 的 str_replace_editor。
    for (const name of ["write", "edit", "apply_patch", "str_replace_editor"]) {
      expect(isWriteTool(name), name).toBe(true);
    }
  });

  it("读取与搜索工具不在名录里", () => {
    for (const name of ["read", "read_image", "grep", "glob", "bash"]) {
      expect(isWriteTool(name), name).toBe(false);
    }
  });

  it("名录是白名单而不是黑名单（未知名一律不算写入）", () => {
    expect(isWriteTool("some_future_tool")).toBe(false);
    expect(WRITE_TOOLS.length).toBeGreaterThan(0);
  });
});

describe("写入路径提取", () => {
  it("取 file_path / path", () => {
    expect(writePathOf({ file_path: "src/a.ts" })).toBe("src/a.ts");
    expect(writePathOf({ path: "src/b.ts" })).toBe("src/b.ts");
    expect(writePathOf('{"file_path":"src/c.ts"}')).toBe("src/c.ts");
  });

  it("没有路径或参数畸形时为 undefined", () => {
    expect(writePathOf({ command: "ls" })).toBeUndefined();
    expect(writePathOf("不是 JSON")).toBeUndefined();
    expect(writePathOf(undefined)).toBeUndefined();
    expect(writePathOf({ file_path: "" })).toBeUndefined();
  });
});

describe("pathWrittenAfter", () => {
  /** 读 seq 10 → 写 seq 20 → 结果 seq 21。 */
  function session(over: { failWrite?: boolean; noResult?: boolean } = {}): WriteScanEvent[] {
    const events: WriteScanEvent[] = [call(20, "edit", { file_path: "src/a.ts" })];
    if (over.noResult !== true) {
      events.push(
        result(21, 20, over.failWrite === true ? { isError: true, content: [{ type: "text", text: "boom" }] } : {}),
      );
    }
    return events;
  }

  it("之后有成功写入 ⇒ true", () => {
    const after = buildPathWriteIndex(session());
    expect(after("src/a.ts", 10)).toBe(true);
  });

  it("写入发生在读取之前 ⇒ false（严格大于）", () => {
    const after = buildPathWriteIndex(session());
    expect(after("src/a.ts", 20)).toBe(false);
    expect(after("src/a.ts", 30)).toBe(false);
  });

  it("**失败的写入不算**：没改文件，拿它当已更新会丢旧版本", () => {
    const after = buildPathWriteIndex(session({ failWrite: true }));
    expect(after("src/a.ts", 10)).toBe(false);
  });

  it("**没有结果的写入不算**（还在飞或被中断）", () => {
    const after = buildPathWriteIndex(session({ noResult: true }));
    expect(after("src/a.ts", 10)).toBe(false);
  });

  it("不同路径互不相干（不归一化：a/./b 与 a/b 是两份）", () => {
    const events: WriteScanEvent[] = [call(20, "edit", { file_path: "a/./b" }), result(21, 20)];
    const after = buildPathWriteIndex(events);
    expect(after("a/./b", 10)).toBe(true);
    expect(after("a/b", 10)).toBe(false);
  });

  it("读取类工具不算写入", () => {
    const events: WriteScanEvent[] = [call(20, "read", { file_path: "src/a.ts" }), result(21, 20)];
    const after = buildPathWriteIndex(events);
    expect(after("src/a.ts", 10)).toBe(false);
  });

  it("多次写入取「之后有没有任何一次」", () => {
    const events: WriteScanEvent[] = [
      call(20, "write", { path: "src/a.ts" }),
      result(21, 20, { isError: true, content: [{ type: "text", text: "boom" }] }),
      call(30, "write", { path: "src/a.ts" }),
      result(31, 30),
    ];
    const after = buildPathWriteIndex(events);
    // 20 失败、30 成功：seq 25 之后有成功写入（30），seq 15 之后也有。
    expect(after("src/a.ts", 15)).toBe(true);
    expect(after("src/a.ts", 25)).toBe(true);
    expect(after("src/a.ts", 35)).toBe(false);
  });

  it("大输出不参与判定（只看成功与否，不看大小）", () => {
    const events: WriteScanEvent[] = [
      call(20, "write", { path: "src/a.ts" }),
      result(21, 20, { content: [{ type: "text", text: BIG }] }),
    ];
    expect(buildPathWriteIndex(events)("src/a.ts", 10)).toBe(true);
  });
});

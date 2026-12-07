/**
 * 原文读取通道：按句柄 / targetSeq 取回并校验哈希。
 */
import { describe, expect, it } from "vite-plus/test";
import { HASH_VERSION, hashContent, makeHandle } from "../../src/ledger/hash.js";
import type { CompactionRecord } from "../../src/ledger/record.js";
import {
  contentOfEvent,
  recallByHandle,
  recallByTargetSeq,
  type RecordLookup,
} from "../../src/ledger/recall.js";

const CONTENT = [{ type: "text", text: "原文内容" }];

function event(content: unknown): unknown {
  return { type: "tool/result", seq: 42, data: { message: { role: "tool", content } } };
}

async function record(over: Partial<CompactionRecord> = {}): Promise<CompactionRecord> {
  return {
    id: "id-1",
    handle: makeHandle("session-a", 42),
    sessionId: "session-a",
    targetSeq: 42,
    replaceSeq: 100,
    policy: { id: "bash/placeholder", version: 1 },
    action: "placeholder",
    originalHash: await hashContent(CONTENT),
    hashVersion: HASH_VERSION,
    originalTokens: 5000,
    replacedTokens: 200,
    turn: 3,
    generation: 7,
    state: "applied",
    at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function lookupOf(records: CompactionRecord[]): RecordLookup {
  return {
    byHandle: (handle) => records.find((r) => r.handle === handle),
    byTargetSeq: (seq) => records.find((r) => r.targetSeq === seq),
  };
}

describe("contentOfEvent", () => {
  it("取出 message.content", () => {
    expect(contentOfEvent(event(CONTENT))).toEqual(CONTENT);
  });

  it("形状不对返回 undefined", () => {
    expect(contentOfEvent(null)).toBeUndefined();
    expect(contentOfEvent({})).toBeUndefined();
    expect(contentOfEvent({ data: {} })).toBeUndefined();
    expect(contentOfEvent({ data: { message: {} } })).toBeUndefined();
  });
});

describe("按句柄取回", () => {
  it("哈希一致 ⇒ ok 并返回原文", async () => {
    const rec = await record();
    const result = await recallByHandle(rec.handle, lookupOf([rec]), () => event(CONTENT));
    expect(result.state).toBe("ok");
    expect(result.content).toEqual(CONTENT);
    expect(result.record?.id).toBe("id-1");
  });

  it("内容被换过 ⇒ mismatch（绝不静默返回）", async () => {
    const rec = await record();
    const result = await recallByHandle(
      rec.handle,
      lookupOf([rec]),
      () => event([{ type: "text", text: "被篡改" }]),
    );
    expect(result.state).toBe("mismatch");
    expect(result.content).toBeUndefined();
  });

  it("日志里没有该事件 ⇒ missing（可识别的 typed 结果）", async () => {
    const rec = await record();
    const result = await recallByHandle(rec.handle, lookupOf([rec]), () => undefined);
    expect(result.state).toBe("missing");
  });

  it("日志读取抛错 ⇒ missing", async () => {
    const rec = await record();
    const result = await recallByHandle(rec.handle, lookupOf([rec]), () => {
      throw new Error("日志不可读");
    });
    expect(result.state).toBe("missing");
  });

  it("账本里没有记录 ⇒ unknown-handle（先查账本，不读日志）", async () => {
    let read = 0;
    const result = await recallByHandle("cc:session-a:42", lookupOf([]), () => {
      read += 1;
      return event(CONTENT);
    });
    expect(result.state).toBe("unknown-handle");
    expect(read).toBe(0);
  });

  it("句柄无法解析 ⇒ unknown-handle", async () => {
    const result = await recallByHandle("乱写", lookupOf([]), () => event(CONTENT));
    expect(result.state).toBe("unknown-handle");
  });

  it("句柄的会话与账本记录不一致 ⇒ unknown-handle（跨会话句柄不解析到别的会话）", async () => {
    const rec = await record({ sessionId: "session-b" });
    const result = await recallByHandle("cc:session-a:42", lookupOf([rec]), () => event(CONTENT));
    expect(result.state).toBe("unknown-handle");
  });

  it("事件没有 message.content ⇒ mismatch", async () => {
    const rec = await record();
    const result = await recallByHandle(
      rec.handle,
      lookupOf([rec]),
      () => ({ type: "tool/result", seq: 42, data: {} }),
    );
    expect(result.state).toBe("mismatch");
  });

  it("按 targetSeq 取回走同一套校验", async () => {
    const rec = await record();
    const ok = await recallByTargetSeq(42, lookupOf([rec]), () => event(CONTENT));
    expect(ok.state).toBe("ok");
    const tampered = await recallByTargetSeq(
      42,
      lookupOf([rec]),
      () => event([{ type: "text", text: "x" }]),
    );
    expect(tampered.state).toBe("mismatch");
  });

  it("按 targetSeq 取回：账本无记录 ⇒ unknown-handle", async () => {
    expect((await recallByTargetSeq(99, lookupOf([]), () => event(CONTENT))).state).toBe(
      "unknown-handle",
    );
  });

  it("选中占位节点时读回的是原文而不是占位（账本驱动的关键收益）", async () => {
    // 日志里 seq 42 是原文，seq 100 是占位；账本记 targetSeq=42。
    const rec = await record({ replaceSeq: 100 });
    const reader = (seq: number): unknown =>
      seq === 42 ? event(CONTENT) : event([{ type: "text", text: "[占位]" }]);
    const result = await recallByTargetSeq(42, lookupOf([rec]), reader);
    expect(result.state).toBe("ok");
    expect(result.content).toEqual(CONTENT);
  });
});

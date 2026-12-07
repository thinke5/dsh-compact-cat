/**
 * 账本：记录键、状态机、canonical 哈希、句柄、落盘与崩溃对账。
 *
 * 这些都是无宿主依赖的纯逻辑或 Node fs，可以脱离 DSH 直接测。
 */
import { mkdtemp, readFile, rm, writeFile, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  HASH_VERSION,
  canonicalJson,
  hashContent,
  makeHandle,
  parseHandle,
} from "../../src/ledger/hash.js";
import {
  canTransition,
  isTerminal,
  latestForTarget,
  pendingRecords,
  recordKey,
  recordKeyText,
  type CompactionRecord,
} from "../../src/ledger/record.js";
import {
  LedgerRefusingError,
  createLedger,
  ledgerFileName,
  parseRecord,
  resolveLedgerDir,
} from "../../src/ledger/store.js";

function record(over: Partial<CompactionRecord> = {}): CompactionRecord {
  return {
    id: "id-1",
    handle: makeHandle("session-a", 42),
    sessionId: "session-a",
    targetSeq: 42,
    replaceSeq: 100,
    policy: { id: "bash/placeholder", version: 1 },
    action: "placeholder",
    originalHash: "abc",
    hashVersion: HASH_VERSION,
    originalTokens: 5000,
    replacedTokens: 200,
    turn: 3,
    generation: 7,
    state: "prepared",
    at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("canonical 哈希", () => {
  it("键顺序不同算出的文本相同", () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it("嵌套对象的键也被排序", () => {
    expect(canonicalJson({ x: { b: 1, a: 2 } })).toBe('{"x":{"a":2,"b":1}}');
  });

  it("数组顺序保持不变（顺序有语义）", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("undefined 成员被丢弃", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it("-0 归一成 0，非有限数转字符串", () => {
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson(Number.NaN)).toBe('"NaN"');
    expect(canonicalJson(Number.POSITIVE_INFINITY)).toBe('"Infinity"');
  });

  it("同一内容块数组的哈希稳定", async () => {
    const content = [{ type: "text", text: "原文" }];
    const first = await hashContent(content);
    const second = await hashContent([{ text: "原文", type: "text" }]);
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it("内容不同则哈希不同", async () => {
    expect(await hashContent([{ type: "text", text: "a" }])).not.toBe(
      await hashContent([{ type: "text", text: "b" }]),
    );
  });

  it("哈希只覆盖 content，不受外层包装影响", async () => {
    const content = [{ type: "text", text: "x" }];
    expect(await hashContent(content)).toBe(await hashContent([...content]));
  });
});

describe("句柄", () => {
  it("往返一致", () => {
    expect(parseHandle(makeHandle("session-a", 42))).toEqual({ sessionId: "session-a", targetSeq: 42 });
  });

  it("宽松接受引号与空白", () => {
    expect(parseHandle('  "cc:session-a:42"  ')).toEqual({ sessionId: "session-a", targetSeq: 42 });
  });

  it("拒绝缺字段、错前缀、非整数 seq", () => {
    expect(parseHandle("cc:session-a")).toBeUndefined();
    expect(parseHandle("xx:session-a:42")).toBeUndefined();
    expect(parseHandle("cc:session-a:4.2")).toBeUndefined();
    expect(parseHandle("cc:session-a:-1")).toBeUndefined();
    expect(parseHandle("cc::42")).toBeUndefined();
    expect(parseHandle("")).toBeUndefined();
  });

  it("targetSeq 为 0 合法", () => {
    expect(parseHandle("cc:session-a:0")).toEqual({ sessionId: "session-a", targetSeq: 0 });
  });
});

describe("记录键", () => {
  it("targetSeq 不同则键不同（恢复后再压不是幂等命中）", async () => {
    const base = { sessionId: "s", targetSeq: 1, replaceSeq: 9, generation: 1, policyId: "p", policyVersion: 1, originalHash: "h" };
    expect(await recordKey(base)).not.toBe(await recordKey({ ...base, targetSeq: 2 }));
  });

  it("replaceSeq / generation / 策略版本都参与键", async () => {
    const base = { sessionId: "s", targetSeq: 1, replaceSeq: 9, generation: 1, policyId: "p", policyVersion: 1, originalHash: "h" };
    expect(await recordKey(base)).not.toBe(await recordKey({ ...base, replaceSeq: 10 }));
    expect(await recordKey(base)).not.toBe(await recordKey({ ...base, generation: 2 }));
    expect(await recordKey(base)).not.toBe(await recordKey({ ...base, policyVersion: 2 }));
  });

  it("键文本字段顺序固定", () => {
    expect(recordKeyText({
      sessionId: "s", targetSeq: 1, replaceSeq: 9, generation: 2, policyId: "p", policyVersion: 3, originalHash: "h",
    })).toBe("s‖1‖9‖2‖p@3‖h");
  });

  it("replaceSeq 缺省时用 -1 占位", () => {
    expect(recordKeyText({
      sessionId: "s", targetSeq: 1, generation: 2, policyId: "p", policyVersion: 3, originalHash: "h",
    })).toBe("s‖1‖-1‖2‖p@3‖h");
  });
});

describe("状态机", () => {
  it("prepared 可到三个终态", () => {
    expect(canTransition("prepared", "applied")).toBe(true);
    expect(canTransition("prepared", "abandoned")).toBe(true);
    expect(canTransition("prepared", "unknown")).toBe(true);
  });

  it("终态不可再转移", () => {
    expect(canTransition("applied", "abandoned")).toBe(false);
    expect(canTransition("abandoned", "applied")).toBe(false);
    expect(canTransition("unknown", "applied")).toBe(false);
  });

  it("不能从 prepared 到 prepared", () => {
    expect(canTransition("prepared", "prepared")).toBe(false);
  });

  it("只有 prepared 非终态", () => {
    expect(isTerminal("prepared")).toBe(false);
    expect(isTerminal("applied")).toBe(true);
    expect(isTerminal("abandoned")).toBe(true);
    expect(isTerminal("unknown")).toBe(true);
  });

  it("pendingRecords 找出悬空的 prepared", () => {
    const records = [record({ id: "a", state: "prepared" }), record({ id: "b", state: "applied" })];
    expect(pendingRecords(records).map((r) => r.id)).toEqual(["a"]);
  });

  it("已有终态的 prepared 不再悬空", () => {
    const records = [record({ id: "a", state: "prepared" }), record({ id: "a", state: "applied" })];
    expect(pendingRecords(records)).toEqual([]);
  });

  it("latestForTarget 取最后一条（恢复后再压）", () => {
    const records = [
      record({ id: "a", targetSeq: 42, at: "2026-01-01T00:00:00.000Z" }),
      record({ id: "b", targetSeq: 42, at: "2026-01-02T00:00:00.000Z" }),
    ];
    expect(latestForTarget(records, 42)?.id).toBe("b");
  });
});

describe("文件名编码", () => {
  it("普通 id 原样保留", () => {
    expect(ledgerFileName("session-abc_123")).toBe("session-abc_123.jsonl");
  });

  it("路径穿越字符被编码", () => {
    const name = ledgerFileName("../../etc/passwd");
    // 分隔符必须被编码，否则 join(dir, name) 会跳出目录。
    expect(name).not.toContain("/");
    expect(name).not.toContain("\\");
    expect(name).not.toContain("\0");
    expect(name.endsWith(".jsonl")).toBe(true);
    // 编码后 join 仍在目录内：没有 `..` 路径段。
    expect(join("/base", name).startsWith("/base/")).toBe(true);
    expect(join("/base", name)).not.toContain("/../");
  });

  it("单点与双点被特判", () => {
    expect(ledgerFileName(".")).toBe("~002E.jsonl");
    expect(ledgerFileName("..")).toBe("~002E~002E.jsonl");
  });

  it("编码是单射：不碰撞", () => {
    const names = new Set(["a/b", "a~002Fb", "a.b", "a~002Eb"].map(ledgerFileName));
    expect(names.size).toBe(4);
  });

  it("空 id 抛错", () => {
    expect(() => ledgerFileName("")).toThrow();
  });
});

describe("记录解析", () => {
  it("合法行解析成功", () => {
    expect(parseRecord(JSON.stringify(record()))?.id).toBe("id-1");
  });

  it("坏 JSON 返回 undefined", () => {
    expect(parseRecord("{ not json")).toBeUndefined();
  });

  it("缺字段返回 undefined", () => {
    const { id: _id, ...rest } = record();
    expect(parseRecord(JSON.stringify(rest))).toBeUndefined();
  });

  it("非法 state 返回 undefined", () => {
    expect(parseRecord(JSON.stringify({ ...record(), state: "weird" }))).toBeUndefined();
  });

  it("非整数 targetSeq 返回 undefined", () => {
    expect(parseRecord(JSON.stringify({ ...record(), targetSeq: 1.5 }))).toBeUndefined();
  });
});

describe("账本落盘与对账", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "compact-cat-ledger-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("目录不存在时自动创建", async () => {
    const nested = join(dir, "a", "b");
    const ledger = createLedger(nested);
    await ledger.append("s1", record());
    expect((await ledger.read("s1")).length).toBe(1);
  });

  it("读不存在的账本返回空数组", async () => {
    expect(await createLedger(dir).read("nobody")).toEqual([]);
  });

  it("追加后能读回", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a" }));
    await ledger.append("s1", record({ id: "b" }));
    expect((await ledger.read("s1")).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("坏行按行隔离，不影响其它记录", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a" }));
    const path = join(dir, ledgerFileName("s1"));
    const text = await readFile(path, "utf8");
    await writeFile(path, `${text}{ 坏行\n${JSON.stringify(record({ id: "b" }))}\n`);
    expect((await ledger.read("s1")).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("会话之间互不干扰", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a", sessionId: "s1" }));
    await ledger.append("s2", record({ id: "b", sessionId: "s2" }));
    expect((await ledger.read("s1")).map((r) => r.id)).toEqual(["a"]);
    expect((await ledger.read("s2")).map((r) => r.id)).toEqual(["b"]);
  });

  it("对账：日志里有该 replace ⇒ applied", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a", replaceSeq: 100 }));
    const { settled, logUnreadable } = await ledger.reconcile("s1", async () => true);
    expect(settled.map((r) => r.state)).toEqual(["applied"]);
    expect(logUnreadable).toBe(false);
    // 追加了终态记录，原 prepared 仍在（append-only）。
    expect((await ledger.read("s1")).map((r) => r.state)).toEqual(["prepared", "applied"]);
  });

  it("对账：日志里没有该 replace ⇒ abandoned", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a", replaceSeq: 100 }));
    const { settled } = await ledger.reconcile("s1", async () => false);
    expect(settled.map((r) => r.state)).toEqual(["abandoned"]);
  });

  it("对账：没有 replaceSeq ⇒ abandoned（append 在分配 seq 前就崩了）", async () => {
    const ledger = createLedger(dir);
    const { replaceSeq: _drop, ...noSeq } = record({ id: "a" });
    await ledger.append("s1", noSeq as CompactionRecord);
    const { settled } = await ledger.reconcile("s1", async () => {
      throw new Error("不该被调用");
    });
    expect(settled.map((r) => r.state)).toEqual(["abandoned"]);
  });

  it("对账：日志不可查 ⇒ unknown 且要求停用压缩", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a", replaceSeq: 100 }));
    const { settled, logUnreadable } = await ledger.reconcile("s1", async () => {
      throw new Error("日志不可读");
    });
    expect(settled.map((r) => r.state)).toEqual(["unknown"]);
    expect(logUnreadable).toBe(true);
  });

  it("对账：已有终态的记录不再重复对账", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record({ id: "a", replaceSeq: 100 }));
    await ledger.reconcile("s1", async () => true);
    let calls = 0;
    const { settled } = await ledger.reconcile("s1", async () => {
      calls += 1;
      return true;
    });
    expect(settled).toEqual([]);
    expect(calls).toBe(0);
  });

  it("对账：无悬空记录时不写任何东西", async () => {
    const ledger = createLedger(dir);
    const { settled } = await ledger.reconcile("empty", async () => true);
    expect(settled).toEqual([]);
  });

  it("目录不可写 ⇒ LedgerRefusingError（typed）", async () => {
    const locked = join(dir, "locked");
    await mkdir(locked);
    await chmod(locked, 0o500);
    const ledger = createLedger(join(locked, "sub"));
    await expect(ledger.append("s1", record())).rejects.toBeInstanceOf(LedgerRefusingError);
    // 恢复权限以便 afterEach 清理。
    await chmod(locked, 0o700);
  });

  it("账本文件权限为 0600", async () => {
    const ledger = createLedger(dir);
    await ledger.append("s1", record());
    const { mode } = await import("node:fs").then((fs) =>
      fs.promises.stat(join(dir, ledgerFileName("s1"))),
    );
    expect(mode & 0o777).toBe(0o600);
  });
});

describe("账本目录解析", () => {
  it("配置值优先", () => {
    expect(resolveLedgerDir("/tmp/custom")).toBe("/tmp/custom");
  });

  it("DSH_HOME 生效", () => {
    const saved = process.env.DSH_HOME;
    process.env.DSH_HOME = "/tmp/dsh-home";
    expect(resolveLedgerDir(undefined)).toBe("/tmp/dsh-home/compaction-spine/ledger");
    if (saved === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = saved;
  });

  it("未设置 DSH_HOME 时退回 ~/.dsh", () => {
    const saved = process.env.DSH_HOME;
    delete process.env.DSH_HOME;
    expect(resolveLedgerDir(undefined)).toMatch(/\.dsh\/compaction-spine\/ledger$/);
    if (saved !== undefined) process.env.DSH_HOME = saved;
  });
});

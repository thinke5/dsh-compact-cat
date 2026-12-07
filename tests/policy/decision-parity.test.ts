/**
 * 投影层与策略层的 `Decision` 必须一致。
 *
 * 两处各声明一次（投影层不依赖策略层），M2 就因为漂移被 lint 抓到过一次：
 * 策略层已产出 `placeholder`，而 `trajectory/types.ts` 还只有 `keep | defer`。
 * 这里用类型层面的断言长期守住。
 */
import { describe, expect, it } from "vite-plus/test";
import type { Decision as ProjectionDecision } from "../../src/trajectory/types.js";
import type { Decision as PolicyDecision } from "../../src/policy/index.js";

/** 编译期：策略层的每个动作都必须能赋给投影层的 Decision。 */
const assignable: ProjectionDecision[] = [
  { action: "keep", reason: "" },
  { action: "placeholder", content: [], reason: "" },
  { action: "drop", reason: "" },
  { action: "seal", text: "", reason: "" },
  { action: "defer", reason: "" },
] satisfies PolicyDecision[];

/** 反向：投影层的每个动作也必须能赋给策略层的 Decision。 */
const reverse: PolicyDecision[] = assignable satisfies ProjectionDecision[];

describe("Decision 两处声明一致", () => {
  it("五个动作互相可赋值", () => {
    expect(reverse.map((d) => d.action).sort()).toEqual([
      "defer",
      "drop",
      "keep",
      "placeholder",
      "seal",
    ]);
  });

  it("一期投影的 noop/keep 仍是 defer（压缩默认关闭）", async () => {
    const { decide } = await import("../../src/trajectory/project.js");
    expect(decide().decision.action).toBe("defer");
  });
});

import { describe, expect, it } from "vite-plus/test";
import { shortenPath } from "../../src/trajectory/project.js";

/**
 * 行首签名里的文件路径去掉工作区前缀：`read` / `edit` 这类工具的参数是绝对路径，
 * 一行里最占地方的就是它，而工作区前缀对看列表的人没有任何信息量。
 */
const CWD = "/Users/xinge/Documents/code/github/thinke5/dsh-compact-cat";

describe("路径缩写", () => {
  it("工作区内的绝对路径去掉前缀", () => {
    expect(shortenPath(`${CWD}/tests/client/signature.test.ts`, CWD)).toBe(
      "tests/client/signature.test.ts",
    );
    expect(shortenPath(`${CWD}/README.md`, CWD)).toBe("README.md");
  });

  it("工作区本身显示成点", () => {
    expect(shortenPath(CWD, CWD)).toBe(".");
  });

  it("工作区外的路径原样保留", () => {
    expect(shortenPath("/etc/hosts", CWD)).toBe("/etc/hosts");
    expect(shortenPath("/tmp/other/a.ts", CWD)).toBe("/tmp/other/a.ts");
  });

  it("只是前缀相同但不在工作区内的路径不能剥", () => {
    // `dsh-compact-cat-2` 不是 `dsh-compact-cat` 的子目录。
    expect(shortenPath(`${CWD}-2/a.ts`, CWD)).toBe(`${CWD}-2/a.ts`);
  });

  it("没有工作区根目录时原样保留", () => {
    expect(shortenPath(`${CWD}/a.ts`, undefined)).toBe(`${CWD}/a.ts`);
    expect(shortenPath(`${CWD}/a.ts`, "")).toBe(`${CWD}/a.ts`);
  });

  it("相对路径原样保留", () => {
    expect(shortenPath("src/a.ts", CWD)).toBe("src/a.ts");
  });

  it("根目录带尾斜杠时也能剥", () => {
    expect(shortenPath(`${CWD}/a.ts`, `${CWD}/`)).toBe("a.ts");
  });
});

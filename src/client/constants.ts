/**
 * 客户端各模块共用的身份常量。
 *
 * 单独成文件：`index.tsx` 与 `config-page.tsx` 都要用，而 `index.tsx` 会 import
 * `config-page.tsx`——常量放一起会形成循环导入。
 */

/** 宿主 locale 命名空间。 */
export const NAMESPACE = "compact-cat";

/** npm 包名；slot key 与 tab id 都以它为前缀。 */
export const PACKAGE_NAME = "dsh-compact-cat";

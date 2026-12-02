/**
 * 样式文件导入。
 *
 * 样式放在独立的 `styles.css` 里，用 Vite 的 `?inline` 后缀导入成**原文字符串**，
 * 再由组件放进 `<style>{styles}</style>`：`vp pack`（rolldown）认 `?inline`，
 * 不认 `?raw`，两者对这里的用途等价（都只取原文，不向页面注入 `<style>`）。
 */
declare module "*.css?inline" {
  const content: string;
  export default content;
}

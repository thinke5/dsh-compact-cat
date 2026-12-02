/** 全部样式都用宿主可继承的 CSS 变量；插件不引入自己的主题体系。 */
export const styles = `
.cc-panel-host{height:100%;min-height:0;padding:8px;box-sizing:border-box;}
.cc-root{--dsw-alias-label-primary:#1b1b1a;--dsw-alias-label-secondary:#6f6d68;--dsw-alias-border-neutral:#e4e1db;--dsw-alias-border-subtle:#efece6;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f3f1ec;--dsw-alias-bg-layer-3:#e3f3ec;--dsw-alias-accent-primary:#0f7a5a;--cc-color-user:#0f7a5a;--cc-color-inject:#a4620b;--cc-color-assistant:#5c5a55;--cc-color-call:#3b5bdb;--cc-color-sub:#9a6bea;display:flex;flex-direction:column;gap:8px;height:100%;min-height:0;font-size:12px;color:var(--dsw-alias-label-primary);}
.cc-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:0 2px;}
.cc-title{font-weight:600;font-size:13px;margin-right:auto;}
.cc-sub{color:var(--dsw-alias-label-secondary);font-size:11px;}
.cc-btn{border:1px solid var(--dsw-alias-border-neutral);background:var(--dsw-alias-bg-layer-1);color:inherit;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer;line-height:18px;}
.cc-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.cc-btn[aria-pressed="true"]{border-color:var(--dsw-alias-accent-primary);color:var(--dsw-alias-accent-primary);}
.cc-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-neutral);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}
.cc-stat{display:flex;flex-direction:column;min-width:0;}
.cc-stat b{font-size:13px;font-variant-numeric:tabular-nums;}
.cc-stat span{color:var(--dsw-alias-label-secondary);font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.cc-list{flex:1;min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-neutral);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}
.cc-row{display:grid;grid-template-columns:minmax(0,1fr) 64px;gap:6px;align-items:center;padding:3px 6px;border-bottom:1px solid var(--dsw-alias-border-subtle);cursor:pointer;content-visibility:auto;contain-intrinsic-size:auto 28px;}
.cc-row:hover{background:var(--dsw-alias-bg-layer-2);}
.cc-row[data-selected="true"]{background:var(--dsw-alias-bg-layer-3);}
.cc-row[data-kind="turn"]{font-weight:600;background:var(--dsw-alias-bg-layer-2);cursor:default;}
.cc-row[data-kind="carry"]{color:var(--dsw-alias-label-secondary);font-size:11px;cursor:default;border-bottom-style:dashed;}
.cc-row[data-depth="1"]{padding-left:16px;}
.cc-row[data-depth="2"]{padding-left:30px;}
.cc-row[data-hidden="true"]{opacity:.55;}
.cc-main{display:flex;align-items:center;gap:6px;min-width:0;}
.cc-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--cc-color,var(--dsw-alias-accent-primary));}
.cc-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}
.cc-right{display:flex;align-items:center;gap:6px;justify-content:flex-end;}
.cc-badge{font-size:10px;padding:0 5px;border-radius:999px;border:1px solid var(--dsw-alias-border-neutral);color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.cc-badge[data-tone="warn"]{border-color:#b42318;color:#b42318;}
.cc-badge[data-tone="muted"]{border-style:dashed;}
.cc-num{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-size:11px;text-align:right;}
.cc-barvis{display:inline-block;height:6px;border-radius:3px;background:var(--cc-color,var(--dsw-alias-accent-primary));min-width:1px;}
.cc-barwrap{display:flex;align-items:center;gap:4px;justify-content:flex-end;}
.cc-caret{width:14px;flex:none;text-align:center;color:var(--dsw-alias-label-secondary);}
.cc-tool{display:flex;flex-direction:column;gap:6px;min-height:0;flex:1;}
.cc-dock{display:none;}
.cc-dock[data-open="true"]{display:block;}
.cc-detail{border:1px solid var(--dsw-alias-border-neutral);border-radius:8px;padding:8px;display:flex;flex-direction:column;gap:8px;max-height:60vh;overflow:auto;background:var(--dsw-alias-bg-layer-1);}
.cc-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-neutral);}
.cc-tab{border:0;background:none;padding:4px 8px;font-size:11px;cursor:pointer;color:var(--dsw-alias-label-secondary);border-bottom:2px solid transparent;}
.cc-tab[data-on="true"]{color:inherit;border-bottom-color:var(--dsw-alias-accent-primary);}
.cc-kv{display:grid;grid-template-columns:76px minmax(0,1fr);gap:4px 8px;font-size:11px;}
.cc-kv dt{color:var(--dsw-alias-label-secondary);}
.cc-kv dd{margin:0;word-break:break-all;}
.cc-pre{margin:0;padding:6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);font-family:var(--dsh-font-mono,ui-monospace,monospace);font-size:11px;white-space:pre-wrap;word-break:break-word;max-height:40vh;overflow:auto;}
.cc-note{font-size:11px;color:var(--dsw-alias-label-secondary);}
.cc-empty{padding:16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:11px;}
.cc-loadmore{width:100%;padding:6px;border:0;border-bottom:1px solid var(--dsw-alias-border-neutral);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;cursor:pointer;}
.cc-loadmore:disabled{cursor:default;}
.cc-error{color:#b42318;font-size:11px;}
.cc-dialog{border:1px solid var(--dsw-alias-border-neutral);border-radius:10px;padding:0;max-width:min(920px,92vw);width:92vw;max-height:86vh;background:var(--dsw-alias-bg-layer-1);color:inherit;}
.cc-dialog::backdrop{background:rgba(20,20,20,.35);}
.cc-dialoghead{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-neutral);}
.cc-dialogbody{padding:10px;overflow:auto;max-height:76vh;}
[data-density="comfort"] .cc-row{padding-top:5px;padding-bottom:5px;}
`;

/** 悬浮入口的样式：自带固定定位，不依赖宿主布局。 */
export const launcherStyles = `
.cc-launcher{position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;align-items:flex-end;gap:8px;font-size:12px;}
.cc-launcher-panel{width:min(420px,calc(100vw - 32px));height:min(640px,calc(100vh - 96px));overflow:hidden;border:1px solid var(--dsw-alias-border-neutral,#e4e1db);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 12px 32px rgba(0,0,0,.18);}
.cc-launcher-button{border:1px solid var(--dsw-alias-border-neutral,#e4e1db);border-radius:999px;padding:8px 14px;font-size:12px;cursor:pointer;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;box-shadow:0 4px 14px rgba(0,0,0,.12);}
.cc-launcher-button[aria-pressed="true"]{border-color:var(--dsw-alias-accent-primary,#0f7a5a);color:var(--dsw-alias-accent-primary,#0f7a5a);}
`;

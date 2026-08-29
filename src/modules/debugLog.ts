import { config } from "../../package.json";
import pkg from "../../package.json";

// 日志只在本插件的 logger 实例上截获（见 ztoolkit.ts 的 tee），
// 不经过全局 Zotero.debug，因此天然与其他插件的日志隔离。
const MAX_LINES = 2000;
const FLUSH_MS = 150;
const MENU_ITEM_ID = "journaltags-help-debugLog";
// 构建时 scaffold 会给 ftl key 统一加 addonRef- 前缀，JS 侧需引用加前缀后的最终 id
const MENU_L10N_ID = `${config.addonRef}-menuitem-debugLog`;
const FALLBACK_LABEL = "Journal Tags 调试日志";
const WINDOW_NAME = "journaltags-debugLog";
const WINDOW_URL = `chrome://${config.addonRef}/content/debugLog.xhtml`;
const WINDOW_FEATURES = "chrome,centerscreen,resizable,width=760,height=560";
// 菜单项插入点，按优先级依次尝试
const MENU_ANCHORS = [
  "debug-output-menu",
  "menuitem-restart-in-troubleshooting-mode",
  "checkForUpdates",
];

let lines: string[] = [];
let dropped = 0;
let pending: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const attached = new Set<any>();

function pad(n: number, w: number) {
  return String(n).padStart(w, "0");
}

function timestamp() {
  const d = new Date();
  return `${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}:${pad(
    d.getSeconds(),
    2,
  )}.${pad(d.getMilliseconds(), 3)}`;
}

function stringifyArg(v: unknown): string {
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
  if (typeof v === "object" && v != null) {
    try {
      return JSON.stringify(v) ?? String(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

// requestRank 的 URL 携带 secretKey，入口统一脱敏防止以后误打印
const SECRET_RE = /secretKey=[^&\s"']+/g;

function redact(s: string) {
  return s.replace(SECRET_RE, "secretKey=***");
}

function scheduleFlush() {
  if (flushTimer != null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    for (const win of attached) {
      try {
        win.__journaltagsDebugAppend(batch, dropped);
      } catch (e) {}
    }
  }, FLUSH_MS);
}

function pushLine(line: string) {
  if (lines.length >= MAX_LINES) {
    lines.shift();
    dropped++;
  }
  lines.push(line);
  // 没有窗口在线时只留历史，不积压 pending：
  // 窗口打开时快照已包含全部历史，若此时还推送积压行，
  // 同一行会经"快照 + 推送"两条路径各显示一次
  if (!attached.size) return;
  pending.push(line);
  scheduleFlush();
}

function capture(data: unknown[]) {
  try {
    if (!data.length) return;
    // 对齐 toolkit log() 的约定：末尾的 options 对象不是日志内容
    const args =
      (data[data.length - 1] as any)?._type === "toolkitlog"
        ? data.slice(0, -1)
        : data;
    if (!args.length) return;
    pushLine(
      redact(
        `${timestamp()} [${config.addonName}] ${args
          .map(stringifyArg)
          .join(" ")}`,
      ),
    );
  } catch (e) {}
}

function getSnapshot() {
  return {
    lines: lines.slice(),
    dropped,
    meta: {
      zotero: `Zotero ${Zotero.version} (Gecko ${(Zotero as any).platformVersion})`,
      plugin: `${config.addonName} v${pkg.version} (${addon.data.env})`,
      platform: Zotero.isWin ? "Windows" : Zotero.isMac ? "macOS" : "Linux",
      time: new Date().toISOString(),
    },
  };
}

function clear() {
  lines = [];
  dropped = 0;
  pending = [];
}

function attachWindow(win: any) {
  attached.add(win);
  win.addEventListener(
    "unload",
    () => {
      attached.delete(win);
    },
    { once: true },
  );
  const snap = getSnapshot();
  // 快照返回后再推一行：窗口刚打开必然在前台，这行若能即时出现，
  // 即证明"实时追加"通道正常（自诊断）
  pushLine(`${timestamp()} [${config.addonName}] debug log window opened`);
  return snap;
}

function openWindow() {
  for (const win of attached) {
    try {
      win.focus();
      return;
    } catch (e) {}
  }
  const win = Zotero.getMainWindow?.();
  if (!win) return;
  win.openDialog(WINDOW_URL, WINDOW_NAME, WINDOW_FEATURES);
}

function registerHelpMenuItem(win: Window) {
  try {
    const doc = win.document;
    if (!doc || doc.getElementById(MENU_ITEM_ID)) return;
    const popup = doc.getElementById("menu_HelpPopup");
    if (!popup) return;
    const item = (doc as any).createXULElement("menuitem");
    item.id = MENU_ITEM_ID;
    item.setAttribute("label", FALLBACK_LABEL);
    try {
      (doc as any).l10n?.setAttributes?.(item, MENU_L10N_ID);
    } catch (e) {}
    item.addEventListener("command", () => openWindow());
    let inserted = false;
    for (const anchorId of MENU_ANCHORS) {
      const anchor = doc.getElementById(anchorId);
      if (anchor && anchor.parentNode === popup) {
        popup.insertBefore(item, anchor);
        inserted = true;
        break;
      }
    }
    if (!inserted) popup.appendChild(item);
  } catch (e) {
    ztoolkit.log("register help menu item failed", e);
  }
}

function unregisterAll() {
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  for (const win of [...attached]) {
    try {
      win.close();
    } catch (e) {}
  }
  attached.clear();
  clear();
  for (const win of Zotero.getMainWindows?.() || []) {
    try {
      win.document.getElementById(MENU_ITEM_ID)?.remove();
    } catch (e) {}
  }
}

// 供无法访问 ztoolkit 全局的特权脚本（偏好设置页、查看窗口等）写入本插件日志：
// 与 capture 同格式入缓冲，并同步写入 Zotero 全局日志兜底
function log(...args: unknown[]) {
  try {
    if (!args.length) return;
    const msg = args.map(stringifyArg).join(" ");
    pushLine(redact(`${timestamp()} [${config.addonName}] ${msg}`));
    try {
      Zotero.debug(`[${config.addonName}] ${msg}`);
    } catch (e) {}
  } catch (e) {}
}

export const debugLog = {
  capture,
  log,
  getSnapshot,
  clear,
  attachWindow,
  openWindow,
  registerHelpMenuItem,
  unregisterAll,
};

import {
  fetchVisibleJournals,
  registerJournalTags,
  unregisterJournalTags,
} from "./modules/columns";
import { debugLog } from "./modules/debugLog";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);
  await registerJournalTags();
  addon.data.initialized = true;
  // 覆盖"插件在启动后安装"的场景：此时不会再有 onMainWindowLoad
  for (const win of Zotero.getMainWindows?.() || []) {
    debugLog.registerHelpMenuItem(win);
  }
}

async function onMainWindowLoad(win: Window) {
  debugLog.registerHelpMenuItem(win);
}
async function onMainWindowUnload(_win: Window) {}

function onShutdown() {
  debugLog.unregisterAll();
  unregisterJournalTags();
  ztoolkit.unregisterAll();
  addon.data.alive = false;
  // @ts-expect-error Plugin sandbox global
  delete Zotero[addon.data.config.addonInstance];
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  fetchVisible: fetchVisibleJournals,
};

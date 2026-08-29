import {
  fetchVisibleJournals,
  registerJournalTags,
  unregisterJournalTags,
} from "./modules/columns";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);
  await registerJournalTags();
  addon.data.initialized = true;
}

async function onMainWindowLoad(_win: Window) {}
async function onMainWindowUnload(_win: Window) {}

function onShutdown() {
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

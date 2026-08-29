(() => {
  // 诊断探针：优先写入插件专属日志窗口（Zotero.JournalTags.api.debugLog.log），
  // 插件实例不可达时退回 Zotero 全局日志（帮助→调试输出日志→查看 可见）
  const fmt = (a) => (typeof a === "object" ? JSON.stringify(a) : String(a));
  const dbg = (...args) => {
    const line = args.map(fmt).join(" ");
    try {
      const api = Zotero?.JournalTags?.api?.debugLog;
      if (api?.log) {
        api.log("[prefs]", line);
        return;
      }
    } catch (e) {}
    try {
      Zotero.debug(`[Journal Tags] [prefs] ${line}`);
    } catch (e) {}
  };

  dbg("script loaded; Zotero.JournalTags:", typeof Zotero?.JournalTags);

  // Zotero 面板加载器（preferences.js _loadPane）先执行脚本、后插入面板 DOM，
  // 顶层 getElementById 必然为空——延后到 DOM 插入完成后再绑定
  const bind = () => {
    const btnFetch = document.getElementById("journaltags-fetch");
    const btnRefetch = document.getElementById("journaltags-refetch");
    const status = document.getElementById("journaltags-fetch-status");
    dbg(
      "bind; fetch:",
      !!btnFetch,
      "refetch:",
      !!btnRefetch,
      "status:",
      !!status,
    );
    if ((!btnFetch && !btnRefetch) || btnFetch?.dataset.jtBound) {
      return !!(btnFetch || btnRefetch);
    }
    const buttons = [btnFetch, btnRefetch].filter(Boolean);
    const run = async (mode) => {
      dbg("fetch clicked, mode:", mode);
      for (const b of buttons) b.disabled = true;
      status.textContent = "";
      try {
        const input = document.getElementById("journaltags-secretKey");
        if (input)
          Zotero.Prefs.set(
            "journaltags.secretKey",
            String(input.value || "").trim(),
          );
        document.l10n?.setAttributes?.(
          status,
          "__addonRef__-prefs-fetch-running",
          {
            done: 0,
            total: 0,
          },
        );
        const result = await Zotero.JournalTags.hooks.fetchVisible(
          (info) => {
            document.l10n?.setAttributes?.(
              status,
              "__addonRef__-prefs-fetch-running",
              info,
            );
          },
          { mode },
        );
        dbg("fetchVisible returned:", result);
        if (result?.error === "no-key") {
          document.l10n?.setAttributes?.(
            status,
            "__addonRef__-prefs-fetch-nokey",
          );
          return;
        }
        if (result?.suspectKey) {
          document.l10n?.setAttributes?.(
            status,
            "__addonRef__-prefs-fetch-suspect",
          );
          return;
        }
        if (result?.fail > 0) {
          document.l10n?.setAttributes?.(
            status,
            "__addonRef__-prefs-fetch-done-fail",
            {
              ok: result.ok,
              total: result.total,
              fail: result.fail,
            },
          );
          return;
        }
        document.l10n?.setAttributes?.(
          status,
          "__addonRef__-prefs-fetch-done",
          {
            ok: result.ok,
            total: result.total,
          },
        );
      } catch (e) {
        dbg("fetch failed:", String(e));
        status.textContent = String(e);
      } finally {
        for (const b of buttons) b.disabled = false;
      }
    };
    for (const [btn, mode] of [
      [btnFetch, "fill"],
      [btnRefetch, "rebuild"],
    ]) {
      if (!btn) continue;
      btn.dataset.jtBound = "1";
      btn.addEventListener("click", () => void run(mode));
    }
    return true;
  };

  setTimeout(() => {
    if (bind()) return;
    // 兜底：若 Zotero 调整加载时序，等按钮出现在文档中再绑定
    const obs = new MutationObserver(() => {
      if (bind()) obs.disconnect();
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }, 0);
})();

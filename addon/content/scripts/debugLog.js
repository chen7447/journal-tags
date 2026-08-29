(() => {
  const $ = (id) => document.getElementById(id);

  const text = $("journaltags-debugLog-text");
  const status = $("journaltags-debugLog-status");
  const btnCopyAll = $("journaltags-debugLog-copyAll");
  const btnCopyReport = $("journaltags-debugLog-copyReport");
  const btnClear = $("journaltags-debugLog-clear");
  const btnRefresh = $("journaltags-debugLog-refresh");
  const chkAutoScroll = $("journaltags-debugLog-autoScroll");

  // xhtml 内已有静态中文兜底文案，l10n 生效时覆盖为当前语言
  // scaffold 构建时给 ftl key 统一加 addonRef- 前缀，__addonRef__ token 会被替换
  const L10N = [
    ["journaltags-debugLog-copyAll", "__addonRef__-debugLog-copyAll"],
    ["journaltags-debugLog-copyReport", "__addonRef__-debugLog-copyReport"],
    ["journaltags-debugLog-clear", "__addonRef__-debugLog-clear"],
    ["journaltags-debugLog-refresh", "__addonRef__-debugLog-refresh"],
    ["journaltags-debugLog-autoScroll", "__addonRef__-debugLog-autoScroll"],
  ];
  for (const [id, key] of L10N) {
    const el = $(id);
    if (el && document.l10n?.setAttributes) {
      try {
        document.l10n.setAttributes(el, key);
      } catch (e) {}
    }
  }

  const api = Zotero?.JournalTags?.api?.debugLog;
  if (!api) {
    if (text) text.value = "[Journal Tags] 插件未加载或正在重载，请重试。";
    for (const b of [btnCopyAll, btnCopyReport, btnClear, btnRefresh]) {
      if (b) b.disabled = true;
    }
    return;
  }

  let shown = [];
  let shownDropped = 0;
  let statusTimer = null;

  const autoScroll = () => chkAutoScroll?.checked !== false;

  function render() {
    text.value = shown.join("\n");
    if (autoScroll()) text.scrollTop = text.scrollHeight;
    status.value = `${shown.length} 行${
      shownDropped ? `（已省略最早 ${shownDropped} 行）` : ""
    }`;
  }

  function flash(msg) {
    status.value = msg;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = null;
      render();
    }, 2000);
  }

  // 由主窗口侧的 debugLog 模块批量调用。
  // 注意：这里必须同步渲染——被遮挡的窗口里 requestAnimationFrame 会被 Gecko 挂起，
  // 导致窗口在后台时永远看不到新日志（模块侧已按 150ms 合帧，无需窗口侧再缓冲）。
  window.__journaltagsDebugAppend = (batch, dropped) => {
    if (dropped > shownDropped) {
      shown.splice(0, dropped - shownDropped);
      shownDropped = dropped;
    }
    shown.push(...batch);
    render();
  };

  function copyText(s) {
    try {
      Zotero.Utilities.Internal.copyTextToClipboard(s);
      return true;
    } catch (e) {
      return false;
    }
  }

  function buildReport(snap) {
    const out = [];
    out.push("### Journal Tags Debug Log");
    out.push(`- Zotero: ${snap.meta.zotero} / ${snap.meta.platform}`);
    out.push(`- Plugin: ${snap.meta.plugin}`);
    out.push(`- Time: ${snap.meta.time}`);
    out.push(
      `- Lines: ${snap.lines.length}${
        snap.dropped ? ` (omitted ${snap.dropped})` : ""
      }`,
    );
    out.push("");
    out.push("```");
    out.push(...snap.lines);
    out.push("```");
    return out.join("\n");
  }

  btnCopyAll.addEventListener("command", () => {
    if (copyText(shown.join("\n"))) flash("已复制");
  });

  btnCopyReport.addEventListener("command", () => {
    if (copyText(buildReport(api.getSnapshot())))
      flash("反馈报告已复制，可粘贴到 issue");
  });

  btnClear.addEventListener("command", () => {
    api.clear();
    shown = [];
    shownDropped = 0;
    render();
  });

  // 手动重新拉取快照：实时追加失效时（如窗口曾被遮挡）用于恢复，也可作为诊断手段
  btnRefresh.addEventListener("command", () => {
    const snap = api.getSnapshot();
    shown = snap.lines.slice();
    shownDropped = snap.dropped;
    render();
    flash("已刷新");
  });

  const snap = api.attachWindow(window);
  shown = snap.lines.slice();
  shownDropped = snap.dropped;
  render();
})();

import { ZoteroToolkit } from "zotero-plugin-toolkit/ztoolkit";
import { config } from "../../package.json";
import { debugLog } from "../modules/debugLog";

export { createZToolkit };

function createZToolkit() {
  const _ztoolkit = new ZoteroToolkit();
  _ztoolkit.basicOptions.log.prefix = `[${config.addonName}]`;
  _ztoolkit.basicOptions.log.disableConsole = false;
  _ztoolkit.basicOptions.api.pluginID = config.addonID;
  // tee：所有 ztoolkit.log 同步进入插件专属缓冲区（仅本插件的日志，与全局隔离）
  const origLog = _ztoolkit.log.bind(_ztoolkit);
  _ztoolkit.log = (...data: any[]) => {
    debugLog.capture(data);
    origLog(...data);
  };
  return _ztoolkit;
}

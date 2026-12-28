import { config } from "../../package.json";

const PREF = "journaltags.";
const CACHE_FILE = "journal-tags-cache.json";
const TITLE_FIELDS = [
  "publicationTitle",
  "conferenceName",
  "university",
  "publisher",
];

type RankInfo = { rank: number; key: string; value: string };
type RankMap = Record<string, string | number>;

let cache: Record<string, RankMap | ""> = {};
const inflight = new Map<string, Promise<RankMap | "">>();
const columnIDs: string[] = [];
let notifierID: string | number | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
const INTERVAL_MS = 600;
let lastStart = 0;
let requestChain: Promise<void> = Promise.resolve();

function pref(key: string, fallback: string) {
  const value = Zotero.Prefs.get(PREF + key);
  return value == null || value === "" ? fallback : String(value);
}

function hasKey() {
  return String(pref("secretKey", "")).trim().length > 0;
}

function splitList(value: string) {
  return String(value || "")
    .split(/[,;]\s*/g)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getPublicationTitle(item: Zotero.Item) {
  if (!item || typeof item.isRegularItem !== "function" || !item.isRegularItem())
    return "";
  for (const field of TITLE_FIELDS) {
    const value = item.getField(field as any);
    if (value) return String(value);
  }
  return "";
}

function qRank(s: string) {
  return ({ Q1: 1, Q2: 2, Q3: 3, Q4: 4 } as Record<string, number>)[s];
}

function ifRank(n: number | string) {
  n = Number(n);
  if (n >= 10) return 1;
  if (n >= 4) return 2;
  if (n >= 2) return 3;
  if (n >= 1) return 4;
  return 5;
}

function zoneRank(s: string) {
  const tail = String(s).slice(-2);
  return ({ "1区": 1, "2区": 2, "3区": 3, "4区": 4 } as Record<string, number>)[
    tail
  ];
}

// 中科院升级版（xr/sciUp 系列）：N区 按区定档，TOP 定为最高档
function upRank(s: string) {
  const z = zoneRank(String(s).replace(/[。.]+\s*$/, ""));
  if (z) return z;
  return /TOP/i.test(String(s)) ? 1 : 5;
}

const FIELD_INFO: Record<string, (s: string) => RankInfo> = {
  sci(s) {
    return { rank: qRank(s) || 5, key: "SCI", value: s };
  },
  sciif(s) {
    return { rank: ifRank(s), key: "SCIIF", value: s };
  },
  sciif5(s) {
    return { rank: ifRank(s), key: "SCIIF(5)", value: s };
  },
  sciBase(s) {
    return { rank: zoneRank(s) || 5, key: "SCI基础版", value: s };
  },
  ssci(s) {
    return { rank: qRank(s) || 5, key: "SSCI", value: s };
  },
  utd24(s) {
    return {
      rank: s === "UTD24" ? 1 : 5,
      key: "UTD24",
      value: s === "UTD24" ? "" : s,
    };
  },
  ajg(s) {
    const rank =
      ({ "4*": 1, "4": 2, "3": 3, "2": 4, "1": 5 } as Record<string, number>)[
        s
      ] || 5;
    return { rank, key: "AJG", value: s };
  },
  pku() {
    return { rank: 1, key: "北大中文核心", value: "" };
  },
  xr(s) {
    return { rank: upRank(s), key: "中科院升级", value: s };
  },
  xrSmall(s) {
    return { rank: upRank(s), key: "升级小类", value: s };
  },
  xrTop(s) {
    return { rank: /TOP/i.test(s) ? 1 : 5, key: "升级TOP", value: s };
  },
  sciUp(s) {
    return { rank: upRank(s), key: "中科院升级", value: s };
  },
  sciUpSmall(s) {
    return { rank: upRank(s), key: "升级小类", value: s };
  },
  sciUpTop(s) {
    return { rank: /TOP/i.test(s) ? 1 : 5, key: "升级TOP", value: s };
  },
  esi(s) {
    return { rank: 1, key: "ESI", value: s };
  },
};

function customInfo(key: string, value: string): RankInfo {
  value = String(value).replace("类", "");
  const tagged = value.match(/(.+)\[rank=(\d)\]/);
  if (tagged) return { rank: Number(tagged[2]), key, value: tagged[1] };
  // 收录标志（EI 等）视为最高档，避免被下面的字母定档误判为最差档
  if (/^(ei|sci|ssci|cssci)$/i.test(value)) return { rank: 1, key, value: "" };
  // 机构自定义等级：A++/A+/A-/B+/生物学A- 等，取首个 A-E 字母定档
  // （旧逻辑对带修饰符的值一律落到 rank 1 最高档色，B+ 会被错标成顶档）
  const letter = value.match(/[A-E]/);
  if (letter) return { rank: letter[0].charCodeAt(0) - 64, key, value };
  const digit = value.match(/[1-5]/);
  if (digit) return { rank: Number(digit[0]), key, value };
  if (key.toUpperCase() === value.toUpperCase())
    return { rank: 1, key, value: "" };
  return { rank: 1, key, value };
}

function fieldInfo(field: string, value: string | number): RankInfo {
  const raw = typeof value === "number" ? String(value) : String(value ?? "");
  const fn = FIELD_INFO[field];
  return fn ? fn(raw) : customInfo(field, raw);
}

function parseMap(mapString: string): Array<[string | RegExp, string]> {
  return splitList(mapString)
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return null;
      const from = pair.slice(0, eq).trim();
      const to = pair.slice(eq + 1).trim();
      const re = from.match(/^\/(.+)\/(\w*)$/);
      return (re ? [new RegExp(re[1], re[2]), to] : [from, to]) as [
        string | RegExp,
        string,
      ];
    })
    .filter(Boolean) as Array<[string | RegExp, string]>;
}

function applyMap(text: string, rules: Array<[string | RegExp, string]>) {
  for (const [from, to] of rules) {
    if (typeof from === "string") {
      if (from === text) return to;
    } else if (from.test(text)) {
      return text.replace(from, to);
    }
  }
  return text;
}

function contrastColor(hex: string) {
  const n = hex.replace("#", "");
  const r = parseInt(n.slice(0, 2), 16);
  const g = parseInt(n.slice(2, 4), 16);
  const b = parseInt(n.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 160 ? "#333333" : "#ffffff";
}

function hexToRgb(hex: string): [number, number, number] {
  const n = String(hex || "").replace("#", "");
  if (n.length < 6) return [134, 218, 209];
  return [
    parseInt(n.slice(0, 2), 16),
    parseInt(n.slice(2, 4), 16),
    parseInt(n.slice(4, 6), 16),
  ];
}

// cell 格式：sortIndex \n title(JSON) \n data(JSON)。
// title 随载荷走，让 renderCell 点击时能刷新"被点击行"的期刊而非当前选中行
function encodeCell(sortIndex: string, data: unknown, title = "") {
  return `${sortIndex}\n${JSON.stringify(title)}\n${JSON.stringify(data)}`;
}

function decodeCell(raw: string) {
  if (!raw) return { sortIndex: "", title: "", data: false as const };
  const parts = raw.split("\n");
  if (parts.length < 3) {
    return { sortIndex: parts[0] || "", title: "", data: false as const };
  }
  try {
    return {
      sortIndex: parts[0],
      title: JSON.parse(parts[1]) as string,
      data: JSON.parse(parts.slice(2).join("\n")),
    };
  } catch {
    return { sortIndex: "", title: "", data: false as const };
  }
}

function pad6(n: number) {
  return String(n).padStart(6, "0").slice(0, 6);
}

function sortIndexFor(data: RankMap) {
  const keys = splitList(pref("sortBy", "sci, -sciif"));
  if (!data || typeof data !== "object")
    return keys.map(() => "0.000000").join(".");
  return keys
    .map((raw) => {
      const reverse = raw.startsWith("-");
      const field = raw.replace(/^-/, "");
      const value = data[field];
      if (value == null || value === "") return "0.000000";
      const info = fieldInfo(field, value);
      const rank = reverse ? info.rank : 9 - info.rank;
      let num = 0;
      const text = String(value);
      if (/\d/.test(text)) {
        num = Math.round(Number(text.replace(/[^\d.]/g, "")) * 1000);
        if (reverse) num = 100000 - num;
      }
      return `${rank}.${pad6(num)}`;
    })
    .join(".");
}

function cachePath() {
  return PathUtils.join(Zotero.Profile.dir, CACHE_FILE);
}

async function loadCache() {
  try {
    const path = cachePath();
    if (await IOUtils.exists(path)) {
      cache = JSON.parse(await IOUtils.readUTF8(path)) || {};
    }
  } catch (e) {
    ztoolkit.log("cache load failed", e);
    cache = {};
  }
}

async function saveCache() {
  try {
    await IOUtils.writeUTF8(cachePath(), JSON.stringify(cache));
  } catch (e) {
    ztoolkit.log("cache save failed", e);
  }
}

function panes() {
  const fromWindows = (Zotero.getMainWindows?.() || [])
    .map((w: any) => w.ZoteroPane)
    .filter(Boolean);
  const all = fromWindows.length
    ? fromWindows
    : Zotero.getZoteroPanes?.() || [];
  const active = Zotero.getActiveZoteroPane?.();
  return active && !all.includes(active)
    ? [active, ...all]
    : all.length
      ? all
      : active
        ? [active]
        : [];
}

function getItemsViews(): any[] {
  const views: any[] = [];
  const seen = new Set<any>();
  const push = (v: any) => {
    if (v && !seen.has(v)) {
      seen.add(v);
      views.push(v);
    }
  };
  for (const pane of panes()) {
    const libViews = (pane as any).libraryViews;
    if (libViews && typeof libViews[Symbol.iterator] === "function") {
      for (const lv of libViews) {
        push(lv?.itemsView);
      }
    }
    push(pane.itemsView);
  }
  return views;
}

async function refreshItemTree() {
  // 数据可能已变化：影响因子进度条的视图量程（min/max）下次渲染时重算
  ifStats = null;
  try {
    Zotero.ItemTreeManager.refreshColumns();
  } catch (e) {}
  for (const itemsView of getItemsViews()) {
    try {
      await itemsView.refreshAndMaintainSelection?.();
    } catch (e) {
      try {
        itemsView.tree?.invalidate();
      } catch (e2) {}
    }
  }
}

function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshItemTree();
  }, 400);
}

function scheduleRequest(title: string, factory: () => Promise<RankMap | "">) {
  const existing = inflight.get(title);
  if (existing) return existing;
  let resolve!: (v: RankMap | "") => void;
  let reject!: (e: unknown) => void;
  const result = new Promise<RankMap | "">((res, rej) => {
    resolve = res;
    reject = rej;
  });
  inflight.set(title, result);
  const clear = () => {
    if (inflight.get(title) === result) inflight.delete(title);
  };
  void result.then(clear, clear);
  requestChain = requestChain
    .catch(() => undefined)
    .then(async () => {
      const wait = Math.max(0, lastStart + INTERVAL_MS - Date.now());
      if (wait) await new Promise((r) => setTimeout(r, wait));
      lastStart = Date.now();
      void Promise.resolve().then(factory).then(resolve, reject);
    });
  return result;
}

async function requestRank(title: string): Promise<RankMap | ""> {
  const secretKey = String(pref("secretKey", "")).trim();
  if (!secretKey) {
    ztoolkit.log("skip, no secretKey", title);
    return cache[title] ?? "";
  }
  ztoolkit.log("request", title);
  const url =
    "https://www.easyscholar.cc/open/getPublicationRank?secretKey=" +
    encodeURIComponent(secretKey) +
    "&publicationName=" +
    encodeURIComponent(title);
  try {
    const res = await Zotero.HTTP.request("GET", url, {
      responseType: "json",
      timeout: 15000,
    });
    const body = res.response as any;
    const official = body?.data?.officialRank?.all || {};
    const customRank = body?.data?.customRank;
    const all: RankMap = { ...official };
    if (customRank?.rank && customRank.rankInfo) {
      for (const rankString of customRank.rank) {
        try {
          const [uuid, rank] = String(rankString).split("&&&");
          const info = customRank.rankInfo.find((i: any) => i.uuid == uuid);
          if (!info) continue;
          const rankKey = {
            1: "oneRankText",
            2: "twoRankText",
            3: "threeRankText",
            4: "fourRankText",
            5: "fiveRankText",
          }[rank as "1" | "2" | "3" | "4" | "5"];
          const abb = info.abbName || info.uuid;
          all[abb] = `${(info[rankKey] || "").trim() || abb}[rank=${rank}]`;
        } catch (e) {}
      }
    }
    if (Object.keys(all).length) {
      // 取数时间戳：过期自动刷新与 tooltip 日期都用它
      all._ts = Date.now();
      cache[title] = all;
      ztoolkit.log("response", title, JSON.stringify(all));
    } else {
      // 密钥无效与期刊未收录都返回空 data；空结果仍入缓存，防止对同一期刊反复请求
      ztoolkit.log("response", title, "(empty — 密钥无效或期刊未收录?)");
      cache[title] = "";
    }
    await saveCache();
    scheduleRefresh();
  } catch (e) {
    ztoolkit.log("fetch failed", title, e);
  }
  return cache[title] ?? "";
}

async function fetchRank(title: string, { force = false } = {}) {
  title = String(title || "").trim();
  if (!title) return "";
  if (!force && Object.prototype.hasOwnProperty.call(cache, title))
    return cache[title];
  return scheduleRequest(title, () => requestRank(title));
}

function queueFetch(title: string) {
  if (!title || inflight.has(title) || !hasKey()) return;
  if (Object.prototype.hasOwnProperty.call(cache, title)) return;
  void fetchRank(title);
}

function collectTitles() {
  const titles = new Set<string>();
  const add = (items: Zotero.Item[]) => {
    for (const item of items) {
      const title = getPublicationTitle(item);
      if (title) titles.add(title);
    }
  };
  for (const itemsView of getItemsViews()) {
    try {
      add(itemsView.getSortedItems?.() || []);
    } catch (e) {}
  }
  if (!titles.size) {
    for (const pane of panes()) {
      if ("libraryView" in pane && !(pane as any).libraryView) continue;
      try {
        add(pane.getSortedItems?.() || []);
      } catch (e) {}
    }
  }
  if (!titles.size) {
    for (const itemsView of getItemsViews()) {
      try {
        add(itemsView.getSelectedItems?.() || []);
      } catch (e) {}
    }
  }
  if (!titles.size) {
    for (const pane of panes()) {
      if ("libraryView" in pane && !(pane as any).libraryView) continue;
      try {
        add(pane.getSelectedItems?.() || []);
      } catch (e) {}
    }
  }
  return [...titles];
}

export async function fetchVisibleJournals(
  onProgress?: (info: { done: number; total: number; ok: number }) => void,
  { mode = "fill" }: { mode?: "fill" | "refresh" | "rebuild" } = {},
) {
  if (!hasKey()) {
    ztoolkit.log("fetchVisible: no secretKey");
    return { total: 0, ok: 0, fail: 0, error: "no-key" as const };
  }
  const titles = collectTitles();
  ztoolkit.log("fetchVisible titles", titles.length, titles);
  if (mode === "rebuild") {
    // 重新读取：先清空可见期刊的缓存（列立即变空），再全量重新拉取
    for (const title of titles) delete cache[title];
    await saveCache();
    await refreshItemTree();
    ztoolkit.log("rebuild: cleared cache of", titles.length, "journals");
  }
  let fetched = 0;
  let fetchedOk = 0;
  const jobs = titles.map((title) => {
    const cached = cache[title];
    // fill 只补缺失/失败条目；refresh 强制重取但保留旧数据原地覆盖；rebuild 先清后取
    if (mode === "fill" && cached && cached !== "") {
      return Promise.resolve(cached);
    }
    return fetchRank(title, {
      force: mode !== "fill" || cached === "" || cached === undefined,
    }).then((r) => {
      fetched++;
      if (r) fetchedOk++;
      return r;
    });
  });
  let ok = 0;
  let done = 0;
  for (const job of jobs) {
    const data = await job;
    if (data) ok++;
    done++;
    onProgress?.({ done, total: titles.length, ok });
  }
  await refreshItemTree();
  const fail = titles.length - ok;
  // 发出了多次真实请求且一条有效数据都没有（包括缓存里也没有） → 大概率是密钥无效
  const suspectKey = ok === 0 && fetched >= 3 && fetchedOk === 0;
  if (suspectKey)
    ztoolkit.log("fetchVisible: all requests empty, 密钥可能无效");
  return { total: titles.length, ok, fail, suspectKey };
}

function cell(column: any, doc?: Document) {
  const owner = doc || Zotero.getMainWindow()?.document;
  if (!owner) return null;
  const span = owner.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "span",
  ) as HTMLSpanElement;
  span.className = `cell ${column.className || ""}`;
  span.style.pointerEvents = "auto";
  span.style.display = "flex";
  span.style.alignItems = "center";
  span.style.textOverflow = "clip";
  return span;
}

function renderTags(raw: string, column: any, doc?: Document) {
  const span = cell(column, doc);
  if (!span) return span;
  const { title: cellTitle, data } = decodeCell(raw);
  if (!data) return span;
  const ts = Number(data._ts || 0);
  if (ts) span.title = `数据更新于 ${new Date(ts).toLocaleString()}`;
  const fields = splitList(pref("fields", "")).filter(
    (f) => data[f] != null && data[f] !== "",
  );
  const colors = splitList(
    pref("rankColors", "#ffe2dd,#e8deee,#dbeddb,#fadec9,#e9e8e7"),
  );
  const fallback = pref("defaultColor", "#86dad1");
  const textColor = pref("textColor", "auto");
  const opacity = pref("opacity", "1");
  const margin = pref("margin", "0.08");
  const padding = pref("padding", "0.455");
  const rules = parseMap(pref("map", ""));
  const owner = span.ownerDocument;
  for (const field of fields) {
    const info = fieldInfo(field, data[field]);
    const color =
      colors[info.rank - 1] || colors[colors.length - 1] || fallback;
    const [r, g, b] = hexToRgb(color);
    const label = [
      ...new Set([
        applyMap(info.key, rules),
        applyMap(String(info.value || ""), rules),
      ]),
    ]
      .filter((s) => s && s.length)
      .join(" ");
    if (!label) continue;
    const chip = owner.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "span",
    ) as HTMLSpanElement;
    chip.textContent = label;
    chip.style.backgroundColor = `rgba(${r}, ${g}, ${b}, ${opacity})`;
    chip.style.color = textColor === "auto" ? contrastColor(color) : textColor;
    chip.style.padding = `0.05em ${padding}em`;
    chip.style.borderRadius = "3px";
    chip.style.margin = `${margin}em`;
    chip.style.whiteSpace = "nowrap";
    span.appendChild(chip);
  }
  span.addEventListener("click", () => {
    const title = String(cellTitle || "").trim();
    if (!title) return;
    void fetchRank(title, { force: true });
  });
  return span;
}

// 影响因子进度条的视图量程：当前可见条目中该字段的 min/max。
// renderIF 逐格独立调用，量程只能列级统计——惰性算一次，refreshItemTree 时失效重建
let ifStats: { min: number; max: number; field: string } | null = null;

function getIfStats(): { min: number; max: number; field: string } | null {
  const field = pref("ifField", "sciif");
  if (ifStats && ifStats.field === field) return ifStats;
  let min = Infinity;
  let max = -Infinity;
  for (const title of collectTitles()) {
    const data = cache[title];
    const v = data ? Number(data[field]) : NaN;
    if (!Number.isFinite(v) || v <= 0) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  ifStats = Number.isFinite(min) ? { min, max, field } : null;
  return ifStats;
}

function renderIF(raw: string, column: any, doc?: Document) {
  const span = cell(column, doc);
  if (!span) return span;
  // 徽标宽度按视图 min–max 以列宽的百分比伸缩：最大 IF 占满整列，
  // 用户拖宽/拖窄列时所有徽标等比缩放（纯 CSS 百分比，无需重新渲染）
  span.style.width = "100%";
  const { title: cellTitle, data } = decodeCell(raw);
  if (data === false || data == null || data === "") return span;
  const owner = span.ownerDocument;
  if (!owner) return span;
  const stats = getIfStats();
  const v = Number(data);
  const colors = splitList(
    pref("rankColors", "#ffe2dd,#e8deee,#dbeddb,#fadec9,#e9e8e7"),
  );
  const color =
    colors[ifRank(v) - 1] ||
    colors[colors.length - 1] ||
    pref("defaultColor", "#86dad1");
  const [r, g, b] = hexToRgb(color);
  const textColor = pref("textColor", "auto");

  // 数值徽标：与标签列 chip 同一设计语言（分区色底 + 自动对比文字），
  // 徽标长度即"长短条"——宽度 = 该值在视图 min–max 中的相对位置
  const chip = owner.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "span",
  ) as HTMLSpanElement;
  chip.style.display = "inline-flex";
  chip.style.alignItems = "center";
  chip.style.justifyContent = "center";
  chip.style.backgroundColor = `rgba(${r}, ${g}, ${b}, ${pref("opacity", "1")})`;
  chip.style.color = textColor === "auto" ? contrastColor(color) : textColor;
  chip.style.padding = "1px 6px";
  chip.style.borderRadius = "3px";
  chip.style.minWidth = "fit-content";
  chip.style.boxSizing = "border-box";
  chip.style.lineHeight = "1.3";
  chip.style.fontVariantNumeric = "tabular-nums";
  chip.style.pointerEvents = "auto";
  chip.style.userSelect = "none";
  if (stats && Number.isFinite(v) && v > 0) {
    const range = stats.max - stats.min;
    const pct = range > 0 ? ((v - stats.min) / range) * 100 : 100;
    chip.style.width = `${Math.min(100, Math.max(6, pct))}%`;
  }
  const ts = Number(cache[cellTitle]?._ts || 0);
  if (ts)
    chip.title = `数据更新于 ${new Date(ts).toLocaleString()}（点击强制刷新）`;
  const label = owner.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "span",
  ) as HTMLSpanElement;
  label.textContent = String(data);
  chip.appendChild(label);
  chip.addEventListener("click", () => {
    const title = String(cellTitle || "").trim();
    if (!title) return;
    void fetchRank(title, { force: true });
  });
  span.appendChild(chip);
  return span;
}

const updateGate = new Set<string>();

// 缓存过期自动刷新：超过 cacheMaxAgeDays（默认 180 天，0=关闭）的条目渲染时静默重取
function maybeAutoRefresh(title: string, data: RankMap) {
  const maxAgeDays = Number(pref("cacheMaxAgeDays", "180"));
  if (!maxAgeDays) return;
  const ts = Number(data._ts || 0);
  if (!ts || Date.now() - ts <= maxAgeDays * 86400000) return;
  if (updateGate.has(title) || inflight.has(title)) return;
  updateGate.add(title);
  ztoolkit.log("auto refresh (stale cache)", title);
  setTimeout(async () => {
    try {
      await fetchRank(title, { force: true });
    } catch (e) {
      ztoolkit.log("stale refresh failed", title, e);
    } finally {
      updateGate.delete(title);
    }
  });
}

function gatedAutoFetch(title: string) {
  if (!title || !hasKey() || updateGate.has(title)) return;
  if (Object.prototype.hasOwnProperty.call(cache, title)) return;
  updateGate.add(title);
  setTimeout(async () => {
    try {
      await fetchRank(title);
    } catch (e) {
      ztoolkit.log("auto fetch failed", title, e);
    } finally {
      updateGate.delete(title);
    }
  });
}

const observer = {
  notify(event: string, type: string) {
    if (
      !addon.data.alive ||
      type !== "item" ||
      (event !== "add" && event !== "modify")
    )
      return;
    scheduleRefresh();
  },
};

// 列头右键菜单（#zotero-column-picker）每次弹出都是新建的临时 popup，
// 用文档级 popupshowing 监听在弹出瞬间追加菜单项；窗口级 handler 记录在案以便卸载
const pickerHandlers = new Map<Window, EventListener>();

async function runVisibleFetch(mode: "fill" | "refresh" | "rebuild") {
  const pw = new Zotero.ProgressWindow();
  pw.changeHeadline("Journal Tags");
  pw.addLines(
    mode === "rebuild"
      ? "重新读取中…"
      : mode === "refresh"
        ? "刷新中…"
        : "读取中…",
  );
  pw.show(true);
  try {
    const result = await fetchVisibleJournals(
      (info) => {
        pw.changeHeadline(`Journal Tags ${info.done} / ${info.total}`);
      },
      { mode },
    );
    if (result?.error === "no-key") {
      pw.addLines("未设置密钥，无法读取");
    } else if (result?.suspectKey) {
      pw.addLines(`完成 ${result.ok} / ${result.total} — 密钥可能无效`);
    } else if (result) {
      pw.addLines(`完成 ${result.ok} / ${result.total}`);
    }
  } catch (e) {
    ztoolkit.log("runVisibleFetch failed", e);
    pw.addLines(`失败：${String(e)}`);
  }
  pw.startCloseTimer(2500);
}

function onColumnPickerPopup(event: Event) {
  const popup = event.target as any;
  if (!popup) return;
  const id = typeof popup.id === "string" ? popup.id : "";
  const isColumnPicker =
    id === "zotero-column-picker" ||
    id.startsWith("zotero-column-picker-") ||
    Boolean(popup.classList?.contains("zotero-column-picker"));
  if (!isColumnPicker) return;
  if (popup.querySelector?.("[data-journaltags-picker]")) return;
  const doc = popup.ownerDocument;
  const mk = (
    l10nID: string,
    fallback: string,
    mode: "refresh" | "rebuild",
  ) => {
    const item = doc.createXULElement("menuitem");
    item.setAttribute("data-journaltags-picker", "1");
    item.setAttribute("label", fallback);
    try {
      (doc as any).l10n?.setAttributes?.(item, l10nID);
    } catch (e) {}
    item.addEventListener("command", () => void runVisibleFetch(mode));
    return item;
  };
  const sep = doc.createXULElement("menuseparator");
  sep.setAttribute("data-journaltags-picker", "1");
  popup.appendChild(sep);
  popup.appendChild(
    mk(
      `${config.addonRef}-picker-tags-rebuild`,
      "期刊标签（重新读取）",
      "rebuild",
    ),
  );
  popup.appendChild(
    mk(`${config.addonRef}-picker-if-refresh`, "影响因子（刷新）", "refresh"),
  );
}

export function attachColumnPickerMenu(win: Window) {
  if (!win || !win.document || pickerHandlers.has(win)) return;
  const handler = onColumnPickerPopup as EventListener;
  win.document.addEventListener("popupshowing", handler, true);
  pickerHandlers.set(win, handler);
}

export function detachColumnPickerMenu(win: Window) {
  const handler = pickerHandlers.get(win);
  if (!handler) return;
  try {
    win.document?.removeEventListener("popupshowing", handler, true);
  } catch (e) {}
  pickerHandlers.delete(win);
}

function registerColumnPickerMenu() {
  for (const win of Zotero.getMainWindows?.() || []) {
    attachColumnPickerMenu(win);
  }
}

function unregisterColumnPickerMenu() {
  for (const [win, handler] of pickerHandlers) {
    try {
      win.document.removeEventListener("popupshowing", handler, true);
    } catch (e) {}
  }
  pickerHandlers.clear();
}

export async function registerJournalTags() {
  await loadCache();
  ztoolkit.log("startup, cache entries:", Object.keys(cache).length);
  const tagsKey = Zotero.ItemTreeManager.registerColumn({
    dataKey: "journaltags-tags",
    label: "期刊标签",
    pluginID: config.addonID,
    zoteroPersist: ["width", "hidden", "sortDirection"],
    dataProvider: (item: Zotero.Item) => {
      if (!item) return "";
      try {
        const title = getPublicationTitle(item);
        if (!title) return encodeCell("0", false);
        const data = cache[title];
        if (data === undefined) {
          gatedAutoFetch(title);
          return encodeCell("0", false);
        }
        if (!data) return encodeCell("0", false);
        maybeAutoRefresh(title, data);
        return encodeCell(sortIndexFor(data), data, title);
      } catch (e) {
        ztoolkit.log("tags dataProvider error", e);
        return "";
      }
    },
    renderCell: (
      _index: number,
      raw: string,
      column: any,
      _first: boolean,
      doc: Document,
    ) => {
      try {
        return renderTags(raw, column, doc);
      } catch (e) {
        ztoolkit.log("tags renderCell error", e);
        return cell(column, doc);
      }
    },
  });
  ztoolkit.log("registered column tags:", tagsKey);
  const ifKey = Zotero.ItemTreeManager.registerColumn({
    dataKey: "journaltags-if",
    label: "影响因子",
    pluginID: config.addonID,
    zoteroPersist: ["width", "hidden", "sortDirection"],
    dataProvider: (item: Zotero.Item) => {
      if (!item) return "";
      try {
        const title = getPublicationTitle(item);
        const field = pref("ifField", "sciif");
        if (!title) return encodeCell("0", false);
        const data = cache[title];
        if (data === undefined) {
          gatedAutoFetch(title);
          return encodeCell("0", false);
        }
        if (!data || data[field] == null || data[field] === "")
          return encodeCell("0", false);
        maybeAutoRefresh(title, data);
        return encodeCell(
          String(Number(data[field]) * 100 || 0),
          data[field],
          title,
        );
      } catch (e) {
        ztoolkit.log("if dataProvider error", e);
        return "";
      }
    },
    renderCell: (
      _index: number,
      raw: string,
      column: any,
      _first: boolean,
      doc: Document,
    ) => {
      try {
        return renderIF(raw, column, doc);
      } catch (e) {
        ztoolkit.log("if renderCell error", e);
        return cell(column, doc);
      }
    },
  });
  ztoolkit.log("registered column if:", ifKey);
  columnIDs.splice(
    0,
    columnIDs.length,
    ...[tagsKey, ifKey].filter(Boolean).map(String),
  );
  notifierID = Zotero.Notifier.registerObserver(
    observer,
    ["item"],
    "journaltags",
  );
  registerColumnPickerMenu();
  Zotero.PreferencePanes.register({
    pluginID: config.addonID,
    src: rootURI + "content/preferences.xhtml",
    label: "Journal Tags",
    image: `chrome://${config.addonRef}/content/icons/favicon.svg`,
    scripts: [rootURI + "content/scripts/preferences.js"],
  });
}

export function unregisterJournalTags() {
  unregisterColumnPickerMenu();
  if (notifierID != null) {
    try {
      Zotero.Notifier.unregisterObserver(notifierID);
    } catch (e) {}
    notifierID = null;
  }
  for (const id of columnIDs) {
    try {
      Zotero.ItemTreeManager.unregisterColumn(id);
    } catch (e) {}
  }
  columnIDs.length = 0;
}

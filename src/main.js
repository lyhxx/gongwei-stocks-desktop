// 工位看盘 - 主进程
const { app, BrowserWindow, ipcMain, Tray, Menu, Notification, clipboard, globalShortcut, powerMonitor, screen, nativeImage, net, session, shell, nativeTheme } = require('electron');
const path = require('path');
const Store = require('electron-store');
const { INDICES, defaultState, blankAlert } = require('./common/defaults');
const { fetchEastmoney, fetchSina, searchStocks, selfTest, classifyCode, connectivityTest, mergeQuoteRows, carryForward, fetchKline, fetchTrends, fetchStockDetail } = require('./common/providers');
const { setFetchImpl, fetchWithTimeout } = require('./common/http');
const { normalizeProxyMode, normalizeProxyRules, describeResolvedProxy } = require('./common/proxy');
const { isNewer, pickDownloadAsset } = require('./common/version');
const { describePhase, planTick, tracksNeeded } = require('./common/market-hours');
const { applyOrder, applyIndexOrder } = require('./common/order');
const { checkAlerts, fmtPct } = require('./common/alerts');

const store = new Store({ name: 'gongwei-stocks', defaults: defaultState() });
ensureDefaults();

// ---------- 无边框窗口框架 ----------
// 窗口本体是 transparent 的，圆角靠渲染层画（见 src/shared/chrome.css）。
// 不做外阴影：透明窗口的绘制范围就是窗口矩形，阴影溢出部分会被裁掉，
// 为了「画得出来」把窗口开大一圈，结果阴影被裁成一圈生硬的暗边（像糊了一块）。
// 现在窗口 = 内容，边缘只留 1px 描边。

let mainWin = null;
let floatWin = null;
let tray = null;
let lastQuotes = { stockQuotes: [], indexQuotes: [], indexMeta: [], updatedAt: null, source: 'none', errors: [] };
let badgeRotateTimer = null;
let badgeIndex = 0;
let stockSeq = 0;
const alertCooldown = new Map(); // stockId -> 上次提醒时间戳

function getState() {
  return store.store;
}

// ---------- 主题 ----------
// 界面里的深浅色只影响网页内部；Windows 原生控件（托盘、输入框、滚动条）
// 靠 nativeTheme 才会跟着变。
function effectiveTheme() {
  const t = (getState().settings.main && getState().settings.main.theme) || 'system';
  if (t === 'dark' || t === 'light') return t;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function applyNativeTheme() {
  const t = (getState().settings.main && getState().settings.main.theme) || 'system';
  nativeTheme.themeSource = t === 'dark' ? 'dark' : (t === 'light' ? 'light' : 'system');
}

// 存量配置兜底：electron-store 的 defaults 只是浅合并，老版本写的 store 可能缺新字段，
// 这里在启动时补齐一次并落盘，避免界面各处 undefined 崩溃/功能失效
function ensureDefaults() {
  const d = defaultState();
  let raw;
  try {
    raw = store.store;
  } catch {
    store.store = d;
    return;
  }
  if (!raw || typeof raw !== 'object') {
    store.store = d;
    return;
  }
  let changed = false;
  if (!Array.isArray(raw.stocks)) { raw.stocks = []; changed = true; }
  if (!Array.isArray(raw.groups)) { raw.groups = d.groups; changed = true; }
  if (!raw.settings || typeof raw.settings !== 'object') { raw.settings = d.settings; changed = true; }
  for (const key of ['main', 'alerts', 'indices', 'floating', 'network', 'update']) {
    const cur = raw.settings[key];
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      raw.settings[key] = d.settings[key];
      changed = true;
    }
  }
  if (!['system', 'direct', 'manual'].includes(raw.settings.network.proxyMode)) {
    raw.settings.network.proxyMode = d.settings.network.proxyMode;
    changed = true;
  }
  if (typeof raw.settings.network.proxyUrl !== 'string') {
    raw.settings.network.proxyUrl = '';
    changed = true;
  }
  if (Array.isArray(raw.settings.indices.selected)) {
    // 只保留已知指数 id，清掉历史脏数据
    const known = new Set(INDICES.map((i) => i.id));
    const clean = raw.settings.indices.selected.filter((id) => known.has(id));
    if (clean.length !== raw.settings.indices.selected.length) {
      raw.settings.indices.selected = clean;
      changed = true;
    }
  } else {
    raw.settings.indices.selected = d.settings.indices.selected;
    changed = true;
  }
  if (!Array.isArray(raw.settings.alerts.channels)) {
    raw.settings.alerts.channels = d.settings.alerts.channels;
    changed = true;
  }
  if (!Number.isFinite(Number(raw.settings.main.refreshIntervalSeconds))) {
    raw.settings.main.refreshIntervalSeconds = d.settings.main.refreshIntervalSeconds;
    changed = true;
  }
  // 老版本的默认值写的是 'Ctrl+Shift+M'，统一成 CommandOrControl 形式，
  // 否则设置页的预设项对不上、会多出一条「自定义」重复项
  if (raw.settings.floating.hotkey === 'Ctrl+Shift+M') {
    raw.settings.floating.hotkey = 'CommandOrControl+Shift+M';
    changed = true;
  }
  if (typeof raw.settings.floating.hotkey !== 'string') {
    raw.settings.floating.hotkey = d.settings.floating.hotkey;
    changed = true;
  }
  if (typeof raw.settings.main.marketHoursOnly !== 'boolean') {
    raw.settings.main.marketHoursOnly = d.settings.main.marketHoursOnly;
    changed = true;
  }
  if (typeof raw.settings.main.tickFlash !== 'boolean') {
    raw.settings.main.tickFlash = d.settings.main.tickFlash;
    changed = true;
  }
  const wb = raw.settings.main.windowBounds;
  if (wb !== null && (typeof wb !== 'object' || !Number.isFinite(wb.width) || !Number.isFinite(wb.height))) {
    raw.settings.main.windowBounds = null;
    changed = true;
  }
  if (changed) store.set(raw);
  normalizeStocks(store.store);
}

// 逐只自选兜底：老数据可能缺 alert / badgeEnabled，补齐避免运行期崩溃
function normalizeStocks(st) {
  if (!st || !Array.isArray(st.stocks)) return;
  let changed = false;
  const blank = blankAlert();
  st.stocks = st.stocks.filter((s) => {
    if (!s || typeof s !== 'object' || !s.code) { changed = true; return false; }
    return true;
  });
  st.stocks.forEach((s, i) => {
    if (!s.alert || typeof s.alert !== 'object') { s.alert = { ...blank }; changed = true; }
    else {
      for (const k of Object.keys(blank)) {
        if (!(k in s.alert)) { s.alert[k] = blank[k]; changed = true; }
      }
    }
    if (typeof s.badgeEnabled !== 'boolean') { s.badgeEnabled = true; changed = true; }
    if (typeof s.order !== 'number') { s.order = i; changed = true; }
    if (!s.exchange) { s.exchange = 'SH'; changed = true; }
    if (!s.market) { s.market = 'CN'; changed = true; }
    // 品种类型：老数据没有，用代码前缀推断（基金/可转债/股票）
    if (!s.securityType) { s.securityType = classifyCode(s.code).securityType; changed = true; }
    // 东财 100.* 是全球指数（韩国KOSPI 等）。早期版本一律当美股存，结果只在美股时段刷新，
    // 白天（含 A 股午休）根本不动。这里按 secid 纠正一次。
    const emId = String((s.sourceIds && s.sourceIds.eastmoney) || '');
    if (emId.startsWith('100.')) {
      const wantKr = /^(KS11|KOSPI|KOSPI200|KS200|KOSDAQ)$/i.test(String(s.code || ''));
      const wantMarket = wantKr ? 'KR' : 'GLOBAL';
      if (s.market !== wantMarket) { s.market = wantMarket; changed = true; }
      const wantExchange = wantKr ? 'KRX' : 'GLOBAL';
      if (s.exchange !== wantExchange) { s.exchange = wantExchange; changed = true; }
      if (s.usSuffix) { s.usSuffix = ''; changed = true; }
    }
  });
  if (changed) store.set(st);
}

// ---------- 屏蔽 Windows 原生系统菜单 ----------
// 右键标题栏（或任何 -webkit-app-region: drag 的区域）时，Windows 会弹自己的
// 「还原 / 移动 / 大小 / 最小化 / 关闭」菜单。四个窗口都是自绘界面，弹出来非常出戏。
// Electron 把这次点击报成 system-context-menu，preventDefault 就能吃掉。
function blockSystemMenu(win, onRightClick) {
  if (!win || win.isDestroyed()) return;
  win.on('system-context-menu', (e) => {
    e.preventDefault();
    if (typeof onRightClick === 'function') onRightClick();
  });
}

// ---------- 浮窗全局热键 ----------
// 早期写死成 CommandOrControl+Shift+M，store 里的 floating.hotkey 形同虚设。
// 现在按 store 注册，并且**检查注册结果**：组合键被别的软件占用时不能静默失败，
// 否则用户只会觉得「热键时灵时不灵」。
const DEFAULT_HOTKEY = 'CommandOrControl+Shift+M';
let hotkeyAccel = '';        // 当前真正注册上的快捷键（空 = 没注册上或已关闭）
let hotkeyError = '';

// store 里存的就是 Electron accelerator；空字符串表示用户主动关掉了这个快捷键
function hotkeyWanted() {
  const v = (getState().settings.floating || {}).hotkey;
  return v === undefined || v === null ? DEFAULT_HOTKEY : String(v).trim();
}

function registerHotkey() {
  const want = hotkeyWanted();
  if (hotkeyAccel && hotkeyAccel !== want && globalShortcut.isRegistered(hotkeyAccel)) {
    try { globalShortcut.unregister(hotkeyAccel); } catch { /* 已失效 */ }
    hotkeyAccel = '';
  }
  if (!want) { // 用户明确关掉：不要偷偷回落到默认键
    hotkeyError = '';
    updateTrayMenu();
    return true;
  }
  if (hotkeyAccel === want && globalShortcut.isRegistered(want)) return true;
  let ok = false;
  let err = '';
  try {
    ok = globalShortcut.register(want, toggleFloat);
  } catch (e) {
    ok = false;
    err = e.message;
  }
  if (ok) {
    hotkeyAccel = want;
    hotkeyError = '';
  } else {
    hotkeyAccel = '';
    hotkeyError = err || `快捷键 ${want} 被其它程序占用`;
    console.warn(`[hotkey] ${hotkeyError}`);
  }
  updateTrayMenu(); // 注册不上就不要再在托盘菜单里宣传这个快捷键
  return ok;
}

// ---------- Windows 通知身份（AppUserModelID） ----------
// 不改的话：通知卡片上显示的是 "electron.app.Electron"，而不是「工位看盘」。
// Windows 用 AUMID 去查应用显示名 —— 安装版靠 NSIS 建的开始菜单快捷方式，
// 但开发态（electron .）和绿色版都没有那个快捷方式，于是原样显示 AUMID。
// 这里在 HKCU 里登记一次显示名与图标，两种形态就都能显示对了。
const APP_ID = 'com.gongwei.stocks.desktop';

function ensureToastIdentity() {
  try {
    app.setAppUserModelId(APP_ID);
  } catch { /* 非 Windows 平台没有这个 API */ }
  if (process.platform !== 'win32') return;
  try {
    const { execFile } = require('child_process');
    const icon = path.join(__dirname, '..', 'build', 'icon.png');
    const key = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_ID}`;
    const reg = (name, value) => execFile(
      'reg.exe',
      ['add', key, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'],
      { windowsHide: true },
      () => { /* 失败就算了，不影响通知本身 */ },
    );
    reg('DisplayName', '工位看盘');
    reg('IconUri', icon);
  } catch { /* 忽略 */ }
}

// ---------- 检查更新 ----------
const RELEASE_API = 'https://api.github.com/repos/lyhxx/gongwei-stocks-desktop/releases/latest';
const RELEASE_PAGE = 'https://github.com/lyhxx/gongwei-stocks-desktop/releases/latest';
let updateState = { checked: false, hasUpdate: false, current: '', latest: '', url: '', notes: '', asset: null, error: '', at: 0 };

// 只允许打开 github.com 的 https 链接，避免被远端数据带偏
function safeExternalUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:') return '';
    if (!/(^|\.)github\.com$/.test(u.hostname) && !/(^|\.)githubusercontent\.com$/.test(u.hostname)) return '';
    return u.toString();
  } catch {
    return '';
  }
}

async function checkForUpdates() {
  const current = app.getVersion();
  try {
    const res = await fetchWithTimeout(RELEASE_API, {
      headers: { 'User-Agent': `gongwei-stocks-desktop/${current}`, Accept: 'application/vnd.github+json' },
    }, 8000);
    if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    const hasUpdate = isNewer(latest, current);
    const asset = pickDownloadAsset(rel);
    updateState = {
      checked: true,
      hasUpdate,
      current,
      latest,
      url: safeExternalUrl(rel.html_url) || RELEASE_PAGE,
      notes: String(rel.body || '').slice(0, 4000),
      asset: asset && safeExternalUrl(asset.url) ? asset : null,
      error: '',
      at: Date.now(),
    };
  } catch (e) {
    updateState = { ...updateState, checked: true, hasUpdate: false, current, error: e.message, at: Date.now() };
  }
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update:state', updateState);
  return updateState;
}

// 启动后静默检查一次：距上次超过 20 小时才查，避免每次开都打接口
function maybeAutoCheckUpdate() {
  const cfg = (getState().settings.update) || {};
  if (cfg.autoCheck === false) return;
  const last = Number(cfg.lastCheckAt || 0);
  if (Date.now() - last < 20 * 60 * 60 * 1000) return;
  setTimeout(() => {
    checkForUpdates().then(() => {
      const st = getState();
      st.settings.update = { ...st.settings.update, lastCheckAt: Date.now() };
      store.set(st);
      broadcastStore();
    }).catch(() => { /* 静默失败 */ });
  }, 8000);
}

// ---------- 网络代理 ----------
// 请求统一走 Electron 的 net.fetch（Chromium 网络栈），因此这里只要把 session 的
// 代理策略设对，行情请求就会自动走系统代理/PAC 或用户手填的代理。
let proxyStatus = { mode: 'system', resolved: '', error: '' };

async function applyProxy() {
  const cfg = getState().settings.network || {};
  const mode = normalizeProxyMode(cfg.proxyMode);
  const ses = session.defaultSession;
  try {
    if (mode === 'direct') {
      await ses.setProxy({ mode: 'direct' });
    } else if (mode === 'manual') {
      const { ok, rules, error } = normalizeProxyRules(cfg.proxyUrl);
      if (!ok) throw new Error(error);
      await ses.setProxy({ proxyRules: rules });
    } else {
      await ses.setProxy({ mode: 'system' });
    }
    // 丢掉旧连接池，避免切换代理后仍复用旧通道
    if (typeof ses.closeAllConnections === 'function') await ses.closeAllConnections();
    const resolved = await ses.resolveProxy('https://push2.eastmoney.com');
    proxyStatus = { mode, resolved, error: '' };
  } catch (e) {
    proxyStatus = { mode, resolved: '', error: e.message };
    // 配置有问题时退回直连，至少不至于完全不可用
    try { await ses.setProxy({ mode: 'direct' }); } catch { /* 忽略 */ }
  }
  return proxyStatus;
}

async function setupNetwork() {
  // 让 providers 的请求走 Chromium 网络栈（自带系统代理、PAC、证书处理）
  setFetchImpl((url, init) => net.fetch(url, init));
  await applyProxy();
}

// 纯代码直加时 name 就是 code，行情回来后把真实名称回填（仅当 name 还没被改过时）
function backfillNames(stocks, quotes) {
  const byId = new Map(quotes.map((q) => [q.stockId, q]));
  let dirty = false;
  for (const s of stocks) {
    if (s.name !== s.code) continue;
    const q = byId.get(s.id);
    if (q && q.ok && q.name && q.name !== s.code && q.name !== s.name) {
      s.name = q.name;
      dirty = true;
    }
  }
  if (dirty) {
    const st = getState();
    st.updatedAt = new Date().toISOString();
    store.set(st);
    broadcastStore();
  }
}

// ---------- 告警判定 ----------
// 判定本身在 common/alerts.js（纯函数，有单测）；这里维护「N 分钟急涨急跌」用的价格采样
const priceHistory = new Map();
const HISTORY_MAX_MS = 120 * 60 * 1000;
function pruneHistory(now) {
  for (const [id, arr] of priceHistory) {
    while (arr.length && now - arr[0].t > HISTORY_MAX_MS) arr.shift();
    if (!arr.length) priceHistory.delete(id);
  }
}
function recordPriceHistory(quotes) {
  const now = Date.now();
  for (const q of quotes) {
    if (!q || !q.ok || !Number.isFinite(q.latestPrice)) continue;
    let arr = priceHistory.get(q.stockId);
    if (!arr) { arr = []; priceHistory.set(q.stockId, arr); }
    arr.push({ t: now, p: q.latestPrice });
  }
  pruneHistory(now);
}

function fmtPrice(v) {
  return Number.isFinite(v) ? v.toFixed(2) : '--';
}

function showNotification(title, body) {
  try {
    if (!Notification.isSupported()) return false;
    const n = new Notification({ title, body, icon: APP_ICON });
    // 点通知把主窗口叫出来：摸鱼时看到提醒却找不到窗口很别扭
    n.on('click', () => showMainWindow());
    n.show();
    return true;
  } catch {
    return false;
  }
}

function notifyHits(hits) {
  const st = getState();
  if (!st.settings.alerts.channels.includes('notify')) return;
  if (!hits.length) return;
  if (st.settings.alerts.mergeSameStock) {
    const h = hits[0];
    showNotification(
      `${h.stockName} 触发价格提醒`,
      `${h.reasons.join('；')}　　现价 ${fmtPrice(h.latestPrice)}（${fmtPct(h.changePercent)}）${hits.length > 1 ? `　另有 ${hits.length - 1} 只同时触发` : ''}`,
    );
  } else {
    for (const h of hits.slice(0, 3)) {
      showNotification(
        `${h.stockName} 触发价格提醒`,
        `${h.reasons.join('；')}　　现价 ${fmtPrice(h.latestPrice)}（${fmtPct(h.changePercent)}）`,
      );
    }
  }
}

// ---------- 行情轮询 ----------
let refreshing = false;
let refreshGen = 0;
async function refreshMarket(reason = 'auto') {
  // 上一轮没跑完就跳过（弱网超时时防止并发堆积、旧慢响应覆盖新数据）
  if (refreshing && reason === 'auto') return lastQuotes;
  refreshing = true;
  try {
    return await doRefreshMarket(reason);
  } finally {
    refreshing = false;
  }
}

// 渐进式行情：两路并行，每路回来立刻合并广播一次（谁快谁先画），
// 最后再收尾（补空错误、回填名称、告警、托盘）。弱网下首屏从等最慢变成等最快。
//
// 通道分工：
//   东财  主力。走批量接口（一次请求拿全部标的），美股/板块只有它有
//   新浪  备份。东财抽风时顶上（它一次也能拿全部）
const QUOTE_PROVIDERS = [
  ['eastmoney', fetchEastmoney],
  ['sina', fetchSina],
];

// 量比（f10）与换手率（f8）批量接口就能拿到，不再需要单独的「补一次单只接口」。

async function doRefreshMarket(reason = 'auto') {
  const gen = ++refreshGen;
  const st = getState();
  const stocks = st.stocks || [];
  const selectedIndices = (st.settings.indices && st.settings.indices.selected) || [];
  const indexStocks = INDICES.filter((i) => selectedIndices.includes(i.id))
    .map((i) => ({
      id: `index:${i.id}`, code: i.code, name: i.name,
      market: i.market, exchange: i.exchange,
      // 少数指数的东财 secid 不能按交易所推（中证2000 是 2.932000）
      secid: i.secid || '',
    }));
  const all = [...stocks, ...indexStocks];
  const indexMeta = indexStocks.map((i) => ({ stockId: i.id, code: i.code, name: i.name }));
  if (!all.length) {
    lastQuotes = { stockQuotes: [], indexQuotes: [], indexMeta, updatedAt: lastQuotes.updatedAt, source: 'empty', errors: [] };
    broadcastMarket();
    return lastQuotes;
  }
  const outs = [[], [], []];
  const errors = [];
  const applyMerge = () => {
    if (gen !== refreshGen) return; // 有更新的一轮在跑，丢弃本轮结果，避免旧数据盖新数据
    const { rows: merged, source } = mergeQuoteRows(all, outs);
    // 这一轮还没到（另一路还没回，或该路不覆盖这个市场）的行，先用上一轮的值顶住，
    // 否则界面会闪一下「--」（韩国KOSPI、板块、期货、现货都是这种情况）
    const rows = carryForward(merged, [...(lastQuotes.stockQuotes || []), ...(lastQuotes.indexQuotes || [])]);
    lastQuotes = {
      stockQuotes: rows.filter((r) => !String(r.stockId).startsWith('index:')),
      indexQuotes: rows.filter((r) => String(r.stockId).startsWith('index:')),
      indexMeta, updatedAt: Date.now(), source, errors: [...errors],
    };
    broadcastMarket();
  };
  await Promise.all(QUOTE_PROVIDERS.map(([pname, fn], i) =>
    fn(all).then((rows) => {
      if (!rows.some((r) => r.ok)) errors.push(`${pname}: no ok rows`);
      outs[i] = rows;
      applyMerge();
    }).catch((e) => {
      errors.push(`${pname}: ${e.message}`);
      applyMerge();
    })
  ));
  if (gen !== refreshGen) return lastQuotes; // 本轮已过期，收尾也别做
  backfillNames(stocks, lastQuotes.stockQuotes);
  recordPriceHistory(lastQuotes.stockQuotes); // 先留样，供「N 分钟急涨急跌」比对
  // 告警只对自选股做（同只 5 分钟内只提醒一次，避免每轮询一次轰炸一次）
  const hits = checkAlerts(stocks, lastQuotes.stockQuotes, { history: priceHistory }).filter((h) => {
    const last = alertCooldown.get(h.stockId) || 0;
    if (Date.now() - last < 5 * 60 * 1000) return false;
    alertCooldown.set(h.stockId, Date.now());
    return true;
  });
  if (hits.length && reason !== 'init') {
    notifyHits(hits);
    const payload = { hits, at: Date.now() };
    if (mainWin) mainWin.webContents.send('alert:trigger', payload);
    if (floatWin) floatWin.webContents.send('alert:trigger', payload);
  }
  updateTrayTooltip();
  return lastQuotes;
}

function broadcastMarket() {
  const payload = lastQuotes;
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('market:update', payload);
  if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('market:update', payload);
}

// ---------- 轮询调度：只在交易时段打接口 ----------
// 收盘 / 午休 / 周末 / 节假日一律不发请求；15:00~15:30 留一个快照窗口，
// 保证收盘后仍能拿到当天最后一条数据。定时器最多睡 60 秒，便于设置变更后快速响应。
let smartTimer = null;
let closeSnapshotDay = '';              // A 股收盘快照已抓过的交易日
let hkCloseSnapshotDay = '';            // 港股收盘快照已抓过的交易日
let usCloseSnapshotDay = '';            // 美股收盘快照已抓过的交易日
let sessionInfo = { phase: 'closed', day: '', nextChangeAt: 0 };
let hkSessionInfo = null;               // 港股时段（自选里没有港股时一直是 null）
let usSessionInfo = null;               // 美股时段（自选里没有美股时一直是 null）
let krSessionInfo = null;               // 韩股时段（自选里没有韩股/全球指数时一直是 null）
let krCloseSnapshotDay = '';            // 韩股收盘快照已抓过的交易日

// 时段状态给界面的载荷
function buildSessionPayload() {
  const cnLabel = describePhase(sessionInfo.phase);
  const hkTrading = !!(hkSessionInfo && hkSessionInfo.trading);
  const usTrading = !!(usSessionInfo && usSessionInfo.trading);
  const krTrading = !!(krSessionInfo && krSessionInfo.trading);
  // A 股在交易就报 A 股状态；A 股歇着但港股/美股还在交易，报对应市场的状态
  let label = cnLabel;
  if (!sessionInfo.trading) {
    if (hkTrading) label = '港股交易中';
    else if (usTrading) label = '美股交易中';
    else if (krTrading) label = '韩股交易中';
    else {
      // 都不在交易时，A 股的「未开盘 / 已收盘」比较笼统；
      // 港美股如果是周末或节假日休市，那条信息对持仓更有用（说明价格停在上一交易日）
      const cnGeneric = sessionInfo.phase === 'before-open' || sessionInfo.phase === 'closed';
      const hkRest = hkSessionInfo && (hkSessionInfo.phase === 'weekend' || hkSessionInfo.phase === 'holiday');
      const usRest = usSessionInfo && (usSessionInfo.phase === 'weekend' || usSessionInfo.phase === 'holiday');
      if (cnGeneric && hkRest) label = describePhase(hkSessionInfo.phase, 'HK');
      else if (cnGeneric && usRest) label = describePhase(usSessionInfo.phase, 'US');
    }
  }
  return {
    ...sessionInfo,
    label,
    trading: !!(sessionInfo.trading || hkTrading || usTrading || krTrading),
    cn: { phase: sessionInfo.phase, label: cnLabel, trading: !!sessionInfo.trading },
    hk: hkSessionInfo
      ? { phase: hkSessionInfo.phase, label: describePhase(hkSessionInfo.phase, 'HK'), trading: !!hkSessionInfo.trading }
      : null,
    us: usSessionInfo
      ? { phase: usSessionInfo.phase, label: describePhase(usSessionInfo.phase, 'US'), trading: !!usSessionInfo.trading }
      : null,
    kr: krSessionInfo
      ? { phase: krSessionInfo.phase, label: describePhase(krSessionInfo.phase, 'KR'), trading: !!krSessionInfo.trading }
      : null,
  };
}

function broadcastSession() {
  const payload = buildSessionPayload();
  for (const w of [mainWin, floatWin]) {
    if (w && !w.isDestroyed()) w.webContents.send('session:update', payload);
  }
}

function scheduleTick(ms) {
  if (smartTimer) clearTimeout(smartTimer);
  smartTimer = setTimeout(() => { tick().catch(() => { /* 出错也别停掉调度 */ }); }, Math.max(200, Math.min(Number(ms) || 0, 60000)));
}

async function tick() {
  const st = getState();
  const cfg = st.settings.main || {};
  // 自选里有港股/美股才开对应那条轨：没有就完全走原来的 A 股逻辑，零额外行为
  // 哪几条市场轨需要开，由 market-hours 的纯函数决定（GLOBAL 会同时开美股与韩股轨）
  const { hasHK, hasUS, hasKR, hasFUT, hasSPOT } = tracksNeeded(st.stocks || []);
  // 该不该请求、下一次睡多久，全部由纯函数决定（见 common/market-hours.js，有单测覆盖）
  const plan = planTick(cfg, new Date(), { closeSnapshotDay, hkCloseSnapshotDay, usCloseSnapshotDay, krCloseSnapshotDay, hasHK, hasUS, hasKR, hasFUT, hasSPOT });

  if (plan.info) {
    const changed = plan.info.phase !== sessionInfo.phase || plan.info.day !== sessionInfo.day;
    sessionInfo = plan.info;
    if (changed) broadcastSession();
  } else if (sessionInfo.phase !== 'always') {
    // 关掉「仅交易时段请求」后 planTick 不再返回时段信息，这里主动清掉旧状态，
    // 否则状态栏会一直停在「已收盘 / 午间休市」，看起来像坏了
    sessionInfo = { phase: 'always', day: '', nextChangeAt: 0 };
    broadcastSession();
  }

  // 港股时段：港股 15:00-16:00 还在交易，A 股已经收市，这段时间照样要刷
  if (plan.hkInfo) {
    const hkChanged = !hkSessionInfo
      || plan.hkInfo.phase !== hkSessionInfo.phase
      || plan.hkInfo.day !== hkSessionInfo.day;
    hkSessionInfo = plan.hkInfo;
    if (hkChanged) broadcastSession();
  } else if (hkSessionInfo) {
    hkSessionInfo = null;
    broadcastSession();
  }

  // 美股时段：美股是北京时间的晚上到次日凌晨，夏令时还要跟着切换
  if (plan.usInfo) {
    const usChanged = !usSessionInfo
      || plan.usInfo.phase !== usSessionInfo.phase
      || plan.usInfo.day !== usSessionInfo.day;
    usSessionInfo = plan.usInfo;
    if (usChanged) broadcastSession();
  } else if (usSessionInfo) {
    usSessionInfo = null;
    broadcastSession();
  }

  // 韩股时段：A 股午休（11:30–13:00）时它还在连续交易，这条轨就是为这种情况开的
  if (plan.krInfo) {
    const krChanged = !krSessionInfo
      || plan.krInfo.phase !== krSessionInfo.phase
      || plan.krInfo.day !== krSessionInfo.day;
    krSessionInfo = plan.krInfo;
    if (krChanged) broadcastSession();
  } else if (krSessionInfo) {
    krSessionInfo = null;
    broadcastSession();
  }

  if (plan.action === 'fetch') {
    await refreshMarket('auto');
  } else if (plan.action === 'snapshot') {
    // A 股、港股、美股的收盘快照各记各的，否则 15:10 抓完 A 股就把港股 16:00 的快照也压掉了
    if (plan.market === 'HK') hkCloseSnapshotDay = plan.hkInfo.day;
    else if (plan.market === 'US') usCloseSnapshotDay = plan.usInfo.day;
    else if (plan.market === 'KR') krCloseSnapshotDay = plan.krInfo.day;
    else closeSnapshotDay = plan.info.day;
    await refreshMarket('close');
  }
  scheduleTick(plan.delay);
}

function restartPoll() {
  if (smartTimer) clearTimeout(smartTimer);
  smartTimer = null;
  scheduleTick(0);
}

// ---------- 托盘提示轮播 ----------
function updateTrayTooltip() {
  if (!tray) return;
  const st = getState();
  if (!st.settings.alerts.badgeEnabled) {
    tray.setToolTip('工位看盘');
    return;
  }
  const ok = lastQuotes.stockQuotes.filter((q) => q.ok);
  if (!ok.length) {
    tray.setToolTip('工位看盘');
    return;
  }
  const q = ok[badgeIndex % ok.length];
  const s = (st.stocks.find((x) => x.id === q.stockId) || {}).name || q.name;
  if (!Number.isFinite(q.latestPrice) || !Number.isFinite(q.changePercent)) {
    tray.setToolTip('工位看盘');
    return;
  }
  const sign = q.changePercent >= 0 ? '+' : '';
  tray.setToolTip(`${s} ${q.latestPrice.toFixed(2)}（${sign}${q.changePercent.toFixed(2)}%）`);
}

function startBadgeRotate() {
  if (badgeRotateTimer) clearInterval(badgeRotateTimer);
  badgeRotateTimer = setInterval(() => { badgeIndex += 1; updateTrayTooltip(); }, 5000);
}

// ---------- 窗口 ----------
const APP_ICON = path.join(__dirname, '..', 'build', 'icon.png');

// 无边框窗口的公共参数：
// - frame:false 关掉系统标题栏与边框，标题栏自己画；
// - transparent:true 才能看到圆角（不透明窗口按矩形绘制，圆角外会是直角）；
// - hasShadow:false 关掉系统阴影（transparent 窗口的系统阴影也不显示）。
function framedOptions(opts) {
  return {
    ...opts,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  };
}

// 记住主窗口的位置与大小：拖过一次就不用每次都重新调
function restoreWindowBounds() {
  const fallback = { width: 440, height: 600 };
  let wa;
  try {
    wa = screen.getPrimaryDisplay().workArea;
  } catch {
    return fallback;
  }
  const b = getState().settings.main && getState().settings.main.windowBounds;
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return fallback;
  // 关键：存下来的尺寸可能比当前屏幕还大（换显示器、改缩放比例、或上次是在更大的屏上拖的），
  // 启动时直接套用就会出现「窗口比屏幕还大」。一律夹到工作区内。
  const width = Math.min(Math.max(340, Math.round(b.width)), wa.width);
  const height = Math.min(Math.max(430, Math.round(b.height)), wa.height);
  let onScreen = false;
  try {
    onScreen = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x + 120 > a.x && b.x < a.x + a.width - 120
        && b.y + 60 > a.y && b.y < a.y + a.height - 60;
    });
  } catch { onScreen = false; }
  if (!onScreen || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return { width, height };
  const x = Math.min(Math.max(Math.round(b.x), wa.x), wa.x + wa.width - width);
  const y = Math.min(Math.max(Math.round(b.y), wa.y), wa.y + wa.height - height);
  return { x, y, width, height };
}

let boundsTimer = null;
function rememberWindowBounds(win) {
  if (!win || win.isDestroyed()) return;
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    // 铺满/贴靠时不存，否则下次启动会以最大化尺寸打开
    if (isWinMaximized(win)) return;
    const st = getState();
    const b = win.getBounds();
    st.settings.main.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
    store.set(st); // 静默写盘：不广播，免得每拖一下所有窗口都重绘
  }, 500);
}

function createMainWindow() {
  mainWin = new BrowserWindow(framedOptions({
    ...restoreWindowBounds(),
    minWidth: 340,
    minHeight: 430,
    title: '工位看盘',
    icon: APP_ICON,
    show: false, // 等首帧画完再显示，否则会闪一下空壳
  }));
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => { if (mainWin && !mainWin.isDestroyed()) mainWin.show(); });
  // 兜底：万一 ready-to-show 没触发，也不能让窗口一直不出现
  setTimeout(() => { if (mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) mainWin.show(); }, 800);
  blockSystemMenu(mainWin);
  mainWin.on('close', (e) => {
    // 关闭进托盘，不退出（摸鱼刚需）
    if (!app.quitting) {
      e.preventDefault();
      mainWin.hide();
    }
  });
  mainWin.on('closed', () => { mainWin = null; });
  mainWin.on('resize', () => { scheduleWinState(mainWin); rememberWindowBounds(mainWin); });
  mainWin.on('move', () => { scheduleWinState(mainWin); rememberWindowBounds(mainWin); });
}

// ---------- 无边框窗口控制 ----------
// 标题栏只留「最小化 / 关闭到托盘」两个按钮：最大化对这种小工具用处不大。
// 要铺满就用 Windows 自己的 Win+↑ 或拖到屏幕顶部（系统行为）——
// 下面的 isWinMaximized 检测到窗口已铺满工作区后，会让渲染层去掉圆角。
function workAreaOf(win) {
  try {
    return screen.getDisplayMatching(win.getBounds()).workArea;
  } catch {
    return screen.getPrimaryDisplay().workArea;
  }
}

// 窗口是否已铺满工作区（含 Windows 贴靠后的最大化状态）
function isWinMaximized(win) {
  if (!win || win.isDestroyed()) return false;
  const b = win.getBounds();
  const wa = workAreaOf(win);
  return Math.abs(b.x - wa.x) <= 2 && Math.abs(b.y - wa.y) <= 2
    && Math.abs(b.width - wa.width) <= 2 && Math.abs(b.height - wa.height) <= 2;
}

function pushWinState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('win:state', { maximized: isWinMaximized(win) });
  } catch { /* 窗口正在销毁 */ }
}

// 尺寸/位置变化很密集（拖动时每帧都来），延迟一点再同步状态，避免抖
function scheduleWinState(win) {
  setTimeout(() => pushWinState(win), 120);
}

// 拖边缘缩放：渲染层只报「方向 + 位移」，bounds 怎么改由主进程算
// （方向与位移分离，渲染层不必知道窗口在哪、多大）
function applyWinResize(win, payload) {
  if (!win || win.isDestroyed() || !payload) return;
  const dir = String(payload.dir || '');
  const dx = Number(payload.dx) || 0;
  const dy = Number(payload.dy) || 0;
  const b = win.getBounds();
  const min = win.getMinimumSize();
  const minW = Math.max(min[0] || 0, 240);
  const minH = Math.max(min[1] || 0, 200);
  let { x, y, width, height } = b;
  if (dir.includes('e')) width = b.width + dx;
  if (dir.includes('s')) height = b.height + dy;
  if (dir.includes('w')) { width = b.width - dx; x = b.x + dx; }
  if (dir.includes('n')) { height = b.height - dy; y = b.y + dy; }
  if (width < minW) { if (dir.includes('w')) x -= (minW - width); width = minW; }
  if (height < minH) { if (dir.includes('n')) y -= (minH - height); height = minH; }
  // 别把窗口拖到屏幕外面去
  const wa = workAreaOf(win);
  if (width > wa.width) width = wa.width;
  if (height > wa.height) height = wa.height;
  if (x < wa.x) x = wa.x;
  if (y < wa.y) y = wa.y;
  if (x + width > wa.x + wa.width) x = wa.x + wa.width - width;
  if (y + height > wa.y + wa.height) y = wa.y + wa.height - height;
  win.setBounds({ x, y, width, height });
  scheduleWinState(win);
}

function floatPosition(width, height) {
  const { workArea } = screen.getPrimaryDisplay();
  const pos = getState().settings.floating.position || 'bottom-right';
  const m = 18;
  const x = pos.includes('right') ? Math.round(workArea.x + workArea.width - width - m) : Math.round(workArea.x + m);
  const y = pos.includes('bottom') ? Math.round(workArea.y + workArea.height - height - m) : Math.round(workArea.y + m);
  return { x, y };
}

function floatSize() {
  const w = Math.max(200, Math.min(420, Number(getState().settings.floating.width) || 250));
  const h = 360; // 初始高度，渲染完成后浮窗会回报真实高度自适应
  return { w, h };
}

// ---------- 浮窗 ----------
let floatRevealed = false;     // 是否已经显示过
let floatReady = false;        // 首帧是否已经画完（ready-to-show）
let floatSized = false;        // 是否已收到过有效的高度回报
let floatPendingShow = false;  // 已请求渲染层同步、正等它回报高度后再显示

function doShowFloat() {
  if (!floatWin || floatWin.isDestroyed()) return;
  floatPendingShow = false;
  floatRevealed = true;
  // 被「显示桌面」最小化过：不要依赖 showInactive() 对最小化窗口的行为
  // （不同 Windows/Electron 组合下不一致），显式 restore() 才是确定的
  if (floatWin.isMinimized()) floatWin.restore();
  clampFloatIntoWorkArea();
  if (!floatWin.isVisible()) floatWin.showInactive(); // 不抢焦点，摸鱼时不打断当前操作
  floatWin.moveTop(); // 置顶窗口之间也有先后：压过其它置顶窗，避免「显示了但被挡住」
}

// 用户真正看得见的浮窗：最小化不算。isVisible() 只看"是否被 hide()"，
// 对最小化窗口的返回值依赖平台/版本，所以统一按「可见且未最小化」判断
function floatShown() {
  if (!floatWin || floatWin.isDestroyed() || !floatWin.isVisible()) return false;
  return !floatWin.isMinimized();
}

// 显示前把窗口夹回最近那块屏的工作区：换显示器 / 改分辨率 / 拔掉外接屏之后，
// 浮窗可能落在屏幕外，那时 show 了用户也看不见，热键表现就是「打不开」
function clampFloatIntoWorkArea() {
  if (!floatWin || floatWin.isDestroyed()) return;
  const b = floatWin.getBounds();
  let wa;
  try {
    wa = screen.getDisplayMatching(b).workArea;
  } catch {
    wa = screen.getPrimaryDisplay().workArea;
  }
  const x = Math.min(Math.max(b.x, wa.x), Math.max(wa.x, wa.x + wa.width - b.width));
  const y = Math.min(Math.max(b.y, wa.y), Math.max(wa.y, wa.y + wa.height - b.height));
  if (x !== b.x || y !== b.y) {
    try { floatWin.setPosition(x, y); } catch { /* 窗口正在销毁 */ }
  }
}

// 首次显示要同时满足「首帧已绘制」+「尺寸已定好」再 show，否则会先出现空白/旧尺寸再跳一下
function revealFloat() {
  if (!floatWin || floatWin.isDestroyed() || floatRevealed) return;
  if (!(floatReady && floatSized)) return;
  doShowFloat();
}

// 显示一个已创建过的浮窗：先让渲染层用最新数据重算高度，等回报到了再 show。
// 直接在 show 后渲染/缩放会有一次可见跳动；先同步后显示则全程在隐藏状态下完成。
function showExistingFloat() {
  if (!floatWin || floatWin.isDestroyed() || floatShown()) return;
  if (!floatRevealed) { revealFloat(); return; } // 首次走 ready-to-show 那套
  floatPendingShow = true;
  floatWin.webContents.send('float:sync');
  // 兜底：渲染层没回（异常）也不能一直不显示
  setTimeout(() => { if (floatPendingShow) doShowFloat(); }, 120);
}

// 统一的隐藏入口：顺手取消「等回报再显示」，避免刚请求显示又立刻隐藏时被重新弹出来
function hideFloatWindow() {
  floatPendingShow = false;
  if (floatWin && !floatWin.isDestroyed()) floatWin.hide();
}

function createFloatWindow() {
  const { w, h } = floatSize();
  const { x, y } = floatPosition(w, h);
  floatRevealed = false;
  floatReady = false;
  floatSized = false;
  floatPendingShow = false;
  floatWin = new BrowserWindow({
    width: w,
    height: h,
    x, y,
    show: false, // 关键：先别显示
    title: '工位看盘浮窗',
    icon: APP_ICON,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    // 浮窗不可最小化：去掉标题栏最小化按钮与系统菜单项（skipTaskbar 下最小化后
    // 既没任务栏图标、又容易被误判成"已显示"，等于丢了）。注意「显示桌面」走的
    // ShowWindow(SW_MINIMIZE) 不看这个开关，真正的兜底是 doShowFloat() 里的 restore()。
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  floatWin.setOpacity(Number(getState().settings.floating.opacity ?? 88) / 100);
  floatWin.setMenu(null);                 // 无边框窗口不需要系统菜单
  // 右键落在拖动区（.card 是 -webkit-app-region: drag）时 Windows 会弹系统菜单，
  // 这里吃掉它、换成浮窗自己的菜单
  blockSystemMenu(floatWin, showFloatMenu);
  floatWin.loadFile(path.join(__dirname, 'float', 'float.html'));
  // 右键给一套自己的菜单，而不是系统的默认菜单
  floatWin.webContents.on('context-menu', (e) => {
    e.preventDefault();
    showFloatMenu();
  });
  floatWin.once('ready-to-show', () => { floatReady = true; revealFloat(); });
  // 兜底：万一 ready-to-show 没触发或渲染层一直没回报高度，也不能让窗口一直不可见
  setTimeout(() => { floatReady = true; floatSized = true; revealFloat(); }, 800);
  floatWin.on('closed', () => {
    floatWin = null;
    floatRevealed = false;
    floatReady = false;
    floatSized = false;
    floatPendingShow = false;
  });
}

// 浮窗右键菜单
let floatMenuAt = 0;
function showFloatMenu() {
  if (!floatWin || floatWin.isDestroyed()) return;
  // 一次右键可能同时触发 system-context-menu 与 context-menu，去重避免弹两层菜单
  const now = Date.now();
  if (now - floatMenuAt < 250) return;
  floatMenuAt = now;
  const st = getState();
  const menu = Menu.buildFromTemplate([
    { label: '立即刷新', click: () => refreshMarket('manual') },
    { label: '显示主窗口', click: () => showMainWindow() },
    { label: '设置…', click: () => openSettingsWindow() },
    { type: 'separator' },
    { label: '隐藏浮窗（Ctrl+Shift+M）', click: () => hideFloatWindow() },
    {
      label: st.settings.floating.enabled ? '停用浮窗' : '启用浮窗',
      click: () => {
        const next = !getState().settings.floating.enabled;
        const cur = getState();
        cur.settings.floating.enabled = next;
        store.set(cur);
        if (!next) hideFloatWindow();
        broadcastStore();
        if (next && (!floatWin || floatWin.isDestroyed())) createFloatWindow();
        else if (next) showExistingFloat();
      },
    },
    { type: 'separator' },
    { label: '退出工位看盘', click: () => { app.quitting = true; app.quit(); } },
  ]);
  menu.popup({ window: floatWin });
}

function showMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) createMainWindow();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

function toggleFloat() {
  if (floatWin && !floatWin.isDestroyed()) {
    if (floatShown()) {
      hideFloatWindow();
      return;
    }
    showExistingFloat();
    return;
  }
  // 显式点「浮窗」/热键时一律创建并显示（开启开关语义，不只受设置里的 enabled 限制）
  createFloatWindow();
  const st = getState();
  if (!st.settings.floating.enabled) {
    st.settings.floating.enabled = true;
    store.set(st);
  }
  broadcastStore();
}

// ---------- K 线独立窗口 ----------
// 独立 BrowserWindow，避免主窗口尺寸受限、出现滚动条；宽高可自由调整
let chartWin = null;
let chartStock = null;

function createChartWindow() {
  const win = new BrowserWindow(framedOptions({
    width: 780,
    height: 600,
    minWidth: 560,
    minHeight: 380,
    title: 'K线',
    icon: APP_ICON,
  }));
  win.loadFile(path.join(__dirname, 'chart', 'chart.html'));
  blockSystemMenu(win);
  win.on('closed', () => { if (chartWin === win) chartWin = null; });
  win.on('resize', () => scheduleWinState(win));
  win.on('move', () => scheduleWinState(win));
  return win;
}

function openChartWindow(stock) {
  chartStock = stock || null;
  if (!chartWin || chartWin.isDestroyed()) {
    chartWin = createChartWindow(); // 页面加载后由 chart.js 主动来取当前股票
    return;
  }
  if (chartWin.isMinimized()) chartWin.restore();
  chartWin.show();
  chartWin.focus();
  // 已加载完就直接推新数据；还在加载则等它自己取
  if (!chartWin.webContents.isLoading()) chartWin.webContents.send('chart:update', chartStock);
}

// ---------- 主题预览（设置窗口里切主题时实时联动所有窗口） ----------
// 不落盘：只是把「预览值」推给各窗口的渲染层。保存时 store 才真正变，
// 关掉设置窗口则推 null 让各窗口回落到 store 里的主题。
let themePreview = null;

function broadcastThemePreview(theme) {
  themePreview = theme || null;
  // 原生层（标题栏/滚动条/输入框）也要跟着预览，否则网页变了、系统控件还是旧色
  nativeTheme.themeSource = themePreview || ((getState().settings.main && getState().settings.main.theme) || 'system');
  for (const w of [mainWin, floatWin, chartWin, alertWin, settingsWin]) {
    if (w && !w.isDestroyed()) w.webContents.send('ui:theme-preview', { theme: themePreview });
  }
}

// ---------- 设置独立窗口 ----------
// 从主窗口的居中弹窗改成独立窗口：桌面软件的做法（属性页 / 设置窗），
// 也避免 430px 宽的主窗口里塞五组设置还要滚动。
let settingsWin = null;

function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow(framedOptions({
    width: 600,
    height: 430,
    minWidth: 520,
    minHeight: 380,
    title: '设置',
    icon: APP_ICON,
  }));
  settingsWin.loadFile(path.join(__dirname, 'settings', 'index.html'));
  blockSystemMenu(settingsWin);
  settingsWin.on('closed', () => {
    settingsWin = null;
    // 没保存就关掉：把预览撤销，各窗口回到 store 里的主题
    if (themePreview) broadcastThemePreview(null);
  });
  settingsWin.on('resize', () => scheduleWinState(settingsWin));
  settingsWin.on('move', () => scheduleWinState(settingsWin));
}

// ---------- 提醒独立窗口 ----------
let alertWin = null;
let alertStock = null;

function createAlertWindow() {
  const win = new BrowserWindow(framedOptions({
    width: 560,
    height: 740,
    minWidth: 460,
    minHeight: 480,
    title: '价格提醒',
    icon: APP_ICON,
  }));
  win.loadFile(path.join(__dirname, 'alert', 'alert.html'));
  blockSystemMenu(win);
  win.on('closed', () => { if (alertWin === win) alertWin = null; });
  win.on('resize', () => scheduleWinState(win));
  win.on('move', () => scheduleWinState(win));
  return win;
}

function openAlertWindow(stock) {
  alertStock = stock || null;
  if (!alertWin || alertWin.isDestroyed()) {
    alertWin = createAlertWindow(); // 页面加载后由 alert.js 主动来取当前股票
    return;
  }
  if (alertWin.isMinimized()) alertWin.restore();
  alertWin.show();
  alertWin.focus();
  if (!alertWin.webContents.isLoading()) alertWin.webContents.send('alert:update', alertStock);
}

// 托盘菜单：快捷键标签跟着真实注册结果走 —— 注册失败时还写着「Ctrl+Shift+M」，
// 用户按了没反应只会以为程序坏了
function trayMenuTemplate() {
  return [
    { label: '显示主窗口', click: () => showMainWindow() },
    { label: hotkeyAccel ? `显示/隐藏浮窗（${hotkeyAccel}）` : '显示/隐藏浮窗', click: toggleFloat },
    { type: 'separator' },
    { label: '立即刷新', click: () => refreshMarket('manual') },
    { label: '设置…', click: () => openSettingsWindow() },
    { type: 'separator' },
    {
      label: '退出', click: () => {
        app.quitting = true;
        app.quit();
      },
    },
  ];
}

function updateTrayMenu() {
  if (!tray) return;
  try { tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate())); } catch { /* 托盘已销毁 */ }
}

function createTray() {
  let trayIcon = nativeImage.createEmpty();
  try {
    const img = nativeImage.createFromPath(APP_ICON);
    if (!img.isEmpty()) trayIcon = img.resize({ width: 16, height: 16 });
  } catch { /* 用默认空图标兜底 */ }
  tray = new Tray(trayIcon);
  tray.setToolTip('工位看盘');
  updateTrayMenu();
  tray.on('click', () => {
    if (mainWin && mainWin.isVisible()) mainWin.hide();
    else if (mainWin) mainWin.show();
    else createMainWindow();
  });
}

// ---------- 列表行的操作（IPC 与右键菜单共用） ----------
function removeStockById(id) {
  const st = getState();
  const before = (st.stocks || []).length;
  st.stocks = st.stocks.filter((s) => s.id !== id);
  if (st.stocks.length === before) return false;
  st.updatedAt = new Date().toISOString();
  store.set(st);
  // 彻底清残留：行情缓存 + 提醒冷却里的旧 id，否则界面/托盘还留着影子
  lastQuotes.stockQuotes = (lastQuotes.stockQuotes || []).filter((q) => q.stockId !== id);
  alertCooldown.delete(id);
  priceHistory.delete(id);
  broadcastStore();
  broadcastMarket();
  refreshMarket('manual');
  return true;
}

function toggleIndexById(id, on) {
  if (!INDICES.some((i) => i.id === id)) throw new Error(`未知指数：${id}`);
  const st = getState();
  const cur = new Set(st.settings.indices.selected || []);
  if (on) cur.add(id);
  else cur.delete(id);
  st.settings.indices.selected = [...cur];
  st.updatedAt = new Date().toISOString();
  store.set(st);
  // 立刻把缓存里对应指数的行情/元数据同步掉，界面无需等下一次网络刷新
  const stockId = `index:${id}`;
  const keep = new Set([...cur].map((x) => `index:${x}`));
  lastQuotes = {
    ...lastQuotes,
    indexMeta: (lastQuotes.indexMeta || []).filter((m) => keep.has(m.stockId)),
    indexQuotes: (lastQuotes.indexQuotes || []).filter((q) => keep.has(q.stockId)),
  };
  if (on) {
    const def = INDICES.find((i) => i.id === id);
    if (def && !lastQuotes.indexMeta.some((m) => m.stockId === stockId)) {
      lastQuotes.indexMeta = [...lastQuotes.indexMeta, { stockId, code: def.code, name: def.name }];
    }
  }
  broadcastMarket();
  broadcastStore();
  refreshMarket('manual');
  return st.settings.indices.selected;
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('store:get', () => getState());
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('market:get', () => lastQuotes);
  ipcMain.handle('market:refresh', () => refreshMarket('manual'));
  // 时段状态：主动拉一次。
  // 推送只在时段「变化」时发生，而首次推送发生在首个 tick —— 那时页面还没加载完，
  // 消息会丢；不主动拉一次，标题栏的时段胶囊就会一直停在「--」。
  ipcMain.handle('session:get', () => buildSessionPayload());
  ipcMain.handle('diagnose', () => ({
    source: lastQuotes.source,
    updatedAt: lastQuotes.updatedAt,
    errors: lastQuotes.errors || [],
    stockCount: (getState().stocks || []).length,
    proxy: {
      mode: proxyStatus.mode,
      resolved: describeResolvedProxy(proxyStatus.resolved),
      error: proxyStatus.error,
    },
    hotkey: {
      accelerator: hotkeyWanted(),
      registered: !!hotkeyAccel,
      disabled: !hotkeyWanted(),
      error: hotkeyError,
    },
  }));
  ipcMain.handle('proxy:apply', () => applyProxy());
  // 连通性测试：真实请求三条行情通道（走当前代理设置），设置页里随手点一下就能知道通不通
  ipcMain.handle('proxy:test', async () => {
    const t0 = Date.now();
    const results = await connectivityTest();
    return {
      at: Date.now(),
      elapsedMs: Date.now() - t0,
      proxy: { mode: proxyStatus.mode, resolved: describeResolvedProxy(proxyStatus.resolved), error: proxyStatus.error },
      results,
    };
  });
  ipcMain.handle('update:check', () => checkForUpdates());
  // 更新状态是主进程单向推送（update:state），渲染层不主动拉取，所以这里不需要 handle
  ipcMain.handle('open:external', (_e, url) => {
    const safe = safeExternalUrl(url);
    if (!safe) throw new Error('只允许打开 github.com 的 https 链接');
    shell.openExternal(safe);
    return true;
  });
  ipcMain.handle('selftest', () => selfTest());
  ipcMain.handle('search', (_e, keyword) => searchStocks(String(keyword || '').trim(), 10));

  // ---------- 无边框窗口控制 ----------
  // 用 fromWebContents 反查发起方，这样主窗口 / K线 / 提醒窗口共用同一套处理，
  // 不用为每个窗口各注册一遍。
  ipcMain.handle('win:minimize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w) w.minimize();
    return true;
  });
  ipcMain.handle('win:close', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w) return true;
    // 主窗口收进托盘（不退出）；K线 / 提醒窗口是真的关掉，
    // 否则图表窗口的 5s/30s 定时刷新会在看不见的时候继续跑
    if (w === mainWin) w.hide();
    else w.close();
    return true;
  });
  ipcMain.handle('win:state', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    return { maximized: w ? isWinMaximized(w) : false };
  });
  ipcMain.on('win:resize', (e, payload) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    applyWinResize(w, payload);
  });

  // K 线 / 分时：按前端传回的自选描述（含 secid 线索的 sourceIds）取历史数据
  ipcMain.handle('kline:get', (_e, { stock, period, limit } = {}) => fetchKline(stock || {}, period, limit));
  ipcMain.handle('trends:get', (_e, stock) => fetchTrends(stock || {}));
  ipcMain.handle('detail:get', (_e, stock) => fetchStockDetail(stock || {}));
  ipcMain.handle('settings:open', () => { openSettingsWindow(); return true; });
  ipcMain.on('settings:preview-theme', (_e, theme) => {
    const t = theme === 'light' || theme === 'dark' ? theme : 'system';
    broadcastThemePreview(t);
  });
  ipcMain.handle('chart:open', (_e, stock) => { openChartWindow(stock); return true; });
  ipcMain.handle('chart:stock', () => chartStock);
  ipcMain.handle('alert:open', (_e, stock) => { openAlertWindow(stock); return true; });
  ipcMain.handle('alert:stock', () => alertStock);

  ipcMain.handle('stocks:add', (_e, item) => {
    const st = getState();
    const code = String(item.code || '').trim();
    if (!code) throw new Error('代码为空');
    // 期货的 secid 必须明确（搜索结果或 113.rb2612 形式），否则不知道该取哪个合约
    if (['FUT', 'SPOT'].includes(item.market) || ['futures', 'spot'].includes(item.securityType)) {
      const hasSecid = !!(item.sourceIds && item.sourceIds.eastmoney);
      if (!hasSecid && !/^\d{2,3}\.[A-Za-z0-9]+$/.test(code)) {
        throw new Error('期货 / 现货请用搜索添加，或输入完整代码（如 113.rb2612、122.XAU）');
      }
    }
    const exchange = item.exchange || 'SH';
    const market = item.market || 'CN';
    if (st.stocks.some((s) => s.code === code && s.exchange === exchange)) throw new Error('已在自选中');
    const stock = {
      id: `s${Date.now().toString(36)}${(stockSeq += 1).toString(36)}`,
      code,
      name: String(item.name || code),
      market,
      exchange,
      securityType: item.securityType || classifyCode(code).securityType,
      sourceIds: item.sourceIds || {},
      // 美股要记住交易所后缀（.oq/.n/.am），东财 secid 的市场号靠它推断
      usSuffix: item.usSuffix || '',
      order: st.stocks.length,
      badgeEnabled: true,
      alert: blankAlert(),
    };
    st.stocks.push(stock);
    st.updatedAt = new Date().toISOString();
    store.set(st);
    refreshMarket('manual');
    broadcastStore();
    return stock;
  });

  ipcMain.handle('stocks:remove', (_e, id) => removeStockById(id));

  // 行右键菜单：交给主进程弹原生菜单（比自绘菜单更像软件，键盘也能操作）
  ipcMain.handle('stock:menu', (e, id) => {
    const s = (getState().stocks || []).find((x) => x.id === id);
    if (!s) return false;
    const win = BrowserWindow.fromWebContents(e.sender) || mainWin;
    Menu.buildFromTemplate([
      { label: '查看 K 线 / 分时', click: () => openChartWindow(s) },
      { label: '价格提醒…', click: () => openAlertWindow(s) },
      { type: 'separator' },
      { label: '复制代码', click: () => clipboard.writeText(String(s.code)) },
      { type: 'separator' },
      { label: '从自选中移除', click: () => removeStockById(s.id) },
    ]).popup({ window: win });
    return true;
  });
  // 指数行右键：直接隐藏（等同于去「选择…」里取消勾选）
  ipcMain.handle('index:menu', (e, id) => {
    if (!INDICES.some((i) => i.id === id)) return false;
    const win = BrowserWindow.fromWebContents(e.sender) || mainWin;
    Menu.buildFromTemplate([
      { label: '隐藏该指数', click: () => toggleIndexById(id, false) },
    ]).popup({ window: win });
    return true;
  });

  ipcMain.handle('stocks:update-alert', (_e, { id, alert }) => {
    const st = getState();
    const s = st.stocks.find((x) => x.id === id);
    if (!s) throw new Error('找不到股票');
    s.alert = { ...s.alert, ...alert };
    st.updatedAt = new Date().toISOString();
    store.set(st);
    broadcastStore();
    return s;
  });

  // 拖拽排序：前端给出新的 id 顺序，主进程校验后重排
  ipcMain.handle('stocks:reorder', (_e, ids) => {
    const st = getState();
    st.stocks = applyOrder(st.stocks || [], ids);
    st.updatedAt = new Date().toISOString();
    store.set(st);
    broadcastStore();
    return st.stocks.map((s) => s.id);
  });

  ipcMain.handle('float:toggle', () => { toggleFloat(); return true; });
  ipcMain.handle('float:hide', () => { hideFloatWindow(); return true; });

  // 浮窗高度自适应：渲染完后由浮窗回报内容高度，窗口贴合内容
  ipcMain.on('float:resize', (e, rawH) => {
    if (!floatWin || floatWin.isDestroyed() || e.sender !== floatWin.webContents) return;
    const raw = Number(rawH);
    // 0 / NaN 是渲染中途的无效回报，必须在夹紧之前挡掉：
    // 否则会被夹到 80px 把窗口先缩小，下一帧再撑开，看起来就是闪一下
    if (!Number.isFinite(raw) || raw <= 0) return;
    floatSized = true; // 收到真实高度，首次显示的前提条件之一
    const h = Math.max(80, Math.min(560, Math.round(raw)));
    const [w, curH] = floatWin.getContentSize();
    // 尺寸变化一律在「显示之前」应用：先按真实高度定好，再 show，避免"出现→跳一下"
    if (Math.abs(curH - h) > 2) {
      floatWin.setContentSize(w, h);
      // 只夹紧垂直位置，水平位置保持用户拖到的地方；
      // 用「窗口所在的那块屏」而不是主屏，否则副屏上的浮窗会被拽回主屏
      const b = floatWin.getBounds();
      const wa = screen.getDisplayMatching(b).workArea;
      floatWin.setPosition(b.x, Math.min(Math.max(b.y, wa.y), wa.y + wa.height - h));
    }
    if (floatPendingShow) doShowFloat();
    else revealFloat();
  });

  // 指数拖拽排序：selected 的顺序即展示顺序
  ipcMain.handle('indices:reorder', (_e, ids) => {
    const st = getState();
    st.settings.indices.selected = applyIndexOrder(st.settings.indices.selected || [], ids);
    st.updatedAt = new Date().toISOString();
    store.set(st);
    broadcastStore();
    return st.settings.indices.selected;
  });

  // 指数单选原子切换（主进程单线程读改写，前端连点再快也不丢操作；
  // 之前前端先 getStore 再算集合，连点两次必丢一次）
  ipcMain.handle('indices:toggle', (_e, { id, on }) => toggleIndexById(id, on));

  ipcMain.handle('settings:update', async (_e, patch) => {
    const st = getState();
    const old = st.settings;
    st.settings = {
      ...old,
      ...patch,
      main: { ...old.main, ...(patch.main || {}) },
      alerts: { ...old.alerts, ...(patch.alerts || {}) },
      indices: { ...old.indices, ...(patch.indices || {}) },
      floating: { ...old.floating, ...(patch.floating || {}) },
      network: { ...old.network, ...(patch.network || {}) },
    };
    st.updatedAt = new Date().toISOString();
    store.set(st);
    if (patch.network) await applyProxy();
    if (patch.floating && 'hotkey' in patch.floating) registerHotkey();
    if (patch.main && 'theme' in patch.main) {
      // 保存后主题以 store 为准：清掉预览，各窗口自动跟随
      if (themePreview) broadcastThemePreview(null);
      applyNativeTheme();
    }
    if (floatWin && !floatWin.isDestroyed()) {
      floatWin.setOpacity(Number(st.settings.floating.opacity ?? 88) / 100);
      // 只有「位置/宽度」这类布局设置变了才把浮窗挪回设定角落；
      // 否则用户把浮窗拖到哪，改一下刷新间隔就被拽回右下角，很恼人
      const fl = patch.floating || {};
      if ('position' in fl || 'width' in fl) {
        const { x, y } = floatPosition(floatWin.getBounds().width, floatWin.getBounds().height);
        floatWin.setPosition(x, y);
      }
      const wasEnabled = !!(old.floating && old.floating.enabled);
      if (!st.settings.floating.enabled) hideFloatWindow();
      // 仅当「关→开」时才主动显示：临时隐藏过的浮窗（Esc/热键）不会因保存设置而弹回来
      else if (!wasEnabled) showExistingFloat();
    } else if (st.settings.floating.enabled) {
      // 之前关掉过浮窗（窗口未创建），这里重新打开设置要能把它建出来
      createFloatWindow();
    }
    // 设置窗口是即时生效的：只有影响轮询/数据的项才重启调度与补刷一次，
    // 否则切个通知开关也要打一轮行情，纯浪费。
    if (patch.main) restartPoll();
    broadcastStore();
    if (patch.main || patch.indices || patch.network) refreshMarket('manual');
    return { settings: st.settings, hotkey: { registered: !!hotkeyAccel, error: hotkeyError } };
  });

  ipcMain.handle('notify:test', () => {
    // 通知卡片的表头已经是应用名（AppUserModelID），标题再写一遍就重复了
    const ok = showNotification('提醒通道测试', '通知已送达；价格提醒会以这种形式弹出。');
    return { ok, message: ok ? '' : '当前系统不支持通知，请检查 Windows 通知设置' };
  });
}

function broadcastStore() {
  const st = getState();
  // 与 broadcastMarket 保持一致：窗口销毁瞬间（close 已触发但引用还没置空）send 会抛错
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('store:changed', st);
  if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('store:changed', st);
  if (chartWin && !chartWin.isDestroyed()) chartWin.webContents.send('store:changed', st);
  if (alertWin && !alertWin.isDestroyed()) alertWin.webContents.send('store:changed', st);
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('store:changed', st);
}

// 启动时先把指数名单广播出去（不等慢速行情回来，界面秒出中文名）
function broadcastIndexMetaNow() {
  const selected = (getState().settings.indices && getState().settings.indices.selected) || [];
  lastQuotes.indexMeta = INDICES.filter((i) => selected.includes(i.id))
    .map((i) => ({ stockId: `index:${i.id}`, code: i.code, name: i.name }));
  broadcastMarket();
}

// ---------- 启动 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
    }
  });

  ensureToastIdentity();

  app.whenReady().then(async () => {
    // 去掉默认应用菜单：否则按 Alt 会弹出原生 File / Edit 菜单条，跟这个托盘小工具不搭
    Menu.setApplicationMenu(null);
    registerIpc();
    applyNativeTheme(); // 先定好深浅色，再开窗口，免得标题栏先白一下
    // 系统深浅色切换不用额外通知：渲染层自己监听 prefers-color-scheme 的 change 事件
    // 先把网络层准备好（net.fetch + 代理策略），再发第一批行情
    await setupNetwork();
    createMainWindow();
    if (getState().settings.floating.enabled) createFloatWindow();
    createTray();
    registerHotkey();
    // 休眠唤醒、锁屏解锁后 Windows 偶发丢掉全局热键，醒来补一次（已注册则跳过）
    powerMonitor.on('resume', () => { registerHotkey(); });
    startBadgeRotate();
    broadcastIndexMetaNow();
    // 先拉一次（哪怕已收盘，也让界面立刻有上一笔收盘价），再交给交易时段调度
    refreshMarket('init');
    restartPoll();
    maybeAutoCheckUpdate();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    // Windows：全关也不退出，留托盘
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (smartTimer) clearTimeout(smartTimer);
    if (badgeRotateTimer) clearInterval(badgeRotateTimer);
  });
}

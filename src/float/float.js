// 工位看盘 - 浮窗逻辑（透明置顶）
// 结构：顶栏（更新时间 + 涨跌家数）→ 指数横排卡片 → 个股列表
let state = null;
let market = { stockQuotes: [], indexQuotes: [] };
let lastHeight = 0;

// 内容高度回报给主进程，让窗口贴合内容（否则底部透明区会挡住下方窗口的点击）。
// 必须同步测量，不能包在 requestAnimationFrame 里：窗口隐藏时 Chromium 会节流/暂停 rAF，
// 隐藏期间的高度就不会上报，重新显示时才补一次 resize —— 表现就是「打开浮窗闪一下」。
// innerHTML 写完后 getBoundingClientRect 会强制同步布局，读到的就是最新高度。
// force=true 时无条件回报（主进程在「显示前」会主动要一次高度，用来把尺寸定好再 show）
function syncHeight(force) {
  const card = document.querySelector('.card');
  if (!card) return;
  const h = Math.ceil(card.getBoundingClientRect().height);
  if (h > 40 && (force || Math.abs(h - lastHeight) > 2)) {
    lastHeight = h;
    window.gongwei.floatResize(h);
  }
}

// 指数中英文映射（前端内置兜底，名字显示不再依赖主进程推送）
const INDEX_NAMES = {
  shanghai: '上证指数', shenzhen: '深证成指', chinext: '创业板指',
  csi300: '沪深300', csi500: '中证500', csi1000: '中证1000', csi2000: '中证2000',
  sse50: '上证50', szse50: '深证50', bse50: '北证50',
  star50: '科创50', star100: '科创100', starcomposite: '科创综指', chinext50: '创业板50',
};

async function boot() {
  state = await window.gongwei.getStore();
  market = await window.gongwei.getMarket();
  render();
  window.gongwei.onMarket((m) => { market = m; render(); });
  window.gongwei.onStore((s) => { state = s; render(); });
  // 主进程在「显示前」要一次同步：先重算 DOM，再无条件回报高度，
  // 让窗口在隐藏状态下就调到最终尺寸，show 之后不会再 resize（消除打开时的闪动）
  window.gongwei.onFloatSync(() => render(true));
  window.gongwei.onThemePreview((t) => { themePreview = t || null; applyFloatTheme(); });
  window.gongwei.onAlert(() => {
    const card = document.querySelector('.card');
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.gongwei.hideFloat();
  });
}

// 期货这类精度不固定的品种，按接口给的原样显示
function priceText(q, ok) {
  if (!ok || !Number.isFinite(q.latestPrice)) return '--';
  if (q.decimals === null) return String(q.latestPrice);
  return q.latestPrice.toFixed(Number.isInteger(q.decimals) ? q.decimals : 2);
}

function pctText(v, ok) {
  if (!ok) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

// 结构签名：自选/指数集合没变时只改数字，不重建 DOM。
// 每 2 秒把整个 innerHTML 重建一次会让浮窗整块重绘，看起来就是「闪一下」。
let lastSig = '';

// 上一轮价格：浮窗同样做跳动高亮
const lastPriceById = new Map();
function flashTick(el, up) {
  if (!el) return;
  if (state && state.settings && state.settings.main && state.settings.main.tickFlash === false) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cls = up ? 'tick-up' : 'tick-down';
  el.classList.remove('tick-up', 'tick-down');
  void el.offsetWidth;
  el.classList.add(cls);
  clearTimeout(el._tickT);
  el._tickT = setTimeout(() => el.classList.remove(cls), 480);
}

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function render(forceSync) {
  if (!state) return;
  applyFloatTheme();
  setText(document.getElementById('time'), '更新 ' + (market.updatedAt
    ? new Date(market.updatedAt).toLocaleTimeString('zh-CN', { hour12: false })
    : '--:--:--'));

  const stockById = new Map((market.stockQuotes || []).map((q) => [q.stockId, q]));
  const metaById = new Map((market.indexMeta || []).map((m) => [m.stockId, m]));
  const idxById = new Map((market.indexQuotes || []).map((q) => [q.stockId, q]));

  // 顶栏右侧：涨跌家数
  let up = 0;
  let down = 0;
  for (const s of state.stocks) {
    if (s.badgeEnabled === false) continue;
    const q = stockById.get(s.id);
    if (q && q.ok) (q.changePercent >= 0 ? up++ : down++);
  }
  setText(document.getElementById('stat'), (up + down) ? `涨${up} 跌${down}` : '');

  // 指数：以勾选为准横排渲染（与主界面同一套逻辑，行情只负责填数值）
  const selected = state.settings.indices.floatingVisible ? (state.settings.indices.selected || []).slice(0, 8) : [];
  const stocks = state.stocks.filter((s) => s.badgeEnabled !== false).slice(0, 10);

  // 结构没变就只更新数字（避免整块重绘带来的闪烁）
  const sig = [selected.join(','), stocks.map((s) => s.id).join(','), state.stocks.length].join('|');
  const rebuild = sig !== lastSig;
  if (rebuild) lastSig = sig;

  const idxBox = document.getElementById('idx');
  if (rebuild) {
    idxBox.innerHTML = '';
    for (const id of selected) {
      const card = document.createElement('div');
      card.className = 'idx-card';
      card.dataset.index = id;
      card.innerHTML = '<div class="idx-name"></div><div class="idx-price"></div><div class="idx-pct"></div>';
      idxBox.appendChild(card);
    }
  }
  for (const card of idxBox.children) {
    const id = card.dataset.index;
    if (!id) continue;
    const stockId = `index:${id}`;
    const q = idxById.get(stockId);
    const meta = metaById.get(stockId);
    const ok = !!(q && q.ok);
    const name = (q && q.name) || (meta && meta.name) || INDEX_NAMES[id] || id;
    const pct = ok ? q.changePercent : 0;
    setText(card.querySelector('.idx-name'), name);
    setText(card.querySelector('.idx-price'), priceText(q, ok));
    const pctEl = card.querySelector('.idx-pct');
    setText(pctEl, pctText(pct, ok));
    const tone = `idx-pct ${!ok || pct === 0 ? 'flat' : (pct > 0 ? 'up' : 'down')}`;
    if (pctEl.className !== tone) pctEl.className = tone;
  }

  // 个股
  const list = document.getElementById('list');
  if (rebuild) {
    list.innerHTML = '';
    if (!stocks.length) {
      list.innerHTML = `<div class="empty">${state.stocks.length ? '个股还没开启浮窗显示' : '还没有自选股'}</div>`;
    }
    for (const s of stocks) {
      const div = document.createElement('div');
      div.className = 'line';
      div.dataset.stock = s.id;
      div.innerHTML = '<span class="name"></span><strong></strong><em></em>';
      list.appendChild(div);
    }
  }
  for (const div of list.querySelectorAll('.line')) {
    const s = stocks.find((x) => x.id === div.dataset.stock);
    if (!s) continue;
    const q = stockById.get(s.id);
    const ok = !!(q && q.ok);
    const pct = ok ? q.changePercent : 0;
    setText(div.querySelector('.name'), s.name);
    const priceEl = div.querySelector('strong');
    const prev = lastPriceById.get(s.id);
    const now = ok ? q.latestPrice : NaN;
    if (Number.isFinite(prev) && Number.isFinite(now) && now !== prev) flashTick(priceEl, now > prev);
    if (Number.isFinite(now)) lastPriceById.set(s.id, now);
    setText(priceEl, priceText(q, ok));
    const em = div.querySelector('em');
    setText(em, pctText(pct, ok));
    const tone = !ok || pct === 0 ? 'flat' : (pct > 0 ? 'up' : 'down');
    if (em.className !== tone) em.className = tone;
  }
  syncHeight(forceSync);
}

let themePreview = null; // 设置窗口里的主题预览（不落盘）
function applyFloatTheme() {
  const t = themePreview || state.settings.main.theme;
  const dark = t === 'dark' || (t !== 'light' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  // 主题挂在 <html> 上，和主窗口/K线/提醒窗口共用同一套变量（shared/theme.css）
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function escapeHtml(s) {
  return String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

boot();

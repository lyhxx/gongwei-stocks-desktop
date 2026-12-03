// 工位看盘 - 主窗口逻辑
let state = null;
let market = { stockQuotes: [], indexQuotes: [] };
let session = null; // 交易时段状态（交易中/午休/已收盘/周末/节假日）

const $ = (id) => document.getElementById(id);

function fmt(n, d = 2) {
  if (!Number.isFinite(Number(n))) return '--';
  return Number(n).toFixed(d);
}

// 值没变就别碰 DOM：给 textContent 赋相同字符串也会替换文本节点，白白触发一次重绘
function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function quoteOf(stockId) {
  return market.stockQuotes.find((q) => q.stockId === stockId)
    || market.indexQuotes.find((q) => q.stockId === stockId);
}

// 品种标签：股票不显示，基金/可转债/板块/港美股给个小标记，避免把 ETF 当股票看
function typeLabel(item) {
  if (!item) return '';
  const t = item.securityType || 'stock';
  if (t === 'fund') return /^(16\d{4}|(?:501|502|506)\d{3})$/.test(item.code) ? 'LOF' : 'ETF';
  if (t === 'bond') return '债';
  if (t === 'board') return '板';
  if (t === 'futures') return '期';
  if (t === 'spot') return '现';
  if (t === 'index') return '指';
  if (item.market === 'HK') return '港';
  if (item.market === 'US') return '美';
  if (item.market === 'KR') return '韩';
  if (item.market === 'GLOBAL') return '外';
  return '';
}

// 价格小数位：优先用行情给的精度（东财 f59），否则按品种兜底
function fmtQuotePrice(q, fallback = 2) {
  if (!q || !q.ok || !Number.isFinite(q.latestPrice)) return '--';
  // decimals === null：期货这类精度不固定的品种，按接口给的原样显示（3082 / 783.7），不补零
  if (q.decimals === null) return String(q.latestPrice);
  return q.latestPrice.toFixed(Number.isInteger(q.decimals) ? q.decimals : fallback);
}

// 涨跌配色：涨红、跌绿、平盘中性（0.00% 标红会误导，A 股软件也是灰的）
function pctTone(pct, hasQ) {
  if (!hasQ) return 'pct-flat';
  if (pct > 0) return 'pct-up';
  if (pct < 0) return 'pct-down';
  return 'pct-flat';
}

// 涨跌额：新浪/腾讯通道偶尔没有该字段，缺就显示 '--' 而不是 NaN
function fmtChangeAmount(q) {
  if (!q || !q.ok || !Number.isFinite(q.changeAmount)) return '--';
  if (q.decimals === null) return `${q.changeAmount >= 0 ? '+' : ''}${q.changeAmount}`;
  const d = Number.isInteger(q.decimals) ? q.decimals : 2;
  return `${q.changeAmount >= 0 ? '+' : ''}${q.changeAmount.toFixed(d)}`;
}

async function boot() {
  state = await window.gongwei.getStore();
  market = await window.gongwei.getMarket();
  try {
    $('appVer').textContent = 'v' + (await window.gongwei.getVersion());
  } catch { /* 忽略 */ }
  renderAll();
  window.gongwei.onMarket((m) => { market = m; updateMarketUI(); });
  window.gongwei.onStore((s) => { state = s; renderAll(); });
  window.gongwei.onUpdateState((u) => renderUpdateBadge(u));
  window.gongwei.onSession((s) => { session = s; renderStatus(); renderSessionPill(); });
  // 推送只在时段变化时发生，首次推送可能早于页面加载完成而丢失 —— 主动拉一次补上
  if (window.gongwei.getSession) {
    window.gongwei.getSession()
      .then((s) => { if (s) { session = s; renderStatus(); renderSessionPill(); } })
      .catch(() => { /* 忽略 */ });
  }
  window.gongwei.onAlert((p) => {
    const channels = state.settings.alerts.channels || [];
    if (channels.includes('sound')) beep();
    renderStatus(`提醒：${p.hits.map((h) => h.stockName).join('、')}`);
  });

  $('btnRefresh').onclick = () => window.gongwei.refreshMarket();
  $('btnFloat').onclick = () => window.gongwei.toggleFloat();
  // 更多菜单：次要操作折叠，点击展开
  $('btnMore').onclick = (e) => {
    e.stopPropagation();
    $('moreMenu').hidden = !$('moreMenu').hidden;
  };
  document.addEventListener('click', (e) => {
    if (!$('moreMenu').hidden && !$('moreMenu').contains(e.target)) $('moreMenu').hidden = true;
  });
  const closeMore = () => { $('moreMenu').hidden = true; };
  $('btnOpenSettings').onclick = () => { closeMore(); window.gongwei.openSettings(); };
  $('btnGoSelftest').onclick = () => { closeMore(); openSelftest(); };
  $('btnCheckUpdate').onclick = () => { closeMore(); checkUpdate(); };
  $('modalClose').onclick = closeModal;
  $('modalOverlay').addEventListener('mousedown', (e) => {
    if (e.target === $('modalOverlay')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modalOverlay').hidden) closeModal();
  });
  // 输入自动联想：停 400ms 自动搜（代码/名称/拼音缩写），上下键选择，回车添加
  let searchTimer = null;
  $('kw').addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { doSearch(); }, 400);
  });
  $('kw').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (searchTimer) clearTimeout(searchTimer);
      if (!$('suggest').hidden && suggestActive >= 0) pickSuggest(suggestActive);
      else doSearch();
    } else {
      onSuggestKey(e);
    }
  });
  $('kw').addEventListener('blur', () => { setTimeout(() => closeSuggest(), 150); });
  $('btnIndicesManage').onclick = toggleIndicesManage;
  bindListInteractions();
  applyTheme();
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  }
  // 设置窗口里切主题 → 主窗口实时跟随（保存前只是预览）
  window.gongwei.onThemePreview((t) => { themePreview = t || null; applyTheme(); });
}

// 主题：system 跟随系统，light/dark 强制（深色最适合摸鱼）
// themePreview 是设置窗口里切主题时的临时值（不落盘）—— 四个窗口要一起变，
// 否则「切了深色只有设置窗口变」看起来像坏了。
let themePreview = null;
function resolveTheme(t) {
  if (t === 'dark') return 'dark';
  if (t === 'light') return 'light';
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function effectiveTheme() {
  return resolveTheme(themePreview || (state && state.settings.main.theme));
}
function applyTheme() {
  document.documentElement.dataset.theme = effectiveTheme();
}

// 指数管理：12 选 N，多选框即改即存
let indicesManageOpen = false;
function toggleIndicesManage() {
  indicesManageOpen = !indicesManageOpen;
  $('indicesManage').hidden = !indicesManageOpen;
  if (indicesManageOpen) paintIndicesManage();
}
function paintIndicesManage() {
  const box = $('indicesManage');
  box.innerHTML = '';
  const selected = new Set(state.settings.indices.selected || []);
  for (const id of Object.keys(INDEX_NAMES)) {
    const lab = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selected.has(id);
    cb.onchange = async () => {
      // 直接调主进程原子切换，不在前端算集合（连点竞态已修）
      try {
        await window.gongwei.toggleIndex(id, cb.checked);
      } catch (e) {
        toast(`切换失败：${e.message}`);
      }
      state = await window.gongwei.getStore();
      renderAll();
      paintIndicesManage();
    };
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(INDEX_NAMES[id]));
    box.appendChild(lab);
  }
}

let lastSelftest = null;
async function runSelftest() {
  const btn = $('btnSelftest');
  const box = $('selftestResult');
  btn.disabled = true;
  $('btnCopySelftest').disabled = true;
  box.innerHTML = '<p class="hint">自检中（8 条并行，约 10 秒）…</p>';
  try {
    lastSelftest = await window.gongwei.selftest();
    const pass = lastSelftest.results.filter((r) => r.ok).length;
    box.innerHTML = `<p class="hint">完成：${pass}/${lastSelftest.results.length} 通过 · ${new Date(lastSelftest.at).toLocaleTimeString('zh-CN', { hour12: false })}</p>`
      + lastSelftest.results.map((r) => `
        <div class="probe ${r.ok ? 'pass' : 'fail'}">
          <span class="dot"></span>
          <div><strong>${escapeHtml(r.name)}</strong><br/><small>${escapeHtml(r.detail)} · ${r.ms}ms</small></div>
        </div>`).join('');
    $('btnCopySelftest').disabled = false;
  } catch (e) {
    box.innerHTML = `<p class="hint">自检失败：${escapeHtml(e.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
}

async function copySelftest() {
  if (!lastSelftest) return;
  const text = JSON.stringify(lastSelftest, null, 1);
  try {
    await navigator.clipboard.writeText(text);
    toast('自检结果已复制');
  } catch {
    toast('复制失败，请手动截图', 3000);
  }
}

function renderAll() {
  applyTheme();
  renderStocks();
  renderIndices();
  renderStatus();
  renderSessionPill();
  renderBreadth();
  // 注意：管理面板只在打开/勾选时手动画，不跟随轮询重绘（否则复选框每 3 秒重建，点不开也关不上）
}

// 行情 tick 只原地更新数值，不重建 DOM（否则展开态/输入焦点每几秒就被冲掉）
function updateMarketUI() {
  updateStocksQuotes();
  updateIndicesValues();
  renderStatus();
  renderSessionPill();
  renderBreadth();
}

// 标题栏的涨跌家数：一眼看今天手里是红多还是绿多
function renderBreadth() {
  const el = $('breadth');
  if (!el) return;
  let up = 0;
  let down = 0;
  for (const q of (market.stockQuotes || [])) {
    if (!q || !q.ok || !Number.isFinite(q.changePercent)) continue;
    if (q.changePercent >= 0) up += 1; else down += 1;
  }
  setText(el, (up + down) ? `涨${up} 跌${down}` : '');
}

// 上一轮显示的价格：用来判断「这一下是涨还是跌」
const lastPriceById = new Map();

function tickFlashOn() {
  if (!state || !state.settings || !state.settings.main) return false;
  if (state.settings.main.tickFlash === false) return false;
  // 系统开了「减少动态效果」就别闪
  return !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

// 数字变了才闪：加类 → 强制回流重启动画 → 到点摘掉
function flashTick(el, up) {
  if (!el || !tickFlashOn()) return;
  const cls = up ? 'tick-up' : 'tick-down';
  el.classList.remove('tick-up', 'tick-down');
  void el.offsetWidth;
  el.classList.add(cls);
  clearTimeout(el._tickT);
  el._tickT = setTimeout(() => el.classList.remove(cls), 480);
}

function updateStocksQuotes() {
  if (!state) return;
  for (const s of state.stocks) {
    const el = document.querySelector(`[data-stock="${s.id}"]`);
    if (!el) continue;
    const q = quoteOf(s.id);
    const hasQ = q && q.ok;
    const pct = hasQ ? q.changePercent : 0;
    const priceEl = el.querySelector('.price');
    const chgEl = el.querySelector('.chg');
    const pillEl = el.querySelector('.pill');
    if (priceEl) {
      const prev = lastPriceById.get(s.id);
      const now = q && q.ok ? q.latestPrice : NaN;
      if (Number.isFinite(prev) && Number.isFinite(now) && now !== prev) flashTick(priceEl, now > prev);
      if (Number.isFinite(now)) lastPriceById.set(s.id, now);
      setText(priceEl, fmtQuotePrice(q));
    }
    if (chgEl) {
      setText(chgEl, fmtChangeAmount(q));
      const c = q && q.ok ? q.changeAmount : NaN;
      chgEl.classList.toggle('up', Number.isFinite(c) && c > 0);
      chgEl.classList.toggle('down', Number.isFinite(c) && c < 0);
    }
    if (pillEl) {
      setText(pillEl, hasQ ? `${pct > 0 ? '+' : ''}${fmt(pct)}%` : '--');
      const tone = `pill ${pctTone(pct, hasQ)}`;
      if (pillEl.className !== tone) pillEl.className = tone;
    }
  }
}

function updateIndicesValues() {
  if (!state) return;
  const byId = new Map((market.indexQuotes || []).map((q) => [q.stockId, q]));
  document.querySelectorAll('#indices .idx-card').forEach((card) => {
    const id = card.getAttribute('data-index');
    const q = byId.get(id);
    if (!q || !q.ok) return;
    const up = q.changePercent >= 0;
    const priceEl = card.querySelector('.idx-price');
    const chgEl = card.querySelector('.idx-chg');
    if (priceEl) setText(priceEl, q.decimals === null ? String(q.latestPrice) : fmt(q.latestPrice, Number.isInteger(q.decimals) ? q.decimals : 2));
    if (chgEl) {
      setText(chgEl, `${q.changePercent > 0 ? '+' : ''}${fmt(q.changePercent)}%`);
      chgEl.classList.toggle('pct-up', up);
      chgEl.classList.toggle('pct-down', !up);
    }
  });
}

function renderStatus(text) {
  const el = $('status');
  const nErr = (market.errors || []).length;
  const live = !market.updatedAt ? 'idle' : (nErr ? 'warn' : 'ok');
  // 状态灯在标题栏里（点它看诊断），这里只管文字与异常喇叭
  const dot = $('btnStatusDot');
  if (dot) {
    dot.className = `live-dot ${live}`;
    dot.onclick = () => showDiagnose();
    dot.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showDiagnose(); } };
  }
  if (text) { el.innerHTML = `<span class="warn-text">${escapeHtml(text)}</span>`; return; }
  const t = market.updatedAt ? new Date(market.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--';
  // 非交易时段直接标出来，用户就知道"数据不动是正常的"，而不是以为软件坏了
  const stopped = session && session.label && !session.trading;
  const sessionText = stopped ? ` · ${escapeHtml(session.label)}` : '';
  // 状态栏每 2 秒都会「变」一次（时钟），整块 innerHTML 重建会让整条栏抖一下；
  // 这里只建一次结构，之后只改真正变化的那个文本
  if (!el.querySelector('#segTime')) {
    el.innerHTML = '<span class="seg" id="segTime"></span><span class="seg" id="segSource"></span><span class="seg" id="segCount"></span>';
  }
  setText(el.querySelector('#segTime'), `更新 ${t}`);
  setText(el.querySelector('#segSource'), `${market.source || 'none'}${stopped ? ` · ${session.label}` : ''}`);
  setText(el.querySelector('#segCount'), `共${state.stocks.length}只`);
  // 有异常再挂一个黄色小喇叭，更醒目
  if (nErr) {
    const horn = document.createElement('button');
    horn.id = 'errHorn';
    horn.className = 'horn';
    horn.title = '有异常，点击查看';
    horn.textContent = `⚠${nErr}`;
    horn.onclick = (e) => { e.stopPropagation(); showDiagnose(); };
    el.appendChild(document.createTextNode(' '));
    el.appendChild(horn);
  }
}

// 标题栏的状态胶囊：交易时段一眼可见（集合竞价 / 午间休市 / 美股周末休市 …）
function renderSessionPill() {
  const pill = $('sessionPill');
  if (!pill) return;
  const label = session && session.label ? session.label : '--';
  setText(pill, label);
  const trading = !!(session && session.trading);
  const err = (market.errors || []).length > 0;
  pill.className = `pill-session ${trading ? (err ? 'warn' : 'live') : 'rest'}`;
  // 悬停显示三个市场各自的状态（胶囊只能显示一条，其余的放在提示里）
  if (session) {
    const parts = [];
    if (session.cn) parts.push(`A股：${session.cn.label}`);
    if (session.hk) parts.push(`港股：${session.hk.label}`);
    if (session.us) parts.push(`美股：${session.us.label}`);
    if (session.kr) parts.push(`韩股：${session.kr.label}`);
    pill.title = parts.join('\n');
  }
}

// 行情全挂时给一句人话解释，避免用户面对一串 timeout 发懵
function diagnoseHint(d) {
  const errs = d.errors || [];
  if (!errs.length) return '';
  if (d.source && d.source !== 'none') return '';
  const allFail = errs.length >= 2;
  const timeouts = errs.filter((e) => /timeout/i.test(e)).length;
  if (allFail && timeouts >= 2) {
    return '所有通道同时超时，基本可以判定是网络问题：断网、切换网络中，或公司网络/代理拦截了行情站点。等网络恢复会自动重连，也可点「接口自检」逐条确认。';
  }
  if (errs.some((e) => /no ok rows|empty data/i.test(e))) {
    return '有通道能连上但没有数据，通常是非交易时段停牌/休市，或该指数只有单一通道支持。';
  }
  return '部分通道失败，其余通道会自动补上；若数字正常显示可忽略。';
}

async function showDiagnose() {
  let d;
  try {
    d = await window.gongwei.diagnose();
  } catch (e) {
    toast(`诊断失败：${e.message}`);
    return;
  }
  // 没有报错时别套"警告"样式，否则看着像出了问题
  const errs = d.errors && d.errors.length
    ? d.errors.map((e) => `<div class="diag-err">${escapeHtml(e)}</div>`).join('')
    : '<div class="diag-ok">各通道暂无报错</div>';
  const hint = diagnoseHint(d);
  const px = d.proxy || {};
  const hk = d.hotkey || {};
  const pxMode = { system: '跟随系统', direct: '不使用', manual: '手动' }[px.mode] || px.mode || '-';
  openModal('诊断', '', `
    <div class="diag-row"><span>行情来源</span><strong>${escapeHtml(d.source || 'none')}</strong></div>
    <div class="diag-row"><span>更新时间</span><strong>${d.updatedAt ? new Date(d.updatedAt).toLocaleString('zh-CN') : '无'}</strong></div>
    <div class="diag-row"><span>自选数量</span><strong>${d.stockCount}只</strong></div>
    <div class="diag-row"><span>代理模式</span><strong>${escapeHtml(pxMode)}</strong></div>
    <div class="diag-row"><span>实际走向</span><strong>${escapeHtml(px.resolved || '未知')}</strong></div>
    <div class="diag-row"><span>浮窗快捷键</span><strong>${escapeHtml(hk.disabled ? '已关闭' : `${String(hk.accelerator || '-').replace(/CommandOrControl/g, 'Ctrl')}${hk.registered ? '（已注册）' : '（未注册）'}`)}</strong></div>
    ${hk.error ? `<div class="diag-err">${escapeHtml(hk.error)}</div>` : ''}
    ${px.error ? `<div class="diag-err">代理配置有问题：${escapeHtml(px.error)}</div>` : ''}
    <div class="diag-errs">${errs}</div>
    ${hint ? `<p class="hint diag-hint">${escapeHtml(hint)}</p>` : ''}
    <button id="btnCopyDiagnose">复制结果</button>`);
  $('btnCopyDiagnose').onclick = async () => {
    const text = JSON.stringify(d, null, 1);
    try {
      await navigator.clipboard.writeText(text);
      toast('诊断结果已复制');
    } catch {
      toast('复制失败，请手动截图', 3000);
    }
  };
}

// ---- 二级弹窗（设置 / 自检统一入口，底部不再另起区） ----
function openModal(title, bodyClass, html) {
  $('modalTitle').textContent = title;
  const body = $('modalBody');
  body.className = 'modal-body ' + bodyClass;
  body.innerHTML = html;
  $('modalOverlay').hidden = false;
  document.body.classList.add('modal-open');
  const first = body.querySelector('input, select, button');
  if (first) first.focus();
}
function closeModal() {
  $('modalOverlay').hidden = true;
  document.body.classList.remove('modal-open');
}

function openSelftest() {
  openModal('接口自检', 'selftest', `
    <p class="hint">在你本机实测每条行情/搜索接口，通不通、慢不慢一目了然。没数据时先跑这个。</p>
    <div class="row">
      <button id="btnSelftest" class="primary">开始自检</button>
      <button id="btnCopySelftest" disabled>复制结果</button>
    </div>
    <div id="selftestResult"></div>`);
  $('btnSelftest').onclick = runSelftest;
  $('btnCopySelftest').onclick = copySelftest;
}

// ---- 检查更新 ----
function renderUpdateBadge(u) {
  const el = $('updateBadge');
  if (!el) return;
  if (u && u.hasUpdate) {
    el.hidden = false;
    el.textContent = `发现新版本 v${u.latest}`;
    el.onclick = () => showUpdateModal(u);
  } else {
    el.hidden = true;
    el.textContent = '';
  }
}

function showUpdateModal(u) {
  const rows = [
    `<div class="diag-row"><span>当前版本</span><strong>v${escapeHtml(u.current)}</strong></div>`,
    `<div class="diag-row"><span>最新版本</span><strong>v${escapeHtml(u.latest)}</strong></div>`,
  ].join('');
  const notes = u.notes
    ? `<pre class="update-notes">${escapeHtml(u.notes.split('\n').slice(0, 40).join('\n'))}</pre>`
    : '';
  openModal('发现新版本', '', `
    ${rows}
    ${notes}
    <div class="update-actions">
      <button id="btnOpenRelease" class="primary">打开发布页</button>
      <button id="btnOpenDownload" ${u.asset ? '' : 'hidden'}>直接下载</button>
    </div>`);
  $('btnOpenRelease').onclick = () => window.gongwei.openExternal(u.url);
  if (u.asset) {
    $('btnOpenDownload').onclick = () => window.gongwei.openExternal(u.asset.url);
  }
}

async function checkUpdate() {
  const el = $('updateBadge');
  if (el) { el.hidden = false; el.textContent = '正在检查更新…'; el.onclick = null; }
  let u;
  try {
    u = await window.gongwei.checkUpdate();
  } catch (e) {
    if (el) { el.hidden = true; el.textContent = ''; }
    toast(`检查更新失败：${e.message}`, 4000);
    return;
  }
  renderUpdateBadge(u);
  if (u.error) { toast(`检查更新失败：${u.error}`, 4000); return; }
  if (u.hasUpdate) showUpdateModal(u);
  else toast(`已是最新版本 v${u.current}`, 2500);
}

// ---- 拖拽排序（自选列表 + 指数卡片共用）----
// 要点（都是踩过的坑）：
//   1. pointermove/up 挂在 window 上，不用 setPointerCapture。
//      之前挂在被拖元素上，列表一旦重建（名称回填/改设置等 broadcastStore）元素就被换掉，
//      pointerup 收不到 → dragState 永远卡住 → 之后所有拖拽都失效（"有时拖不动"）。
//   2. 拖拽期间不重建列表（见 renderStocks 里的 guard），避免拖到一半元素被替换。
//   3. 同一时刻只允许一个拖拽；只认主指针；触摸必须从 ⠿ 把手起拖。
//   4. 换位动画用 Web Animations，各自独立可取消，不会互相清 transform。
let dragState = null;
const DRAG_THRESHOLD = 4; // 小于这个位移视为点击
const flipAnims = new WeakMap();

// 拖拽时不要抢这些元素自己的交互。
// 注意：不要把 .drag-handle 排除掉，把手反而是最该能拖的地方
const NO_DRAG_SELECTOR = 'button, input, select, textarea, a';

function dragItemsOf(container) {
  return [...container.querySelectorAll('[data-drag-id]')];
}

function isDragging() {
  return !!dragState;
}

// 把 dragged 移到 ref 之前，并让因此位移的元素平滑滑过去
function moveWithFlip(container, dragged, ref) {
  // 先把还在播的动画收掉：否则 getBoundingClientRect 读到的含动画偏移，
  // 连点两次会误差叠加，元素看起来乱跳
  for (const n of container.children) {
    const a = flipAnims.get(n);
    if (a) { a.cancel(); flipAnims.delete(n); }
  }

  const kids = [...container.children];
  const before = new Map();
  for (const n of kids) before.set(n, n.getBoundingClientRect()); // 先统一读

  container.insertBefore(dragged, ref);

  for (const n of container.children) {                            // 再统一写
    const b = before.get(n);
    if (!b) continue;
    const a = n.getBoundingClientRect();
    const dx = b.left - a.left;
    const dy = b.top - a.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    if (typeof n.animate === 'function') {
      flipAnims.set(n, n.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        { duration: 140, easing: 'cubic-bezier(.2, .8, .2, 1)' },
      ));
    } else {
      // 退路（jsdom 等没有 Web Animations 的环境）
      n.style.transition = 'none';
      n.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => {
        n.style.transition = 'transform 140ms ease';
        n.style.transform = '';
      });
    }
  }
}

// 拖拽开始时冻结每个槽位的几何。
// 关键：网格里换位会让整片元素挪动，如果每次都按实时坐标找目标，指针会不断落到
// 刚换过去的元素附近，形成"换位 → 坐标变 → 再换回"的来回抖动（表现为几个卡片瞬移乱窜）。
// 用冻结的槽位决策后，同一指针位置永远得出同一结果，天然稳定。
function captureSlots(container) {
  return dragItemsOf(container).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      el,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      top: r.top,
      bottom: r.bottom,
      empty: r.width === 0 && r.height === 0,
    };
  });
}

// 依据冻结槽位算出「插到哪个元素的前/后」
function resolveTarget(slots, dragged, x, y) {
  let best = null;
  let bestDist = Infinity;
  for (const s of slots) {
    if (s.el === dragged || s.empty) continue;
    const d = Math.hypot(x - s.cx, y - s.cy);
    if (d < bestDist) { bestDist = d; best = s; }
  }
  if (!best) return null;
  const sameRow = y >= best.top && y <= best.bottom;
  const before = sameRow ? x < best.cx : y < best.cy;
  return { el: best.el, before };
}

function attachDrag(el) {
  el.addEventListener('pointerdown', onDragStart);
}

function onDragStart(e) {
  if (dragState) return;                        // 已有拖拽在进行，忽略新的指针
  // 只拒绝「明确标记为非主指针」的；缺省视为可用（测试环境只有 MouseEvent）
  if (e.isPrimary === false) return;
  if (e.pointerType === 'touch' && !e.target.closest('.drag-handle')) return; // 触摸只允许从把手起拖
  if (e.button !== 0) return;
  if (e.target.closest(NO_DRAG_SELECTOR)) return; // 让按钮/输入框照常工作
  e.preventDefault();

  const el = e.currentTarget;
  dragState = {
    el,
    container: el.parentElement,
    startX: e.clientX,
    startY: e.clientY,
    pointerId: e.pointerId,
    moved: false,
    slots: captureSlots(el.parentElement), // 冻结槽位，拖拽期间不再读实时坐标
    kind: el.classList.contains('idx-card') ? 'index' : 'stock',
  };
  el.classList.add('dragging');
  document.body.classList.add('dragging-active');
  // 挂在 window 上：元素后续被移动/重建也不影响收尾
  window.addEventListener('pointermove', onDragMove, true);
  window.addEventListener('pointerup', onDragEnd, true);
  window.addEventListener('pointercancel', onDragEnd, true);
  window.addEventListener('blur', onDragEnd, true);
  window.addEventListener('keydown', onDragKey, true);
}

function detachDragListeners() {
  window.removeEventListener('pointermove', onDragMove, true);
  window.removeEventListener('pointerup', onDragEnd, true);
  window.removeEventListener('pointercancel', onDragEnd, true);
  window.removeEventListener('blur', onDragEnd, true);
  window.removeEventListener('keydown', onDragKey, true);
}

function onDragKey(e) {
  if (e.key === 'Escape') onDragEnd();
}

function onDragMove(e) {
  const st = dragState;
  if (!st) return;
  if (st.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== st.pointerId) return;
  if (!st.moved) {
    if (Math.hypot(e.clientX - st.startX, e.clientY - st.startY) < DRAG_THRESHOLD) return;
    st.moved = true;
  }
  const target = resolveTarget(st.slots, st.el, e.clientX, e.clientY);
  if (!target) return;
  const ref = target.before ? target.el : target.el.nextSibling;
  if (st.el.nextSibling === ref || st.el === ref) return;   // 已在正确位置
  moveWithFlip(st.container, st.el, ref);
}

function onDragEnd(e) {
  const st = dragState;
  if (!st) return;
  if (e && e.pointerId !== undefined && st.pointerId !== undefined && e.pointerId !== st.pointerId) return;
  detachDragListeners();
  st.el.classList.remove('dragging');
  document.body.classList.remove('dragging-active');
  dragState = null;
  if (!st.moved) return; // 只是点了一下，不算排序

  const ids = dragItemsOf(st.container).map((node) => node.getAttribute('data-drag-id'));
  const call = st.kind === 'index' ? window.gongwei.reorderIndices(ids) : window.gongwei.reorderStocks(ids);
  call
    .then(async () => { state = await window.gongwei.getStore(); renderAll(); })
    .catch(async (err) => {
      toast(`排序失败：${err.message}`, 3000);
      state = await window.gongwei.getStore();
      renderAll();
    });
}

// 价格提醒铃铛：用内联 SVG 而不是 emoji —— 彩色 emoji 不受 CSS color 影响，
// 开启/关闭/暂停会看起来一模一样。SVG 用 currentColor 才能真正变色。
const BELL_ON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M12 2.2a5.6 5.6 0 0 0-5.6 5.6v3.3l-1.5 3a1 1 0 0 0 .9 1.45h12.4a1 1 0 0 0 .9-1.45l-1.5-3V7.8A5.6 5.6 0 0 0 12 2.2Z"/><path fill="currentColor" d="M9.7 17.6a2.3 2.3 0 0 0 4.6 0H9.7Z"/></svg>';
const BELL_OFF = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.7" d="M12 3.4a4.6 4.6 0 0 0-4.6 4.6v3.2l-1.3 2.6a.8.8 0 0 0 .7 1.2h10.4a.8.8 0 0 0 .7-1.2l-1.3-2.6V8A4.6 4.6 0 0 0 12 3.4Z"/><path fill="none" stroke="currentColor" stroke-width="1.7" d="M10 18.1a2 2 0 0 0 4 0"/><line x1="4.2" y1="4.2" x2="19.8" y2="19.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';

// K 线图标（两根蜡烛），同样用 currentColor 以便跟随主题/状态变色
const CHART_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="5" y="7" width="4" height="9" rx=".5" fill="currentColor"/><rect x="6.6" y="3" width=".8" height="18" fill="currentColor"/><rect x="15" y="5" width="4" height="6" rx=".5" fill="currentColor"/><rect x="16.6" y="3" width=".8" height="18" fill="currentColor"/></svg>';

function bellLabel(a) {
  return a.enabled ? '价格提醒已开启，点击设置' : '价格提醒未开启，点击设置';
}

// toast：替代原生 alert，不阻塞、不打断盯盘
function toast(msg, ms = 2200) {
  let box = document.getElementById('toast');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toast';
    document.body.appendChild(box);
  }
  box.textContent = msg;
  box.classList.add('show');
  clearTimeout(box._t);
  box._t = setTimeout(() => box.classList.remove('show'), ms);
}

function renderStocks() {
  const box = $('stocks');
  $('stockCount').textContent = state.stocks.length ? String(state.stocks.length) : '';
  if (!state.stocks.length) {
    box.innerHTML = '<div class="empty">还没有自选<br/>上面输入代码 / 名称 / 拼音缩写，回车添加</div>';
    return;
  }
  // 拖拽进行中绝不动 DOM：否则被拖元素会被替换，指针事件与位置全乱
  // （数值仍会通过 updateMarketUI 原地刷新，不影响盯盘）
  if (isDragging()) return;
  box.innerHTML = '';
  state.stocks.forEach((s) => {
    const q = quoteOf(s.id);
    const hasQ = q && q.ok;
    const pct = hasQ ? q.changePercent : 0;
    const a = s.alert || {};
    const div = document.createElement('div');
    // 一行式网格行：与 #stocksHead 共用同一套列宽（见 styles.css 的 .wthead/.stock 规则）
    div.className = 'stock srow';
    div.setAttribute('data-stock', s.id);
    div.setAttribute('data-drag-id', s.id);
    const tl = typeLabel(s);
    div.innerHTML = `
        <span class="drag-handle" title="按住任意位置拖动可排序">⠿</span>
        <span class="name" title="${escapeHtml(s.code)}"><b class="nt">${escapeHtml(s.name)}</b><small>${escapeHtml(s.code)}</small>${tl ? `<i class="type-badge">${tl}</i>` : ''}</span>
        <span class="price">${fmtQuotePrice(q)}</span>
        <span class="chg ${hasQ && Number.isFinite(q.changeAmount) ? (q.changeAmount > 0 ? 'up' : (q.changeAmount < 0 ? 'down' : '')) : ''}">${fmtChangeAmount(q)}</span>
        <span class="pill ${pctTone(pct, hasQ)}">${hasQ ? `${pct > 0 ? '+' : ''}${fmt(pct)}%` : '--'}</span>
        <span class="row-actions">
          <button class="icon-btn chart" data-act="chart" title="查看K线 / 分时">${CHART_ICON}</button>
          <button class="icon-btn bell ${!a.enabled ? 'off' : 'on'}" data-act="bell" title="${bellLabel(a)}">${!a.enabled ? BELL_OFF : BELL_ON}</button>
        </span>`;
    // 图标统一靠右；铃铛打开「价格提醒」独立窗口，行内不再展开配置
    div.querySelector('[data-act="chart"]').onclick = () => window.gongwei.openChart(s);
    div.querySelector('[data-act="bell"]').onclick = () => window.gongwei.openAlert(s);
    attachDrag(div);
    box.appendChild(div);
  });
  // 列表重建后把选中态补回去（否则键盘选中一次、行情一刷新就丢了）
  if (selId) selectRow(selId, { scroll: false });
}

// ---------- 选中态 / 键盘操作 / 右键菜单 ----------
// 桌面软件的列表应当能键盘上下走、Enter 打开、Del 删除、右键出菜单。
let selId = null;

function selectRow(id, opts = {}) {
  selId = id || null;
  document.querySelectorAll('#stocks .stock').forEach((el) => {
    const on = !!id && el.getAttribute('data-stock') === id;
    el.classList.toggle('sel', on);
    if (on && opts.scroll !== false && el.scrollIntoView) {
      try { el.scrollIntoView({ block: 'nearest' }); } catch { /* 忽略 */ }
    }
  });
}

function selectedStock() {
  return (state && state.stocks || []).find((s) => s.id === selId) || null;
}

function moveSelection(delta) {
  const rows = [...document.querySelectorAll('#stocks .stock')];
  if (!rows.length) return;
  const cur = rows.findIndex((el) => el.getAttribute('data-stock') === selId);
  let next = cur < 0 ? (delta > 0 ? 0 : rows.length - 1) : cur + delta;
  next = Math.max(0, Math.min(rows.length - 1, next));
  selectRow(rows[next].getAttribute('data-stock'));
}

async function removeStock(s) {
  if (!s) return;
  try {
    await window.gongwei.removeStock(s.id);
    if (selId === s.id) selId = null;
    state = await window.gongwei.getStore();
    renderAll();
    toast(`已移除 ${s.name}`, 1800);
  } catch (e) {
    toast(`移除失败：${e.message}`, 3000);
  }
}

function bindListInteractions() {
  // 单击选中行（点图标/按钮时不动选中态）
  $('stocks').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const row = e.target.closest('.stock[data-stock]');
    if (row) selectRow(row.getAttribute('data-stock'), { scroll: false });
  });

  // 右键：交给主进程弹原生菜单（比自绘菜单更像软件，也能用键盘操作）
  $('stocks').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.stock[data-stock]');
    if (!row) return;
    e.preventDefault();
    selectRow(row.getAttribute('data-stock'), { scroll: false });
    window.gongwei.stockMenu(row.getAttribute('data-stock'));
  });
  $('indices').addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.idx-card[data-drag-id]');
    if (!card) return;
    e.preventDefault();
    window.gongwei.indexMenu(card.getAttribute('data-drag-id'));
  });

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    const inField = /INPUT|TEXTAREA|SELECT/.test(tag);
    if (e.key === 'F5') { e.preventDefault(); window.gongwei.refreshMarket(); return; }
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      $('kw').focus();
      $('kw').select();
      return;
    }
    if (inField) return;
    // 弹窗（诊断/自检/更新）打开时，方向键/Enter 不应该动背后的列表
    if (!$('modalOverlay').hidden) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    if (!state || !(state.stocks || []).length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSelection(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSelection(-1); return; }
    if (e.key === 'Enter' && selId) {
      const s = selectedStock();
      if (s) { e.preventDefault(); window.gongwei.openChart(s); }
      return;
    }
    if (e.key === 'Delete' && selId) {
      e.preventDefault();
      removeStock(selectedStock());
      return;
    }
    if (e.key === 'Escape' && selId) {
      selId = null;
      selectRow(null);
    }
  });
}

// 指数中英文映射（前端内置兜底，名字显示不再依赖主进程推送）
const INDEX_NAMES = {
  shanghai: '上证指数', shenzhen: '深证成指', chinext: '创业板指',
  csi300: '沪深300', csi500: '中证500', csi1000: '中证1000', csi2000: '中证2000',
  sse50: '上证50', szse50: '深证50', bse50: '北证50',
  star50: '科创50', star100: '科创100', starcomposite: '科创综指', chinext50: '创业板50',
};
function indexName(id, meta) {
  const m = meta.get(`index:${id}`);
  if (m && m.name) return m.name;
  return INDEX_NAMES[id] || id;
}

function renderIndices() {
  const box = $('indices');
  if (isDragging()) return; // 同上：拖拽指数卡片时不要重建
  box.innerHTML = '';
  const meta = new Map((market.indexMeta || []).map((m) => [m.stockId, m]));
  const byId = new Map((market.indexQuotes || []).map((q) => [q.stockId, q]));
  // 以「用户勾选」为准来决定显示哪些指数，行情只用来填数值。
  // 之前是以行情数组为准，导致新勾的指数要等下一次网络刷新才出现、取消的也等刷新才消失
  // （网络超时/失败时永远不变，看起来就是"关不掉/加不上"）
  const ids = state.settings.indices.selected || [];
  for (const id of ids) {
    const stockId = `index:${id}`;
    const q = byId.get(stockId);
    const ok = !!(q && q.ok);
    const name = (q && q.name) || indexName(id, meta);
    const pct = ok ? q.changePercent : 0;
    const up = pct >= 0;
    const chg = ok ? q.changeAmount : 0;
    const card = document.createElement('div');
    card.className = 'idx-card';
    card.setAttribute('data-index', stockId);
    card.setAttribute('data-drag-id', id);
    card.title = '按住拖动可调整指数顺序';
    card.innerHTML = `<span class="idx-name">${escapeHtml(name)}</span>
      <span class="idx-price">${ok ? fmt(q.latestPrice, Number.isInteger(q.decimals) ? q.decimals : 2) : '--'}</span>
      <span class="idx-chg ${ok ? (up ? 'pct-up' : 'pct-down') : ''}">${ok ? `${pct >= 0 ? '+' : ''}${fmt(pct)}%` : '--'}</span>`;
    attachDrag(card);
    box.appendChild(card);
  }
  if (!ids.length) {
    box.innerHTML = '<div class="empty">还没有选择指数，点右上「管理」勾选</div>';
  }
}

let searchSeq = 0;
let suggestItems = [];
let suggestActive = -1;

function closeSuggest() {
  suggestItems = [];
  suggestActive = -1;
  $('suggest').hidden = true;
  $('suggest').innerHTML = '';
}

// 交易所显示名：代码太长（BOARD / HKEX / OTHER_US）不适合塞进联想下拉
const EXCHANGE_NAMES = {
  SH: '沪', SZ: '深', BJ: '京',
  HKEX: '港股', HK: '港股', OTHER_US: '美股',
  BOARD: '板块', KRX: '韩国', GLOBAL: '全球',
  SHFE: '上期所', DCE: '大商所', CZCE: '郑商所', CFFEX: '中金所', GFEX: '广期所', INE: '上期能源',
  COMEX: 'COMEX', NYMEX: 'NYMEX', CBOT: 'CBOT', IPE: 'IPE',
  SGE: '上金所', FORPM: '伦敦金', HKPM: '港伦敦',
};
function exchangeLabel(item) {
  const raw = (item && item.exchange) || '';
  return EXCHANGE_NAMES[raw] || raw;
}

function paintSuggest() {
  const box = $('suggest');
  box.innerHTML = '';
  suggestItems.forEach((it, i) => {
    const div = document.createElement('div');
    div.className = 'suggest-item' + (i === suggestActive ? ' active' : '');
    const tl = typeLabel(it);
    div.innerHTML = `<strong>${escapeHtml(it.name)}</strong><span class="code">${escapeHtml(it.code)}</span><span class="ex">${tl ? `${tl} · ` : ''}${escapeHtml(exchangeLabel(it))}</span>`;
    div.onmousedown = (e) => { e.preventDefault(); pickSuggest(i); };
    box.appendChild(div);
  });
  box.hidden = suggestItems.length === 0;
}

async function pickSuggest(i) {
  const it = suggestItems[i];
  if (!it) return;
  try {
    await window.gongwei.addStock(it);
    state = await window.gongwei.getStore();
    $('kw').value = '';
    closeSuggest();
    renderAll();
    toast(`已添加 ${it.name}（${it.code}）`);
  } catch (e) {
    const msg = String(e.message || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
    toast(msg, 3000);
  }
}

// ipcRenderer.invoke 的 reject 会被包一层 "Error invoking remote method 'search': Error: ..."，
// 里面还有腾讯/东财/新浪/雪球逐条结果 —— 这些是排查用的，不该糊到用户脸上。
function describeSearchError(err, kw) {
  const raw = String((err && err.message) || '')
    .replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
    .replace(/^Error:\s*/, '');
  console.warn('[search]', raw);
  // 只要有一路「成功连上但 0 条」，就说明网络通、只是没这个名字；
  // 全部都是「失败」才归到网络问题（新浪/雪球长期不可用，别把它们算成没结果）
  const reached = /0\s*条/.test(raw);
  if (reached) return `没搜到「${kw}」：换个名称/拼音，或直接输入代码（600519 / 00700 / 122.XAU）`;
  return '搜索失败：网络或行情接口暂时不通，点标题栏左侧圆点可看诊断';
}

async function doSearch() {
  const kw = $('kw').value.trim();
  if (!kw) { closeSuggest(); return; }
  const mySeq = ++searchSeq;
  // 下拉框内联提示，不再用单独消息行
  suggestItems = [];
  $('suggest').innerHTML = '<div class="suggest-item searching">搜索中…</div>';
  $('suggest').hidden = false;
  try {
    const items = await window.gongwei.search(kw);
    if (mySeq !== searchSeq) return; // 已有更新的搜索，丢弃旧结果
    suggestItems = items.slice(0, 10);
    suggestActive = suggestItems.length ? 0 : -1;
    paintSuggest();
    if (!suggestItems.length) toast('没搜到，换个关键词。');
  } catch (e) {
    if (mySeq !== searchSeq) return;
    closeSuggest();
    toast(describeSearchError(e, kw), 4200);
  }
}

function onSuggestKey(e) {
  if ($('suggest').hidden) return;
  if (!suggestItems.length) return; // 搜索中/无结果时列表为空，取模会得到 NaN
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    suggestActive = (suggestActive + 1) % suggestItems.length;
    paintSuggest();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    suggestActive = (suggestActive - 1 + suggestItems.length) % suggestItems.length;
    paintSuggest();
  } else if (e.key === 'Escape') {
    closeSuggest();
  }
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = 880;
    g.gain.value = 0.12;
    o.start();
    setTimeout(() => { o.stop(); ctx.close(); }, 600);
  } catch { /* 忽略 */ }
}

function escapeHtml(s) {
  return String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

boot();

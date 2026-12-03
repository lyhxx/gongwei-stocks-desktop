// 工位看盘 - 设置窗口
// 独立 BrowserWindow：左侧导航 + 右侧属性页。**没有保存按钮**：
// 每一项改动即时写回主进程（数字输入防抖 300ms），与 Win11 设置一致。
// 数据只走 IPC：getStore 读、updateSettings 合并写，窗口自己不做本地状态。
let state = null;
let themePreview = null; // 主题先在本地预览，落盘后以 store 为准

const $ = (id) => document.getElementById(id);

// 快捷键录制：不再给固定几个预设（全被占用时用户就卡死了），
// 改成点一下控件、按下想用的组合键，Esc / Delete 清空 = 不使用。
let hotkeyAccel = '';
const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'CapsLock', 'Tab', 'ContextMenu']);

function prettyAccel(accel) {
  const s = String(accel || '').replace(/CommandOrControl/g, 'Ctrl').replace(/Super/g, 'Win');
  return s;
}

function keyFromEvent(e) {
  const code = e.code || '';
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1];
  if ((m = /^Digit([0-9])$/.exec(code))) return m[1];
  if ((m = /^Numpad([0-9])$/.exec(code))) return 'num' + m[1];
  if ((m = /^F([0-9]{1,2})$/.exec(code))) return 'F' + m[1];
  const map = {
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Space: 'Space', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\',
  };
  if (map[code]) return map[code];
  if (e.key && e.key.length === 1) return e.key.toUpperCase();
  return '';
}

// 必须带修饰键：单键做全局热键会把正常打字全吃掉
function accelFromEvent(e) {
  const key = keyFromEvent(e);
  if (!key) return '';
  const mods = [];
  if (e.ctrlKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  if (!mods.length) return '';
  return [...mods, key].join('+');
}

function resolveTheme(t) {
  if (t === 'dark') return 'dark';
  if (t === 'light') return 'light';
  const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  return dark ? 'dark' : 'light';
}

function applyTheme() {
  const t = themePreview || (state && state.settings && state.settings.main && state.settings.main.theme);
  document.documentElement.dataset.theme = resolveTheme(t);
}

// 状态行只报「问题」：正常不需要提示（改动已经生效了）
function status(text) {
  const el = $('setStatus');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text; // 没有错误时这条不该占位置
}

// 改完立刻核对快捷键到底注册上没有：注册失败不能只体现在诊断里
async function refreshHotkeyState() {
  const el = $('hotkeyStatus');
  if (!el || !window.gongwei.diagnose) return null;
  try {
    const d = await window.gongwei.diagnose();
    const hk = (d && d.hotkey) || {};
    if (hk.disabled) {
      el.className = 'hint';
      el.textContent = '已关闭：用标题栏「浮窗」按钮或托盘菜单打开浮窗';
    } else if (hk.registered) {
      el.className = 'hint ok';
      el.textContent = `已生效：${String(hk.accelerator || '').replace(/CommandOrControl/g, 'Ctrl')}`;
    } else {
      el.className = 'hint warn';
      el.textContent = `未生效：${hk.error || '组合键被其它程序占用'}。换一个组合键，或用托盘菜单打开浮窗`;
    }
    return hk;
  } catch {
    return null;
  }
}

function syncProxyRow() {
  const mode = $('setProxyMode').value;
  $('proxyUrlRow').hidden = mode !== 'manual';
  $('proxyHint').textContent = mode === 'manual'
    ? '填代理软件里的 HTTP / SOCKS5 地址，例如 127.0.0.1:7890，改完立即生效'
    : (mode === 'system'
      ? '自动使用 Windows 系统代理与 PAC，代理软件开着时一般选这个'
      : '直连，不走任何代理');
}

function syncMarketHoursHint() {
  $('marketHoursHint').textContent = $('setMarketHours').checked
    ? '只在 09:15–11:30、13:00–15:00 请求，收盘后补抓一次最终价；午休 / 周末 / 节假日不发请求'
    : '全天按间隔请求（休市时数据不会变，只是多耗流量）';
}

// store → 表单
function fill() {
  if (!state) return;
  const st = state.settings || {};
  const main = st.main || {};
  const fl = st.floating || {};
  const net = st.network || {};
  $('setTheme').value = main.theme || 'system';
  $('setInterval').value = main.refreshIntervalSeconds ?? 3;
  $('setOpacity').value = fl.opacity ?? 88;
  $('setFloatEnabled').checked = !!fl.enabled;
  $('setFloatIndices').checked = (st.indices || {}).floatingVisible !== false;
  $('setMarketHours').checked = main.marketHoursOnly !== false;
  $('setTickFlash').checked = main.tickFlash !== false;
  $('setNotify').checked = ((st.alerts || {}).channels || []).includes('notify');
  $('setSound').checked = ((st.alerts || {}).channels || []).includes('sound');
  $('setProxyMode').value = net.proxyMode || 'system';
  $('setProxyUrl').value = net.proxyUrl || '';

  // 快捷键：store 里存 accelerator，界面显示成人话
  hotkeyAccel = String(fl.hotkey ?? 'CommandOrControl+Shift+M');
  const hkInput = $('setHotkey');
  hkInput.value = hotkeyAccel ? prettyAccel(hotkeyAccel) : '';

  syncProxyRow();
  syncMarketHoursHint();
}

// 表单 → store（整份提交，主进程做深合并，不做差量比对）
function readForm() {
  const channels = [];
  if ($('setNotify').checked) channels.push('notify');
  if ($('setSound').checked) channels.push('sound');
  return {
    main: {
      theme: $('setTheme').value || 'system',
      refreshIntervalSeconds: Math.max(2, Number($('setInterval').value) || 3),
      marketHoursOnly: $('setMarketHours').checked,
      tickFlash: $('setTickFlash').checked,
    },
    floating: {
      opacity: Math.min(100, Math.max(30, Number($('setOpacity').value) || 88)),
      enabled: $('setFloatEnabled').checked,
      hotkey: hotkeyAccel,
    },
    indices: { floatingVisible: $('setFloatIndices').checked },
    alerts: { channels },
    network: {
      proxyMode: $('setProxyMode').value,
      proxyUrl: $('setProxyUrl').value.trim(),
    },
  };
}

let applyTimer = null;
let applying = false;

function scheduleApply(immediate) {
  if (applyTimer) clearTimeout(applyTimer);
  applyTimer = setTimeout(() => { applyTimer = null; apply(); }, immediate ? 0 : 300);
}

async function apply() {
  if (applying) { scheduleApply(true); return; } // 上一轮还没回来，稍后再落一次
  applying = true;
  try {
    await window.gongwei.updateSettings(readForm());
    state = await window.gongwei.getStore();
    applyTheme();
    // 代理要主进程真正 apply 一次才知道通不通，失败原因直接写在网络页
    let proxyError = '';
    try {
      const s = await window.gongwei.applyProxy();
      proxyError = (s && s.error) || '';
    } catch { /* 设置本身已落盘 */ }
    // 快捷键状态只在它自己那一行显示（见 refreshHotkeyState），
    // 不要因为改个刷新间隔就弹一条「快捷键未生效」—— 那和这次改动无关
    await refreshHotkeyState();
    if (proxyError) status(`代理未生效：${proxyError}`, 'bad');
    else status('');
  } catch (e) {
    status(`保存失败：${e.message}`, 'bad');
  } finally {
    applying = false;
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

async function boot() {
  state = await window.gongwei.getStore();
  applyTheme();
  fill();
  if (window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

  // 左侧导航：一次只有一个页签可见
  $('setNav').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn) return;
    const page = btn.getAttribute('data-page');
    [...$('setNav').children].forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.getAttribute('data-page') === page));
  });

  // 即时生效：开关 / 下拉立刻提交，数字输入防抖 300ms（避免每敲一个字符打一次接口）
  const body = document.querySelector('.set-body');
  body.addEventListener('change', () => scheduleApply(true));
  body.addEventListener('input', (e) => {
    const t = e.target || {};
    // 数字框边打边提交会频繁开轮询，等停手
    if (t.type === 'number') scheduleApply(false);
    else scheduleApply(true);
  });

  // 快捷键：聚焦后按组合键录制；Esc / Delete / Backspace 清空
  const hkInput = $('setHotkey');
  hkInput.addEventListener('keydown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Delete' || e.key === 'Backspace') {
      hotkeyAccel = '';
      hkInput.value = '';
      scheduleApply(true);
      return;
    }
    if (MODIFIER_KEYS.has(e.key)) return; // 只按了修饰键，等主键
    const accel = accelFromEvent(e);
    if (!accel) return;                    // 没有修饰键的组合不收（会误伤正常输入）
    hotkeyAccel = accel;
    hkInput.value = prettyAccel(accel);
    scheduleApply(true);
  });
  // 点进来就全选，方便直接覆盖
  hkInput.addEventListener('focus', () => hkInput.select());

  $('setProxyMode').addEventListener('change', () => { syncProxyRow(); $('proxyTestResult').textContent = ''; });
  $('setMarketHours').addEventListener('change', syncMarketHoursHint);
  $('setTheme').addEventListener('change', () => {
    // 先本地预览（所有窗口一起变），随后 apply 落盘
    themePreview = $('setTheme').value;
    applyTheme();
    window.gongwei.previewTheme(themePreview);
    scheduleApply(true);
  });

  // 其它窗口改了设置 / 主进程清了预览时同步
  window.gongwei.onThemePreview((t) => { themePreview = t || null; applyTheme(); });


  $('btnTestSound').onclick = () => beep();
  $('btnTestNotify').onclick = async () => {
    const r = await window.gongwei.testNotify();
    status(r && r.ok === false ? (r.message || '通知发送失败') : '通知已发送', r && r.ok === false ? 'bad' : 'ok');
  };

  $('btnTestProxy').onclick = async () => {
    const btn = $('btnTestProxy');
    const box = $('proxyTestResult');
    btn.disabled = true;
    box.className = 'test-result';
    box.textContent = '测试中…';
    try {
      const r = await window.gongwei.testProxy();
      const pass = r.results.filter((x) => x.ok).length;
      const tone = pass === r.results.length ? 'ok' : (pass ? 'warn' : 'bad');
      box.className = `test-result ${tone}`;
      box.innerHTML = `<strong>${pass}/${r.results.length} 通</strong>`
        + r.results.map((x) => `<span class="probe-chip ${x.ok ? 'ok' : 'bad'}" title="${escapeHtml(x.detail)}">${escapeHtml(x.name)} ${x.ok ? x.ms + 'ms' : '✗'}</span>`).join('')
        + `<em>${escapeHtml(r.proxy.resolved)}</em>`;
    } catch (e) {
      box.className = 'test-result bad';
      box.textContent = `测试失败：${e.message}`;
    } finally {
      btn.disabled = false;
    }
  };

  // 没有「关闭」按钮了：Esc 直接关窗口（录制快捷键时 Esc 是清空，不能同时关窗）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.activeElement === hkInput) return;
    window.gongwei.winClose();
  });

  // 主进程改了 store（别的窗口改了设置）时同步；正在填表时不覆盖输入
  window.gongwei.onStore((s) => {
    state = s;
    applyTheme();
    const ae = document.activeElement;
    if (ae && /INPUT|SELECT|TEXTAREA/.test(ae.tagName)) return;
    fill();
  });

  status('');          // 打开时没有任何提示
  refreshHotkeyState();
}

function escapeHtml(s) {
  return String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

boot();

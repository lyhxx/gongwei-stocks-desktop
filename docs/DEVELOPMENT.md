# 开发文档

面向二次开发与维护。阅读前建议先跑通 `npm install && npm start && npm test`。

**目录** ：[技术栈](#1-技术栈与约束) · [进程模型](#2-进程与窗口模型) · [数据流](#3-数据流) · [Provider 层](#4-provider-层srccommonprovidersjs) · [IPC 契约](#5-ipc-契约) · [存储 schema](#6-存储-schema) · [渲染层要点](#7-渲染层要点) · [构建与发布](#8-构建与发布) · [测试](#9-测试) · [编码约定](#10-编码约定) · [已知问题](#11-已知问题与决策记录)

## 1. 技术栈与约束

| 项 | 选择 | 说明 |
| --- | --- | --- |
| 运行时 | Electron 33 | 主进程 Node 20 / 渲染进程 Chromium |
| HTTP | Electron `net.fetch` | Chromium 网络栈，天然走系统代理 / PAC |
| 持久化 | `electron-store` 8 | 主进程唯一写入口，落盘 JSON |
| 打包 | `electron-builder` 25 | 一次产出 nsis / portable / zip |
| 测试 | Node + `jsdom` | 无框架，纯 `assert`，离线可跑 |
| 目标平台 | 仅 Windows x64 | 浮窗、托盘、热键按 Windows 调优 |

刻意不引入前端框架与打包器：渲染层是原生 ES + CSS，改完直接生效，方便长期单独维护。
也不引入 `undici` 等代理依赖——Electron 33 内置 Node 20.18，undici 6.28+ 会因 `webidl.util.markAsUncloneable` 直接 `require` 失败，用 `net.fetch` + `session.setProxy` 更省事且能吃到 PAC。

## 2. 进程与窗口模型

```
┌──────────────────────── 主进程 src/main.js ────────────────────────┐
│  electron-store（唯一数据源）                                       │
│  轮询定时器 ─→ providers 两路并行 ─→ 合并 ─→ 广播 market:update     │
│  告警判定 ─→ 桌面通知 / 声音 / 渲染层高亮                            │
│  托盘（提示与轮播）· 全局热键 · 浮窗尺寸自适应                        │
│  窗口控制 ─→ 无边框窗口的最小化 / 关闭 / 缩放（win:* 通道）           │
└───┬────────────┬───────────┬───────────┬──────────────────────┐
    │ preload.js │           │           │
    │            │           │           │
┌───▼────────┐ ┌─▼─────────┐ ┌▼──────────┐ ┌▼─────────────────┐
│ 主窗口     │ │ 浮窗      │ │ K线窗口   │ │ 提醒窗口 alert/   │
│ renderer/  │ │ float/    │ │ chart/    │ │ alert.html        │
│ index.html │ │ float.html│ │ chart.html│ │ +alert.js         │
│ +app.js    │ │ +float.js │ │ +echarts  │ │                  │
└────────────┘ └───────────┘ └───────────┘ └──────────────────┘
```

* **五个窗口共用同一个 `preload.js`**（主界面 / 浮窗 / K线 / 提醒 / 设置），暴露面收敛在 `window.gongwei`，渲染层没有任何 Node 能力（`contextIsolation: true`、`nodeIntegration: false`）。
* **五个窗口都是无边框窗口**（`frame: false` + `transparent: true`）。其中主界面 / K线 / 提醒 / 设置四个窗口的标题栏由 `src/shared/chrome.css` + `chrome.js` 统一提供，浮窗例外（见下一条）：
  - 圆角 + 1px 描边，**不做外投影**：透明窗口的绘制范围就是窗口矩形，`box-shadow` 溢出部分会被裁掉；为了「画得出来」把窗口开大一圈，阴影反而被裁成一圈生硬的暗边。现在窗口 = 内容，边距为 0；
  - 透明窗口**不能**再 `setBackgroundColor`，否则透明区被填实、圆角外露直角；
  - 标题栏只有「最小化 / 关闭到托盘」两个按钮；铺满用 Windows 自己的 Win+↑ 或拖到屏幕顶部，检测到窗口已铺满工作区后去掉圆角；
  - 缩放手柄只报「方向 + 位移」，bounds 怎么改由主进程算（`applyWinResize`）。手柄压在内容最外圈 4px，标题栏 z-index 更高，所以标题栏那一条是拖动、窗口按钮也点得到。
  - 右键拖动区会被 Windows 当成右键标题栏，弹出「还原 / 移动 / 最小化」系统菜单；五个窗口都用 `system-context-menu` + `preventDefault()` 吃掉（`blockSystemMenu()`），浮窗在同一次事件里改弹自己的菜单。
* **浮窗是例外**：它压在别的窗口上面，窗口必须等于内容（多一圈透明边就会挡住下面窗口的点击），也没有标题栏和缩放手柄，所以只引 `theme.css`、不引 `chrome.*`，外壳是 `float.css` 自己的 `.card`，立体感靠描边。
* **共享装饰层不许用 id**：同一份 `chrome.js` 要跑在四个带标题栏的窗口里，一律用 `[data-win-btn]` / `[data-resize]` 属性选择器，否则 `test/audit.js` 的元素引用检查会误报。
* K 线窗口独立于主窗口：主窗口只发 `chart:open`，窗口自己用 `chart:stock` 取当前标的、监听 `chart:update` 切换；这样图表不受主窗口尺寸/滚动限制，可自由缩放。
* 提醒窗口同理：主窗口只发 `alert:open`，窗口用 `alert:stock` 取标的、监听 `alert:update`；改动防抖即时保存（`stocks:update-alert`），行内不再展开配置。
* 设置窗口：`settings:open` 打开独立窗口（`src/settings/`），窗口自己 `store:get` 回填、`settings:update` 落盘；左侧导航 + 右侧属性页，保存按钮固定在右下角。**不再有主窗口里的设置弹窗**，`test/audit.js` 会拦住退回弹窗的改法。
* 主窗口关闭 = 隐藏到托盘（`app.quitting` 标记区分真正退出），标题栏的 `✕` 走同一条路径。
* 单实例锁：第二次启动会唤醒已有窗口，不会起两个进程。

## 3. 数据流

### 3.0 公共模块一览

与 Electron 解耦、可单独单测的小模块，改动它们请同步补 `test/providers.test.js`：

| 文件 | 职责 |
| --- | --- |
| `common/http.js` | 统一请求出口，可注入实现，带超时 |
| `common/proxy.js` | 代理模式兜底、手工代理地址校验、`resolveProxy` 结果转人话 |
| `common/market-hours.js` | 交易时段 / 交易日判断（A股 / 港股 / 美股三条轨）与调度决策 |
| `common/version.js` | 版本号解析比较、从 Release 里挑下载资产 |
| `common/order.js` | 自选与指数排序校验（拖拽落库前调用） |
| `common/alerts.js` | 提醒条件判定（纯函数，主进程只提供行情与历史采样） |

### 3.1 行情调度

```
scheduleTick → tick()
  └─ planTick(cfg, now, { closeSnapshotDay })     // 纯函数，见 market-hours.js
       ├─ action=fetch    → refreshMarket('auto')     // 交易时段内，按设定间隔
       ├─ action=snapshot → refreshMarket('close')    // 15:00~15:30 补抓当日最终价（当天一次）
       └─ action=idle     → 不发请求，睡到下一个状态变化
```

* 调度用 `setTimeout` 链而非 `setInterval`，睡多久由 `planTick` 决定，且**上限 60 秒**——休市期间每 60 秒只醒来判断一次状态（不发网络请求），这样改设置或系统时间变化能快速生效。
* **A 股、港股、美股、韩股各有一条轨**：`sessionPhase(date, 'CN' | 'HK')`、`usSessionPhase(date)`、`krSessionPhase(date)`。
  - A 股 09:15–11:30 / 13:00–15:00，港股 09:30–12:00 / 13:00–16:00
  - 美股 21:30–04:00（夏令时）/ 22:30–05:00（冬令时），**横跨北京时间的两个日历日**
  - 韩股 08:00–14:30（KST 09:00–15:30），**没有午休**；自选里有韩国 KOSPI / 全球指数（`market` 为 `KR` / `GLOBAL`）时才启用这条轨。韩国节假日没有建表（宁可多请求，不能漏数据）
  - **期货不设时段**：国内日盘 + 夜盘（到次日 02:30）、外盘近乎 24 小时，逐品种建表维护成本高于收益；只要自选里有 `market: 'FUT'` 就持续刷新（`reason: 'futures-continuous'`）
* **美股的三个坑**：
  1. 夏令时（3 月第二个周日 ↔ 11 月第一个周日）会让开盘收盘时间差一小时，必须自动切换；
  2. 一个「美股交易日」按**开始那天**算，所以北京时间周六凌晨（美东周五下午）仍在交易，周六晚上才是周末；
  3. 收盘快照窗口（04:00–04:30）归属的是**昨晚开始**那个交易日，别记成当天。
* `planTick` 的判定顺序：**任一市场在交易 → fetch**（三路并行本来就一次带全部标的，不拆多次）→ 再看收盘快照（CN / HK / US 各记各的）→ 都没有就睡到最近一次状态变化。
* 港股轨 / 美股轨只在自选里真的有对应市场的标的时启用（`state.hasHK` / `state.hasUS`），没有就完全走原来的 A 股逻辑，零额外行为。
* 交易时段与交易日一律按**北京时间**判断（`Intl.DateTimeFormat` + `timeZone: 'Asia/Shanghai'`），与本机时区无关。
* 法定节假日表在 `market-hours.js` 的 `CN_HOLIDAYS` / `HK_HOLIDAYS`，每年官方安排公布后更新该处即可；多列几天只是少发几个请求，漏列只是多发几个请求（数据本身不变），不会漏数据。港股表尤其要保守：误填一个交易日会真的丢掉那天的数据。
* 冷启动会先 `refreshMarket('init')` 拉一次，保证已收盘时界面也有上一笔收盘价。

### 3.2 行情取数

```
refreshMarket(reason)
  └─ doRefreshMarket(gen++)
       ├─ 组装 stocks + 勾选的 indexStocks
       ├─ 两路并行：fetchEastmoney(批量) / fetchSina(批量)
       │    每路 resolve 就 mergeQuoteRows 合并并广播一次   ← 谁快谁先画（渐进式首屏）
       ├─ 丢弃过期轮次（gen !== refreshGen 时直接 return）
       ├─ backfillNames 回填纯代码添加的股票名称
       ├─ checkAlerts + 5 分钟冷却 → 通知 / 声音 / 渲染层高亮
       └─ updateTrayTooltip
```

**关键点**

* `refreshing` 防止自动轮询叠加；`refreshGen` 防止手动刷新的旧响应覆盖新数据。
* `mergeQuoteRows` 按 `stockId` 逐只取第一个 `ok` 的结果，所以来源可能是 `eastmoney+sina` 混合。
* 合并结果与 `indexMeta` 一起放进 `lastQuotes`，通过 `market:update` 推给两个窗口。
* **两路都是批量接口**：东财 `ulist.np/get?secids=...`、新浪 `list=...`，
  一轮刷新只发 **2 个请求**（早先是「东财逐只 N 个 + 新浪 1 个 + 腾讯 1 个」≈23 个）。
  字段口径和东财单只接口不同，注意对照：
  | 含义 | 批量 `ulist.np` | 单只 `stock/get` |
  | --- | --- | --- |
  | 最新价 / 涨跌幅 / 涨跌额 | `f2` / `f3` / `f4` | `f43` / `f170` / `f169` |
  | 量 / 额 / 高 / 低 / 开 / 昨收 | `f5` / `f6` / `f15` / `f16` / `f17` / `f18` | `f47` / `f48` / `f44` / `f45` / `f46` / `f60` |
  | 名称 / 代码 / 市场 | `f14` / `f12` / `f13` | `f58` / — / `f107` |
* 批量接口**没有** `f59`（精度），但**有** `f8`（换手率）和 `f10`（量比）：
  - 精度用 `classifyCode()` 兜底（A股 2 / 港美股 3 / 基金债 3 / 板块 2，与 `f59` 一致）；
  - 量比 / 换手率直接用批量行，**不再**单独请求单只接口。
* **不要再回退到 `stock/get`**：实测在部分网络（公司代理 / 运营商）下 `push2.eastmoney.com/api/qt/stock/get` 会被整段 reset（同域名的 ulist / kline / trends 都 200），而它正是「K 线明细」和「量比」原来的唯一来源 —— 一旦被 reset，明细永远加载失败、成交量异动提醒静默失效。现在 K 线明细（`fetchStockDetail`）与逐只兜底（`fetchEastmoneyOneByOne`）都走 ulist。
* 批量接口挂了会自动退回逐只请求（自带备用域名），单只接口也用于取量比。
* 美股市场号猜错时，**所有候选 secid 放进同一个批量请求**，接口只返回有数据的那行，
  命中后写进 `usSecidCache`，下次就只带一个。

### 3.3 搜索

五层兜底，任一层有结果即返回：

```
直接代码候选（6 位数字，按前缀推断市场，不依赖网络）
  → 腾讯 smartbox（免 token，支持拼音，网络兼容最好）
  → 东财 suggest type=14
  → 新浪 suggest3
  → 雪球 suggest（实测常需登录 cookie，会明确报错跳过）
```

全部失败时若输入是 6 位代码，返回直通候选；否则抛出带各层原因的异常。

### 3.4 K 线 / 分时

自选行点 K 线图标 → `openChart(stock)`（`chart:open`）打开**独立窗口** `chart/` → 窗口启动时 `chart:stock` 取标的、调 `kline:get` / `trends:get` / `detail:get` → 用 ECharts 绘制。**按需请求**：只有打开图表窗口才拉数据，不参与轮询。

| 周期 | 接口 | 关键参数 |
| --- | --- | --- |
| 分时 | `push2.eastmoney.com/api/qt/stock/trends2/get` | `ndays=1`，`fields2=f51,f53,f56,f58` |
| 日K | `push2his.eastmoney.com/api/qt/stock/kline/get` | `klt=101` |
| 周K | 同上 | `klt=102` |
| 月K | 同上 | `klt=103` |

* 一律 `fqt=1`（前复权），复用 `eastmoneySecid()` 生成 `secid`。
* **`kline/get` 必须带 `end` 参数**（取一个足够远的日期，如 `20500101`）。不带 `end` 时东财返回 `rc:102` / `data:null`，表现就是「分时能看、日周月 K 全空」——分时走的是另一个 `trends2` 接口，所以更容易误判成网络问题。
* K 线每行：`日期,开,收,高,低,量,额,振幅,涨跌幅`。注意 **ECharts `candlestick` 的数据顺序是 `[开, 收, 低, 高]`**（不是 `[开,收,高,低]`，网上不少示例是错的，会让影线上下颠倒）。
* 顶部明细另走 `push2.eastmoney.com/api/qt/stock/get`（`f44` 高 / `f45` 低 / `f46` 开 / `f47` 量(手) / `f48` 额(元) / `f60` 昨收 / `f168` 换手率(×100)），只在打开窗口时取一次。
* ECharts 不做打包，`src/vendor/echarts.min.js` 是 vendor 文件；升级时 `npm i -D echarts@5` 后把 `node_modules/echarts/dist/echarts.min.js` 覆盖过去即可，由 `chart/chart.html` 在 `chart.js` 之前引入。
* 主图与成交量副图用 `axisPointer.link: [{ xAxisIndex: 'all' }]` 联动十字光标；**只让最底部 X 轴显示指针时间标签**（`catAxis(..., false)` 关掉主图那份），否则悬停会出现两个时间。
* **分时右侧涨跌幅轴**上下沿正好是「板块涨跌停」（主板 ±10%、创业/科创 ±20%、北交所 ±30%，`limitFracOf()`），以昨收为中轴；当日振幅超过涨跌停（新股等）才放大。**不要对区间取整**——曾把 ±10% 取整外扩成 ±10.81%。左右两轴共用同一 `interval`，刻度严格对齐。
* 日/周/月 K 的右侧轴相对「可见区间中点」，默认也至少一个涨跌停幅度，随缩放联动（`dataZoom` 事件里重算）。
* 图表高度靠 flex 占满窗口，`window.resize` 时调 `chart.resize()`；换标的用 `chart:update` 推送，切周期用 `seq` 丢弃过期响应。

### 3.5 价格提醒

条件存在每只自选的 `alert` 对象里（见默认值 `common/defaults.js` 的 `blankAlert()`），提醒窗口改动即时写入。判定在 `main.js` 的 `checkAlerts()`：

| 条件 | 字段 | 判定 |
| --- | --- | --- |
| 上破价 / 下跌价 | `upperPrice` / `lowerPrice` | 现价 ≥ / ≤ 阈值 |
| 涨幅 / 跌幅 | `upperChangePercent` / `lowerChangePercent` | 涨跌幅 ≥ / ≤ ∓ 阈值 |
| 涨跌停 | `limitUp` / `limitDown` | 涨跌幅接近板块幅度（主板 10%、创业/科创 20%、北交所 30%） |
| 成交量异动 | `volumeAnomaly` / `volumeRatio` | 东财「量比」(f50) ≥ 阈值 |
| N 分钟急涨急跌 | `rapidEnabled` / `rapidPercent` / `rapidMinutes` | 相对 N 分钟前采样价涨跌幅 ≥ 阈值 |

* 量比来自东财实时接口 `f50`（×100）；新浪/腾讯通道没有该字段，缺失时不触发。
* 急涨急跌靠主进程维护的内存采样 `priceHistory`（每只保留 120 分钟），删自选时一并清理。
* 同一只 5 分钟冷却一次，避免每轮询重复轰炸；`reason !== 'init'` 才通知。

## 4. Provider 层（`src/common/providers.js`）
### 4.1 代码 / secid 规则

| 目标 | 规则 | 示例 |
| --- | --- | --- |
| 东财 secid | SH→`1.`，SZ/BJ→`0.`，HK→`116.`，US→`105/106/107`，板块→`90.` | `1.600000` |
| 韩股 / 指数 / 期货 | `100.` / `113.` 等，规则见下 | `100.KS11`、`113.rb2612` |
| 腾讯 / 新浪 | `sh/sz/bj/hk/us` + 代码 | `hk00700`（不是 `hkex`） |

搜索结果的 `sourceIds.eastmoney` 优先于推断，添加自选时一并保存，避免北证/港股/美股漂移。板块从东财搜到时 `QuoteID` 就是 `90.BK0475`，`sourceIds` 直接可用。

美股的市场号跟着交易所走，**没有 `100` 这个市场号**（写死会拿到 `rc:100` 空数据）：

| 交易所 | 腾讯后缀 | 东财市场号 |
| --- | --- | --- |
| 纳斯达克 | `.oq` | `105.` |
| 纽交所 | `.n` | `106.` |
| AMEX / ARCA | `.am` | `107.` |
| 场外 OTCBB | `.ps` | `153.` |

腾讯 smartbox 返回的美股代码自带后缀（`aapl.oq`），靠它反推市场号；东财 suggest 直接给 `QuoteID`（`105.AAPL`）最准。`usSuffix` 要存进自选数据，缺了只能按纳斯达克猜。

**猜错了要能自愈**：`eastmoneySecidCandidates()` 会按 105→106→107→153 的顺序给候选，接口返回「空数据」就换下一个候选（网络错误则换域名），命中后写进 `usSecidCache`，下次就只发一个请求。K线 / 分时 / 明细走同一套候选逻辑。

### 4.2 东财字段与精度（易错）

* 请求：`/api/qt/stock/get?secid=..&fields=f43,f44,...&ut=<token>&fltt=1&invt=2`
* `f43` 现价 / `f60` 昨收 / `f169` 涨跌额是**放大后的整数**，需除以 `10^f59`（`f59` 缺省时用 `f152`，再缺省 A 股 `100`、港股 `1000`）
* `f170` 涨跌幅是百分数 ×100，除以 100
* 备用域名 `push2delay.eastmoney.com`，首个失败自动切
* 必须在 header 带 `Referer: https://quote.eastmoney.com/` 与浏览器 UA

### 4.3 腾讯 smartbox 的坑

返回体里的中文是**字面量 `\uXXXX` 转义串**（6 个 ASCII 字符），必须 `unescapeUnicode` 解码，否则界面显示 `\u6d66...`。单测用 `String.raw` 还原 wire 数据，不要直接写 `\u6d66`（JS 会提前解析，掩盖 bug）。

### 4.4 新浪 GBK 与港股字段

`hq.sinajs.cn` 与 `suggest3` 可能返回 GBK。`decodeAuto` 的处理顺序：UTF-8 解出替换符 → 用 GBK；UTF-8 无中文但有非 ASCII 且 GBK 有中文 → 用 GBK；否则 UTF-8。原因见代码注释（部分 GBK 字节恰好也是合法 UTF-8）。

**新浪港股的字段布局和 A 股不一样**：`hk00700` 是「英文名,中文名,今开,昨收,最高,最低,现价,...」，现价在 `parts[6]`；A 股现价在 `parts[3]`。`parseSinaLine` 按 symbol 前缀分派，取错位置会把昨收当现价显示。

### 4.5 新增一个行情通道

1. 在 `providers.js` 写 `fetchXxx(stocks)`，返回 `{ stockId, code, name, latestPrice, changePercent, changeAmount, ok, updatedAt }[]`
2. 至少实现全失败时抛错（用于诊断），部分成功返回 `ok:false` 行即可
3. `src/main.js` 的 `QUOTE_PROVIDERS` 数组追加 `['xxx', fetchXxx]`
4. `selfTest()` 里加一个探针，界面上就能看到这条通道通不通
5. `test/providers.test.js` 加解析用例

## 5. IPC 契约

渲染层只能通过 `window.gongwei.*` 调用；主进程用 `ipcMain.handle`（请求/响应）与 `ipcMain.on`（单向）。

| 桥接方法 | 通道 | 说明 |
| --- | --- | --- |
| `getStore()` | `store:get` | 读取完整 store |
| `getVersion()` | `app:version` | 应用版本号（界面底部） |
| `getMarket()` | `market:get` | 取最近行情快照 |
| `getSession()` | `session:get` | 取交易时段状态（首次推送常早于页面加载，须主动拉一次） |
| `refreshMarket()` | `market:refresh` | 主动刷新 |
| `search(kw)` | `search` | 五层兜底搜索 |
| `getKline(stock, period, limit)` | `kline:get` | 日/周/月 K 线（东财 `push2his`） |
| `getTrends(stock)` | `trends:get` | 当日分时（东财 `trends2`） |
| `getDetail(stock)` | `detail:get` | 实时明细（今开/昨收/今高/今低/量/额） |
| `openSettings()` | `settings:open` | 打开设置独立窗口 |
| `previewTheme(t)` | `settings:preview-theme` | 设置里切主题时预览（不落盘，单向） |
| `onThemePreview(cb)` | `ui:theme-preview` | 主进程推送主题预览，`null` = 撤销回 store |
| `stockMenu(id)` / `indexMenu(id)` | `stock:menu` / `index:menu` | 列表行右键 → 主进程弹原生菜单 |
| `openChart(stock)` | `chart:open` | 打开 K 线独立窗口并载入标的 |
| `getChartStock()` | `chart:stock` | K 线窗口启动时取当前标的 |
| `openAlert(stock)` | `alert:open` | 打开价格提醒窗口并载入标的 |
| `getAlertStock()` | `alert:stock` | 提醒窗口启动时取当前标的 |
| `addStock` / `removeStock` | `stocks:add` / `stocks:remove` | 增删自选 |
| `updateAlert(id, alert)` | `stocks:update-alert` | 提醒条件（合并写入） |
| `reorderStocks(ids)` / `reorderIndices(ids)` | `stocks:reorder` / `indices:reorder` | 拖拽排序落库 |
| `toggleIndex(id, on)` | `indices:toggle` | **原子**启停指数，避免连点竞态 |
| `updateSettings(patch)` | `settings:update` | 设置深合并 |
| `toggleFloat` / `hideFloat` | `float:toggle` / `float:hide` | 浮窗显隐 |
| `floatResize(h)` | `float:resize` | 浮窗回报内容高度（单向） |
| `testNotify()` | `notify:test` | 测试通知，返回 `{ok, message}` |
| `diagnose()` | `diagnose` | 通道状态、代理走向与浮窗热键注册状态 |
| `selftest()` | `selftest` | 八探针并行实测 |
| `onMarket` / `onStore` / `onAlert` | `market:update` / `store:changed` / `alert:trigger` | 主进程推送 |

无边框窗口控制（`src/shared/chrome.js` 用，四个带标题栏的窗口共用）：

| 桥接方法 | 通道 | 说明 |
| --- | --- | --- |
| `winMinimize()` | `win:minimize` | 最小化 |
| `winClose()` | `win:close` | 收进托盘（不退出） |
| `winState()` | `win:state` | 取当前是否铺满 |
| `winResize({dir,dx,dy})` | `win:resize` | 缩放手柄上报方向与位移 |
| `onWinState(cb)` | `win:state` | 主进程推送铺满状态 |

另有 `applyProxy()`（`proxy:apply`）、`testProxy()`（`proxy:test`）、`checkUpdate()`（`update:check`）、
`openExternal(url)`（`open:external`）；单向推送还有 `onSession`（`session:update`）、
`onUpdateState`（`update:state`）、
`onFloatSync`（`float:sync`，显示浮窗前让渲染层重算高度）、
`onChartUpdate`（`chart:update`，主进程通知 K 线窗口换标的）、`onAlertUpdate`（`alert:update`，提醒窗口换标的）。

新增通道时 **preload 与 main 必须同步改**，否则 `test/audit.js` 会报「注册了但未使用 / 调用了但未注册」。

## 6. 存储 schema

文件：`%APPDATA%\工位看盘\gongwei-stocks.json`（`new Store({ name: 'gongwei-stocks' })`）

```jsonc
{
  "schemaVersion": 1,
  "updatedAt": "ISO 时间",
  "groups": [{ "id": "default", "name": "默认分组" }],
  "stocks": [{
    "id": "s...", "code": "600000", "name": "浦发银行",
    "market": "CN", "exchange": "SH",
    // 品种：stock / fund / bond / board / index，决定界面小标签与小数位
    "securityType": "stock",
    // 搜索给出的东财 secid 线索（如 1.600000 / 105.AAPL），有它就不靠推断
    "sourceIds": { "eastmoney": "1.600000" },
    "usSuffix": "",  // 仅美股：OQ / N / AM / PS，用来反推东财市场号
    "order": 0, "badgeEnabled": true,
    "alert": { "enabled": false, "upperPrice": null, "lowerPrice": null,
               "upperChangePercent": null, "lowerChangePercent": null,
               "limitUp": false, "limitDown": false,
               "volumeAnomaly": false, "volumeRatio": 2,
               "rapidEnabled": false, "rapidPercent": 3, "rapidMinutes": 5 }
  }],
  "settings": {
    "main":    { "theme": "system", "refreshIntervalSeconds": 3, "marketHoursOnly": true,
                 "colors": { "up": "#d92d20", "down": "#079455" } },
    "alerts":  { "badgeEnabled": true, "channels": ["sound", "notify"],
                 "requireInteraction": false, "mergeSameStock": true },
    "indices": { "floatingVisible": true, "selected": ["shanghai", "shenzhen", "chinext", "sse50"] },
    "floating":{ "enabled": true, "opacity": 88, "width": 250, "position": "bottom-right",
                 "hotkey": "CommandOrControl+Shift+M", "escapeToHideEnabled": true },
    "network": { "proxyMode": "system", "proxyUrl": "" },  // system / direct / manual
    "update":  { "autoCheck": true, "lastCheckAt": 0 }
  }
}
```

**迁移策略**：`electron-store` 的 `defaults` 只做浅合并，因此 `ensureDefaults()`（启动时）按分区补齐 `main` / `alerts` / `indices` / `floating` / `network` / `update`，并清理未知指数 id；`normalizeStocks()` 逐只补齐 `alert` / `badgeEnabled` / `order` / `exchange` / `market` / `securityType`，并丢弃无 `code` 的脏数据。新增配置项时，同步更新 `defaultState()` 与这两处兜底。

内置指数定义在 `common/defaults.js` 的 `INDICES`，不进 store（store 只存选中的 id）；个别指数的东财 secid 不能按交易所推，直接写在表里（中证2000 是 `2.932000`）。

## 7. 渲染层要点

### 7.0 设计基调（改样式前先读）

目标是「像 Windows 11 自带的小工具」，不是网页 dashboard。落地的几条硬规则：

* **层级靠发丝线，不靠卡片**：区块是平铺 + `1px` 底边线，不套圆角卡片、不堆投影；圆角上限 6px（窗口）/ 4px（弹层）/ 3px（控件）。
* **自选是表格**：`#stocksHead`（表头）和 `.stock.srow`（数据行）共用同一套 `grid-template-columns`（写在 `styles.css` 顶部，改列宽只改这一处），行高 24px，斑马纹用 `--row-alt`，数字列右对齐 + `tabular-nums`。
* **数据不着色块**：涨跌只给文字上色（可再加 ▲▼），彩色胶囊只留给状态，且尽量用文字+圆点代替。
* **标题栏 32px**：左侧应用状态点 + 名称，右侧工具图标（26×24）与 caption 按钮（46×32，关闭 hover 红底）；标题栏本身就是拖动区（`-webkit-app-region: drag`）。
* **状态栏 24px 分段**：每段右侧 1px 分隔线，版本号右对齐。
* **行内操作默认隐藏**：`.row-actions` 常态 `opacity:0`，hover / 选中 / 键盘聚焦才显示，保持列表干净。
* **设置是独立窗口**（`src/settings/`），不是居中的遮罩弹窗；诊断 / 自检 / 更新仍用窗口内对话框（`.modal`），但样式是 Win32 模态框观感（无毛玻璃、无大圆角）。

### 7.1 要点

* **不重建 DOM 的原地更新**：`onMarket` 走 `updateMarketUI()`，只改价格/涨跌文本；只有 store 变化（增删股票、改设置）才 `renderAll()` 重建。否则用户展开的提醒条件、正在输入的数字会被每几秒冲掉。
* **重建时保存用户态**：`renderStocks()` 先记录哪些卡片是展开的、输入框里是什么，重建后写回。
* **指数列表以勾选为准**：`renderIndices()` 遍历 `settings.indices.selected` 生成卡片，行情只负责填数值。曾经以行情数组为准，导致取消/新增指数要等下一次网络刷新才生效（网络失败时永远不生效）。
* **管理面板不跟随轮询重绘**：只在打开和勾选时手动画，否则复选框每几秒重建，点不动。
* **`hidden` 必须真的不显示**：`.foo { display: grid }` 会盖掉浏览器默认的 `[hidden]`，所以 `styles.css` 里有全局 `[hidden] { display: none !important }`，并且每个声明了 `display` 又用 `hidden` 控制的类都补了 `.foo[hidden]`；`test/audit.js` 会静态检查这一点。
* **弹窗**：自检 / 诊断 / 更新共用一个 `#modalOverlay`，`openModal(title, bodyClass, html)` 渲染，遮罩点击、`✕`、`Esc` 均可关闭。设置已搬到独立窗口，别再往这里加设置项。
* **键盘与右键**：`bindListInteractions()` 里统一处理 ↑↓ 选择 / Enter 看 K 线 / Del 移除 / F5 刷新 / Ctrl+F 搜索，以及列表行的右键菜单（走主进程 `stock:menu` / `index:menu` 弹原生菜单）。列表重建后要调 `selectRow(selId)` 把选中态补回去。
* **拖拽排序**：`attachDrag()` 一套逻辑同时服务自选列表与指数网格。四个坑都踩过，改这段务必留意：
  1. `pointermove/up` 必须挂 **`window`**（捕获阶段），不要挂被拖元素、也不要用 `setPointerCapture`。列表随时可能被 store 变化重建，挂在元素上的监听会随之失效，`pointerup` 收不到就会让 `dragState` 永久卡住，之后所有拖拽都失效。
  2. 拖拽期间在 `renderStocks` / `renderIndices` 开头 `if (isDragging()) return`，绝不重建列表。
  3. 落点判定用**拖拽开始时冻结的槽位坐标**（`captureSlots` + `resolveTarget`），不能每帧读实时坐标：网格里换位会让整片元素挪动，指针会不断落到刚换过去的元素附近，形成「换位 → 坐标变 → 再换回」的来回抖动。
  4. 换位动画用 `element.animate()`，并在重排前统一 `cancel()` 掉容器内所有在播动画后再测量坐标，避免动画偏移被叠加进下一次测量。
  另外：同一时刻只允许一个拖拽、只认主指针（`isPrimary === false` 才拒绝，缺省放行以便测试环境只有 `MouseEvent`）、触摸必须从 `.drag-handle` 起拖（触摸事件的 `button` 也是 0，光靠 button 判断拦不住）。
* **请求一律走 `common/http.js`**：`test/audit.js` 会拦截 `providers.js` 里的裸 `fetch(`，否则换成 `net.fetch` 后代理就不生效了。
* **Windows 通知的应用名来自 AppUserModelID**：不调 `app.setAppUserModelId()` 时 Electron 用默认的 `electron.app.Electron`，通知卡片上就显示成这串东西。安装版的显示名来自 NSIS 建的开始菜单快捷方式（AUMID = `build.appId`），开发态 / 绿色版没有快捷方式，所以在 HKCU\\Software\\Classes\\AppUserModelId\\<appId> 里写 `DisplayName` / `IconUri`（`ensureToastIdentity()`，失败不影响通知）。改 appId 时这两处要一起改。
* **主题要同时改原生层**：只改 CSS 变量的话，Windows 标题栏不会变。`applyNativeTheme()` 设置 `nativeTheme.themeSource`；无边框窗口没有系统标题栏，但渲染层的 `prefers-color-scheme` 仍跟着 `nativeTheme` 走，深色模式照样生效。
* **共享装饰层（`src/shared/`）**：`theme.css` 放设计变量与基础控件，`chrome.css` 放窗口外壳，`chrome.js` 放标题栏按钮与缩放手柄行为。主界面 / K线 / 提醒三个窗口引入完整一套；浮窗只引 `theme.css`（无标题栏与缩放手柄），深浅色仍然共用同一份变量。
* **窗口 = 内容，没有 padding**：渲染层报的就是内容尺寸，主进程直接 `setBounds`。缩放手柄用 `position: fixed` 压在窗口最外圈 4px，天然在内容之上，不需要额外留画布边距。
* **窗口里的 `position: fixed` 弹层**（设置/诊断）必须放在 `.win` 之内：`.win` 带 `overflow: hidden` + 圆角 + 1px 描边，弹层跑到 `.win` 外面会盖住描边、圆角外的直角也会露出来。
* **设置窗口是即时生效的，没有「保存」**：任何控件改动都立刻走 `settings:update`（数字输入防抖 300ms），状态行只显示错误，不再常驻「已保存」。`test/audit.js` 会拦住把保存按钮加回来的改法。
* **主题走「预览 + 落盘」两步**：切下拉先 `settings:preview-theme` 广播到所有窗口（含 K 线重绘），随后落盘；关掉设置窗口时主进程推 `ui:theme-preview: null` 撤销预览。四个窗口的 `applyTheme()` 都接受这个临时值。
* **快捷键是录制控件**：字母 / 数字 / F 键 + 修饰键，必须有修饰键（单键会把正常输入吃掉），Esc / Delete 清空 = 不使用；注册结果用 `diagnose().hotkey` 回读，显示在控件下方。
* **浮窗先定尺寸再显示**：`show: false` 创建，等渲染层回报内容高度、尺寸设好后再 `showInactive()`，否则会先出现再跳一下；另有 800ms 兜底防止渲染异常时窗口不可见。
* **浮窗右键菜单**：拦截 `floatWin.webContents` 的 `context-menu` 事件，弹出自己的菜单（刷新 / 显示主窗口 / 设置 / 隐藏 / 停用 / 退出）。

## 8. 构建与发布

### 本地

```bash
npm run dist          # nsis + portable + zip
npm run dist:dir      # 只出解包目录，便于快速验证
npm run pack:nsis     # 单个目标
```

产物在 `dist/`。产物文件名是 ASCII（`gongwei-stocks-desktop-1.4.0-setup-x64.exe`），
只有程序内显示名与快捷方式用中文，这样发布平台不会因非 ASCII 资源名出问题。

### CI / Release

`.github/workflows/build-win.yml`：`windows-latest` 上 `npm ci → npm test → npm run dist`，随后

1. 上传 `windows-packages` artifact（保留每次构建产物）
2. 若是 tag 推送，调用 `scripts/release-notes.js` 从 `CHANGELOG.md` 截取该版本段落写入 `release-notes.md`，作为 Release 说明上传

**发版流程**

```bash
# 1. 整理 CHANGELOG.md：把 [未发布] 的内容按 新增 / 变更 / 修复 / 工程 分组，写成正式版本段
#    标题格式必须是 "## [1.4.0] - 2026-12-03"，release-notes.js 按这个正则截取
# 2. 同步版本号（会同时改 package.json 与 package-lock.json，别只手改一处）
npm version 1.4.0 --no-git-tag-version
# 3. 本地先跑一遍全部检查
npm test
# 4. 干跑一次 Release 说明，确认能截到段落、内容不缺
node scripts/release-notes.js 1.4.0 --stdout
# 5. 提交并打 tag（tag 与 package.json 必须一致，否则 release-notes.js 会直接拒绝）
git add -A && git commit -m "chore(release): v1.4.0"
git tag v1.4.0 && git push origin main --tags
```

发版前检查清单：

- [ ] `package.json` 与 `package-lock.json` 版本一致（`npm version` 会一起改）
- [ ] `CHANGELOG.md` 有对应版本段落，且日期是当天
- [ ] `npm test` 全绿（含构建配置校验）
- [ ] `node scripts/release-notes.js <version> --stdout` 能正常输出
- [ ] `src/settings/` 等新增目录已在 `build.files` 的 `src/**/*` 覆盖范围内

## 9. 测试

```bash
npm test
# = node scripts/validate-build-config.js
#   && node test/audit.js
#   && node test/providers.test.js
#   && node test/alerts.test.js
#   && node test/dom.test.js
```

| 文件 | 侧重 |
| --- | --- |
| `scripts/validate-build-config.js` | 打包配置是否符合官方 schema |
| `test/audit.js` | 引用与桥接一致性等静态检查 |
| `test/providers.test.js` | 行情 / 搜索解析与降级联调 |
| `test/alerts.test.js` | 提醒条件判定（涨跌停/量比/急涨急跌等） |
| `test/dom.test.js` | 主窗口 / 浮窗 / K线 / 提醒窗口的真实渲染交互 |

各文件具体覆盖：

* **`scripts/validate-build-config.js`** — 用 electron-builder 官方 schema 校验 `build` 字段，拦截非法字段（如曾经的 `build.zip`）、重复或含非 ASCII 的产物命名、清单里不存在的资源与图标
* **`test/audit.js`** — `$('id')` 引用的元素是否存在、桥接方法与 IPC 通道是否一一对应、内置指数 id 与前端中文名映射是否齐全、声明了 `display` 的元素是否有 `[hidden]` 同伴、是否误开 `nodeIntegration`、README 是否链接到文档，以及**无边框相关**的静态检查（必须 `frame: false` + `transparent: true`，且不得给透明窗口刷 `backgroundColor`，五个窗口都要屏蔽系统菜单）
* **`test/providers.test.js`** — smartbox `\uXXXX` 转义、GBK 自动识别、新浪/腾讯行解析（**港股字段分派**）、secid 与精度换算、品种归类（股票/基金/可转债/港股/美股/板块/**韩股/期货/现货**）、secid 形式的市场号解析、版本比较，以及 mock fetch 下的合并（含 `carryForward` 不降级）、搜索兜底顺序与期货主连补全、K线/分时/明细解析、交易时段与调度决策（**A 股 / 港股 / 美股 / 韩股四条轨 + 期货与现货的持续刷新**）
* **`test/alerts.test.js`** — 提醒判定：上破/下跌价、涨幅/跌幅（含负值取绝对值）、各板块涨跌停（10/20/30）、量比异动、N 分钟急涨急跌（注入历史采样）、未启用/无行情不触发
* **`test/dom.test.js`** — jsdom 真跑：表格行渲染与列对齐、铃铛开/关、指数勾选即时生效、管理面板开合、`getComputedStyle` 验证 `hidden` 真的不显示、弹窗开合、键盘选择与右键菜单、**价格跳动高亮**（方向、自动摘类、可关闭）、联想下拉与**搜索失败文案**（不能漏 IPC 包装）、拖拽（含多指针与触摸场景）、状态栏休市文案、浮窗原地更新、K线窗口、提醒窗口回填与保存、**设置窗口**（五个分组、即时生效、快捷键录制、主题联动、Esc 关窗），以及**无边框窗口**（标题栏按钮、缩放手柄上报方向与位移、铺满状态类名、状态灯位置）

添加用例的原则：**优先用能复现真实 bug 的输入**。

* 测 `\uXXXX` 转义要用 `String.raw` 还原 wire 数据，直接写 `\u6d66` 会被 JS 提前解析、掩盖 bug
* 测 GBK 要用真实字节，不能用 UTF-8 字符串
* 测 `hidden` 要用 `getComputedStyle`，只断言 `element.hidden` 属性会漏掉 CSS 覆盖问题
* 测触摸/多指针要手工补 `pointerType` / `isPrimary`：jsdom 没有 `PointerEvent`，回退到 `MouseEvent` 后这两个字段不会生效，不补就会**假过**
* 拖拽用例末尾统一 `cleanupDrag()`，避免一条失败把「拖拽中」状态留给后面的用例

## 10. 编码约定

* 不引入 TypeScript / 打包器；CommonJS（主进程）+ 原生 ES（渲染层）
* 中文注释，解释「为什么」而不是「是什么」；每个易错点注明踩坑原因
* 主进程是**唯一数据写入方**，渲染层只读 store + 发指令
* 界面元素或 IPC 有改动后跑 `npm test`，静态审计会校验引用与桥接一致性
* Markdown 表格单元格保持短句，长说明放到表格外的列表，避免渲染时折行

## 11. 已知问题与决策记录

* **中证2000（932000）只有东方财富支持** — 保持内置；东财被拦时该指数显示 `--`，其余正常
* **雪球 suggest 需登录 cookie** — 保留为兜底通道，返回 `success:false` 时明确报错跳过，不再当「0 条」
* **便携版数据仍写 `%APPDATA%`** — 已知，长期计划改为跟随 exe 目录
* **未做代码签名** — 首次运行有 SmartScreen 提示，个人自用可接受
* **浮窗透明区域挡点击** — 已通过渲染后回报内容高度、窗口自适应解决
* **提醒每 5 分钟可能重复触发** — 有意设计：条件持续满足期间按冷却周期提醒，避免一次性错过
* **产物文件名必须是 ASCII** — GitHub Release 会抹掉非 ASCII 字符，导致 `-1.0.0-.-x64.exe` 这种废名；`validate-build-config.js` 已加静态拦截
* **节假日表需要逐年维护** — `CN_HOLIDAYS` 目前覆盖 2025–2026；漏列只会多发几个请求，不会漏数据
* **指数在非交易日仍显示上一交易日收盘价** — 属预期行为，状态栏会标注「周末休市 / 节假日休市」
* **Release 只由 `action-gh-release` 发布** — `npm run dist` 带 `--publish never`，避免 electron-builder 与 action 各发一次导致资产重复、说明被清空
* **不要引入 `undici` 做代理** — Electron 33 内置 Node 20.18，`require('undici')`（6.28+）直接抛 `webidl.util.markAsUncloneable is not a function`；ProxyAgent 也不能跨版本喂给全局 fetch。用 `net.fetch` + `session.setProxy`
* **浮窗收起/展开靠程序化 `setContentSize`** — `resizable:false` 的无边框透明窗口在 Windows 上仍可被程序缩放（已实测 46×46 ↔ 250×360）
* **搜索主通道 smartbox 的类型字段** — A股是 `GP-A`、港美股是 `GP`、场内基金是 `ETF`、场外基金是 `KJ*`（`jj` 市场），早期只放行 `/^GP/` 会把 ETF 全部丢掉
* **无边框窗口不要加外阴影** — 透明窗口的绘制范围就是窗口矩形，`box-shadow` 溢出部分会被裁掉；留边距当画布又会被裁成一圈生硬的暗边（像「窗口外面糊了一块」）。`test/audit.js` 有静态检查守着这条。
* **窗口 = 内容，不留透明边距** — 那圈边距会挡住点击，没有阴影就纯属浪费；缩放手柄改为压在内容最外圈 4px，标题栏 z-index 更高所以不挡窗口按钮。
* **右键拖动区会弹 Windows 系统菜单** — `-webkit-app-region: drag` 的区域被 Windows 当作窗口标题栏，右键会弹「还原 / 移动 / 大小 / 最小化 / 关闭」，跟自绘界面完全冲突。Electron 为这次点击发 `system-context-menu`，`preventDefault()` 即可拦住；浮窗在同一个事件里改弹自己的菜单（与 `context-menu` 去重，避免弹两层）。
* **浮窗禁最小化 + 显示前 restore** — `minimizable:false` 只去掉标题栏按钮和系统菜单项；实测「显示桌面」走的 `ShowWindow(SW_MINIMIZE)` 照样能最小化窗口（Electron 里 `isVisible()` 随后返回 false）。所以显示前统一先 `restore()` 再 `showInactive()`，不依赖最小化按钮是否被禁。
* **浮窗可能落在屏幕外** — 位置只在创建时算一次（右下角），之后用户拖动 / 换显示器 / 改分辨率 / 拔外接屏都可能把它留在不可见区域，`show()` 了也看不见，热键表现就是「打不开」。现在每次显示前 `clampFloatIntoWorkArea()` 夹回「窗口所在那块屏」的工作区（不是主屏，否则副屏用户会被拽走），再 `moveTop()` 压过其它置顶窗口。
* **热键要能换、失败要能看见** — 默认 `Ctrl+Shift+M` 恰好是多数输入法的简繁切换键，被占用时 `globalShortcut.register` 只返回 `false`，以前静默失败，用户只会觉得「时灵时不灵」。现在设置页可换 / 可关（存 `settings.floating.hotkey`，空字符串 = 关闭），注册失败会写 warn 日志、进诊断、托盘标签不再显示该键，并在 `powerMonitor` resume 后补注册；`ensureDefaults()` 把老版本写死的 `Ctrl+Shift+M` 规范成 `CommandOrControl+Shift+M`。
* **全局热键要检查注册结果** — `globalShortcut.register` 被别的软件占用时只返回 `false`，静默失败的表现就是「热键时灵时不灵」；现在失败会记进诊断、写一条 warn 日志，托盘标签也不再显示这个组合键，并在休眠唤醒后补注册。
* **透明窗口不能再刷 `backgroundColor`** — 会把透明区填实、圆角外露出直角（浮窗踩过这个坑），所以五个窗口统一不设底色
* **最大化交给系统** — 不用原生 `maximize` 也不用自绘铺满：transparent 窗口在 Windows 上原生最大化容易出黑底；改成用 Win+↑ / 拖到顶部，检测到铺满工作区后由渲染层去掉圆角
* **港股新浪字段与 A 股不同** — 现价在 `parts[6]`，A 股在 `parts[3]`，解析时必须按 symbol 前缀分派，否则会把昨收当现价
* **新浪美股是第三套布局** — 前缀 `gb_`（不是 `us_`），现价 `parts[1]`、涨跌幅 `parts[2]`、涨跌额 `parts[4]`
* **现货（XAU/XAG）在另外三个市场号里** — 122 金银美元（`Classify=FORPM`）、118 上金所（`SGE`）、123 港伦敦金银（`HKPM`）。它们不走 `Futures` 分类，必须按市场号识别；`XAU`/`XAG` 这类符号还要挡在「美股字母代码」分支之前，否则会被当美股加进自选。现货与期货一样：`decimals: null`（按接口原样）、不参与交易时段判断、没有成交量。
* **期货主连不在普通搜索结果里** — 搜「焦炭」只会返回合约和期权，主连（`114.jm`）必须搜「焦炭主连」才出现。现在 `searchEastmoney()` 会并查 `xx主连` 并把期货排在最前；腾讯/新浪这些通道没有期货，`prependFutures()` 会在它们返回结果后再补一次东财主连，避免「搜原油只看到一堆 ETF」。
* **期权（140./141.，Classify=HKDerivative）不支持** — 字段和期货不是一套，会在搜索结果里直接过滤掉。早期没过滤时它会被 `marketFromSuggest` 判成美股，加进自选后显示 `美` 且取不到数据。
* **广期所的 Classify 是 `GFEX` 而不是 `Futures`** — 只按 `Classify.includes('futures')` 判断会把碳酸锂这类标成美股，所以 `FUT_MARKET_NUMS` 还要按市场号兜一层（225 = 广期所）。
* **渐进合并不能把行降级成 `--`** — 两路并行、谁先回先画，但新浪不覆盖板块/韩股/期货/现货；先回那一路的合并结果里这些行是 `ok:false`，直接写进界面就是「有值 → -- → 有值」的闪。`carryForward(rows, prev)` 用上一轮的值兜住并标 `stale`，等真拿到新值再替换。
* **数字类 DOM 只在值变化时写** — 给 `textContent` 赋相同字符串也会替换文本节点、触发重绘；主窗口与浮窗都用 `setText()` 先比对。浮窗还按「自选/指数集合签名」决定是否重建结构，否则每 2 秒重建一次 innerHTML 会整块闪。
* **价格跳动高亮** — `.tick-up` / `.tick-down` 动画放在 `shared/theme.css`（四个窗口共用），由渲染层比较上一轮价格后加类，480ms 后摘掉；`settings.main.tickFlash` 可关，`prefers-reduced-motion` 时自动禁用。
* **期货的 secid 只能来自搜索或用户输入** — 同一个品种在不同交易所、不同月份是不同 secid，猜不出来。搜索结果的 `QuoteID` 直接存进 `sourceIds`；用户输入 `113.rb2612` 时把合约号（`rb2612`）当 code、整串存进 `sourceIds`；裸代码（`rb2612`）会被 `stocks:add` 拒绝并提示。期货精度不固定（螺纹钢整数、沪金 1 位），用 `decimals: null` 让界面按接口原样显示，不要 toFixed。
* **期货不做交易时段判断** — 国内日盘 + 夜盘（到次日 02:30）、外盘（COMEX/NYMEX）近乎 24 小时；逐品种建时段表维护成本太高。自选里有期货就保持刷新。
* **东财 `100.*` 是全球指数，不是美股** — 韩国 KOSPI 是 `100.KS11`、日经是 `100.N225`、道指是 `100.DJIA`。早期把 `head===100` 当美股，于是 KOSPI 被存成 `US/OTHER_US`、只在美股时段刷新（白天包括 A 股午休完全不动）。现在按 `100.` 前缀区分：韩国指数进 `KR`、其余进 `GLOBAL`，共用一条 08:00–14:30 的亚洲轨；`normalizeStocks()` 会把老数据自动纠正。
* **`push2` 可能整段超时，要记住上次成功的域名** — 部分网络（公司代理/运营商）下 `push2.eastmoney.com` 对 `100.*` 甚至全部标的都连不上，而 `push2delay` 正常。`fetchUlistRows()` 会记住上次成功的域名，避免每轮刷新先白等 6 秒超时；韩国 KOSPI 实测每 2 秒正常刷新。
* **东财美股没有 `100` 市场号** — 只有 `105`（纳斯达克）/ `106`（纽交所）/ `107`（AMEX）/ `153`（OTCBB），写死 `100` 会拿到 `rc:100` 空数据
* **美股在腾讯/新浪要带前缀** — 腾讯 `usAAPL.OQ`、新浪 `gb_aapl`，不带就查不到
* **东财板块只有东财有** — 新浪/腾讯通道必须显式跳过板块，否则会拼出 `shbk0475` 这种不存在的 symbol 白白发请求
* **港股节假日表要保守** — 漏列只是多发几个请求（无害），误填一个交易日会真的丢掉那天的数据
* **浮窗窗口必须等于内容** — 四周多一圈透明边就会挡住下面窗口的点击（项目踩过这个坑），所以浮窗不能用主窗口那套 padding 模型


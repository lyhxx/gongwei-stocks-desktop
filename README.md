# 工位看盘

<a href="https://github.com/lyhxx/gongwei-stocks-desktop/releases"><img src="https://img.shields.io/github/v/release/lyhxx/gongwei-stocks-desktop?style=flat-square&label=version&color=4D6BFE" alt="version"></a>
<img src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011%20x64-0078D4?style=flat-square&logo=windows11&logoColor=white" alt="platform">
<img src="https://img.shields.io/badge/Electron-33-47848F?style=flat-square&logo=electron&logoColor=white" alt="electron">
<img src="https://img.shields.io/badge/Node.js-20-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white" alt="node">
<img src="https://img.shields.io/badge/deps-electron--store%20%C2%B7%20ECharts%205-6E7681?style=flat-square" alt="deps">
<img src="https://img.shields.io/badge/tooling-electron--builder%2025%20%C2%B7%20jsdom%2024-6E7681?style=flat-square" alt="tooling">
<img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat-square" alt="license">

隐蔽、轻量的 Windows 桌面行情助手。常驻托盘，需要时一块小浮窗，不需要时不占地方。

不登录、不上报、没有账号体系；行情直连公开接口，配置只落在本机。

---

## 界面

<table>
<tr>
<td width="50%"><img src="docs/images/main-dark.png" width="300" alt="主窗口（深色）"><br><sub>主窗口 · 深色</sub></td>
<td width="50%"><img src="docs/images/main-light.png" width="300" alt="主窗口（浅色）"><br><sub>主窗口 · 浅色</sub></td>
</tr>
<tr>
<td><img src="docs/images/settings.png" width="300" alt="设置窗口"><br><sub>设置 · 独立窗口，改动即时生效</sub></td>
<td><img src="docs/images/chart.png" width="300" alt="K 线窗口"><br><sub>K 线 / 分时 · 独立窗口</sub></td>
</tr>
<tr>
<td><img src="docs/images/float.png" width="190" alt="浮窗"><br><sub>桌面浮窗 · 透明置顶</sub></td>
<td><img src="docs/images/alert.png" width="260" alt="价格提醒"><br><sub>价格提醒 · 七类条件</sub></td>
</tr>
</table>

---

## 设计原则

- **不打扰** —— 不登录、不上报、无账号，配置只写本机
- **不打闲时流量** —— 默认只在交易时段请求，收盘后补抓一次最终价
- **单点故障不致命** —— 两路行情并行取数、按只合并，一条挂掉其余照常
- **一轮一个请求** —— 东方财富批量接口一次带回全部标的，标的再多也只有一次请求

## 支持的市场

| 市场 | 说明 |
| --- | --- |
| A 股 | 沪深京股票，代码 / 名称 / 拼音缩写 |
| 场内基金 | ETF / LOF，3 位小数，行尾标 `ETF` / `LOF` |
| 可转债 | 沪 `11xxxx` / 深 `12xxxx`，3 位小数 |
| 港股 | 5 位代码（`00700`），3 位小数 |
| 美股 | 字母代码（`AAPL`），按交易所自动匹配市场号 |
| 东财板块 | `BK` + 4 位（`BK0475`），显示板块点位 |
| 韩国指数 | `KOSPI` / `KS11`，韩股时段独立刷新 |
| 期货 | 国内商品 / 股指 + COMEX / NYMEX / CBOT / IPE |
| 现货金银 | `XAU` 黄金/美元、`XAG` 白银/美元、上金所、港伦敦金银 |

期货与现货的精度按接口原样显示（`3082`、`783.7`、`3666.07`），不强行补零。

## 功能

| 模块 | 说明 |
| --- | --- |
| 表格化自选 | 名称 · 代码 / 现价 / 涨跌 / 涨跌%，斑马纹、等宽数字 |
| 指数看板 | 内置 14 个常用指数，可勾选启停、拖拽排序 |
| 桌面浮窗 | 透明置顶，指数在上、个股在下，高度自适应内容 |
| 价格跳动高亮 | 数字变动瞬间底色闪红/绿并淡出，可关闭 |
| 交易时段感知 | 四个市场各按自己的时段请求，非交易时段明确标注 |
| K 线 / 分时 | 独立窗口，分时 / 日K / 周K / 月K，含均线与成交量 |
| 价格提醒 | 七类条件，桌面通知 + 提示音，同只 5 分钟冷却 |
| 无边框窗口 | 五个窗口自绘标题栏，圆角 + 描边，可拖边缩放 |
| 窗口记忆 | 主窗口的大小与位置会记住，下次启动原样还原 |
| 网络代理 | 跟随系统 / 不使用 / 手动，内置连通性测试 |
| 诊断 | 通道状态、代理走向、浮窗热键、8 路接口自检 |
| 检查更新 | 启动静默检查（20 小时一次），也可手动检查 |

### 交互

| 操作 | 方式 |
| --- | --- |
| 添加自选 | 顶部搜索框：代码 / 名称 / 拼音，回车或点选 |
| 调整顺序 | 按住自选行或指数卡片拖动 |
| 选中一行 | 单击，或 `↑` `↓` |
| 看 K 线 | 行尾 K 线图标，或选中行按 `Enter` |
| 设置提醒 | 行尾铃铛 |
| 移除自选 | 右键行 → 从自选中移除，或选中后按 `Del` |
| 刷新 | 标题栏刷新图标，或 `F5` |
| 搜索 | `Ctrl+F` |
| 调整窗口 | 拖边或四角缩放，大小与位置自动记住 |
| 浮窗显隐 | `Ctrl+Shift+M`（可在设置里更换或关闭） |
| 关闭窗口 | 标题栏 `✕`（进托盘）；设置窗口 `Esc` 也可关闭 |
| 退出程序 | 托盘图标右键 → 退出 |

### 添加示例

| 目标 | 输入 |
| --- | --- |
| A 股 / 基金 / 转债 | 代码、名称或拼音缩写（`600519`、`茅台`、`gzmt`） |
| 港股 / 美股 | `00700`、`AAPL`，或名称「腾讯控股」「苹果」 |
| 东财板块 | 板块名（`银行Ⅱ`）或 `BK0475` |
| 韩国指数 | `KOSPI`、`KS11` |
| 期货 | 搜「螺纹钢 / 焦炭 / 沪金」，主连自动排在最前 |
| 期货（指定合约） | `113.rb2612` 这种「市场号.合约」形式 |
| 现货金银 | `XAU`、`XAG`、`现货黄金`、`伦敦银` |

## 安装

到 [Releases](https://github.com/lyhxx/gongwei-stocks-desktop/releases) 下载：

| 类型 | 文件名 | 说明 |
| --- | --- | --- |
| 安装版 | `*-setup-x64.exe` | 创建开始菜单与桌面快捷方式 |
| 绿色单文件 | `*-portable.exe` | 免安装，双击即用 |
| 绿色解压版 | `*-win-x64.zip` | 解压后运行 |

环境：Windows 10 / 11 x64。安装包未购买代码签名，首次运行会有 SmartScreen 提示，
点「更多信息 → 仍要运行」即可。

## 数据来源

行情按 **东方财富 → 新浪** 两路并行拉取、按只合并：任一路先返回即采用，并可相互补全。

| 通道 | 地址 | 覆盖范围 |
| --- | --- | --- |
| 东方财富 | `push2.eastmoney.com` | A 股 / 港股 / 美股 / 指数 / 板块 / 期货 / 现货 |
| 新浪 | `hq.sinajs.cn` | A 股 / 港股 / 美股 / 指数（备份） |

**一轮刷新只发一个批量请求**：东方财富 `ulist.np` 一次带回全部自选与指数。
备用域名 `push2delay.eastmoney.com`，程序会记住上次成功的域名，避免反复撞超时。

搜索五层兜底：腾讯 smartbox → 东财 suggest → 新浪 suggest → 雪球 → 代码直通。

K 线与分时走东财历史接口（`push2his` / `trends2`），只在打开图表窗口时按需请求。

> 所有请求都指向公开行情接口，仅用于个人学习与自用。

## 交易时段

按北京时间判断，与本机时区无关。自选里没有对应市场的标的时，该条轨不启用。

| 市场 | 交易时段 | 收盘后 |
| --- | --- | --- |
| A 股 | 09:15–11:30、13:00–15:00 | 15:00–15:30 补抓一次 |
| 港股 | 09:30–12:00、13:00–16:00 | 16:00–16:30 补抓一次 |
| 美股 | 21:30–04:00（夏令时）/ 22:30–05:00 | 收盘后 30 分钟内补抓 |
| 韩股 | 08:00–14:30（无午休） | 14:30–15:00 补抓一次 |
| 期货 / 现货 | 几乎连轴（国内夜盘到次日 02:30） | 持续刷新 |

- 美股夏令时与节假日按规则自动计算，无需每年维护
- 韩国节假日未建表：假期里会多发几个请求，但不会漏数据
- 非交易时段状态栏显示「午间休市」「已收盘」「韩股周末休市」等
- 设置里关掉「仅交易时段请求」= **全天 24 小时**按间隔刷新

## 配置与隐私

- 配置只存在本机：`%APPDATA%\工位看盘\gongwei-stocks.json`
- 不向任何服务器上传数据，没有遥测与崩溃上报
- 通知的应用名取自 AppUserModelID（`com.gongwei.stocks.desktop`），
  开发态会自动在注册表登记显示名与图标
- 绿色单文件版仍写 `%APPDATA%`，「便携版数据本地化」在路线图上

## 常见问题

**状态显示「来源 none」并提示异常？**
两条通道同时失败，通常是网络问题。点标题栏左侧圆点看诊断；配了代理的话先用设置里的「测试连通性」。

**非交易时段数字不动？**
正常。默认只在交易时段请求；想随时刷新就关掉「仅交易时段请求」。

**搜不到某个期货 / 现货？**
期货请搜完整品种名（「焦炭」会自动带出主连），或输入 `113.rb2612`；现货搜 `XAU` / `现货黄金`。

**个别指数一直显示 `--`？**
少数指数仅由东财提供（如中证 2000），该通道不可用时它们为空，其余正常。

**K 线窗口打开是空的？**
点窗口顶部「接口自检」逐条确认；东财历史接口不通时图表为空，但行情列表不受影响。

**数字偶尔闪一下？**
已在 1.3.x 修掉「先消失再出现」的问题；保留的是刻意的价格跳动高亮，可在设置里关闭。

**关闭窗口后程序去哪了？**
在系统托盘。标题栏 `✕` 与关闭窗口一样是收进托盘，托盘右键可以真正退出。

## 路线图

**已完成**

- [x] ETF / LOF / 可转债
- [x] A 股 / 港股 / 美股交易时段与交易日感知
- [x] 东财板块自选
- [x] 无边框界面，Windows 11 原生风格重构（表格化列表 + 设置独立窗口）
- [x] K 线 / 分时独立窗口
- [x] 价格提醒七类条件与跳动高亮
- [x] 韩国指数、期货、现货金银
- [x] 拖拽排序、网络代理、应用内检查更新

**计划中**

- [ ] **分组管理** —— 多组自选列表，浮窗按组切换
- [ ] **ETF / 基金成分股** —— 查看基金持仓与权重，联动个股行情
- [ ] **场外基金净值** —— 净值型基金按日取净值，显示昨日净值与涨跌
- [ ] **基金折溢价** —— ETF / LOF 的 IOPV 与折溢价率
- [ ] **持仓与盈亏** —— 记录成本与数量，统计今日与持仓盈亏
- [ ] **老板键** —— 一键隐藏全部窗口，托盘图标可伪装
- [ ] **数据备份** —— 自选与设置导出 / 导入
- [ ] **绿色版数据本地化** —— 便携版配置写入程序同级目录
- [ ] **自动更新** —— 接入 `electron-updater` 静默更新
- [ ] **跨平台** —— macOS / Linux 适配（当前仅 Windows）

## 开发

```bash
npm install     # 安装依赖
npm start       # 本地运行
npm test        # 打包配置校验 + 静态审计 + 行情/提醒单测 + DOM 交互测试
npm run dist    # 产出安装版 / 绿色单文件 / 绿色解压版
```

环境：Node.js 20+、Windows。

架构、IPC 契约、存储结构、扩展方式与踩坑记录见 [开发文档](docs/DEVELOPMENT.md)，
版本变更见 [CHANGELOG.md](CHANGELOG.md)。

技术选型上有意保持克制：Electron 33 + 原生 ES/CSS，没有前端框架与打包器，
主进程是唯一数据写入方，渲染层只能通过 `window.gongwei` 调用。

## 许可

[MIT](LICENSE)

---

文档与这一轮界面重构在 DeepSeek Harness 中完成。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

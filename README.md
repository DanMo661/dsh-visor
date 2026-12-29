<div align="center">

<img src="icon.svg" width="84" height="84" alt="DSH Visor" />

# DSH Visor

**DeepSeek Harness 的极光驾驶舱 & ZCode 风格工作流工作台**

给 DeepSeek Harness 装上一块趁手的实时仪表盘，并把 ZCode 那套可复用多智能体工作流完整搬进来——零第三方依赖、明暗主题原生跟随、装完即用。

[![CI](https://github.com/DanMo661/dsh-visor/actions/workflows/ci.yml/badge.svg)](https://github.com/DanMo661/dsh-visor/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-visor?style=flat-square&color=CB3837&logo=npm)](https://www.npmjs.com/package/dsh-visor)
[![npm downloads](https://img.shields.io/npm/dm/dsh-visor?style=flat-square&color=0EA5E9)](https://www.npmjs.com/package/dsh-visor)
[![Version](https://img.shields.io/badge/version-1.1.0-4D6BFE?style=flat-square)](CHANGELOG.md)
[![Stars](https://img.shields.io/github/stars/DanMo661/dsh-visor?style=flat-square&color=F59E0B)](https://github.com/DanMo661/dsh-visor/stargazers)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%20~%200.3.x-6366F1?style=flat-square)](#几点说明)

**简体中文** · [English](README.en.md) · [在线预览](https://danmo661.github.io/dsh-visor/) · [更新日志](CHANGELOG.md) · [交流讨论](https://github.com/DanMo661/dsh-visor/discussions)

<br />

<img src="assets/hero-showcase.png" width="100%" alt="DSH Visor 全景：极光 TPS 仪表盘与 ZCode 风格工作流运行卡" />

</div>

### 30 秒安装

- **命令行一行安装（npm）**：`dsh plugin --profile desktop add dsh-visor`（24 小时内尝鲜最新版可指定 `dsh-visor@1.1.0`）
- **对话里直接让 Agent 装**：`请用 plugin_manager 的 install_bundle 安装 dsh-visor`
- **图形界面 / 插件市场**：插件管理 → 搜索或粘贴 `dsh-visor` / `https://github.com/DanMo661/dsh-visor`（详见 [安装与升级](#安装与升级)）

<details>
<summary>查看明暗双主题单屏输入区实机图</summary>
<br />
<div align="center">
  <img src="assets/hero-light.png" width="49%" alt="浅色主题下的 DSH Visor 输入区全景" />
  <img src="assets/hero-dark.png" width="49%" alt="深色主题下的 DSH Visor 输入区全景" />
</div>
</details>

---

平时用 DeepSeek Harness 写代码，总免不了频繁盯着几件事：现在吐字快不快、这轮大概花了多少、上下文是不是快顶到头了、后台子智能体跑到哪一步、GLM 额度还剩多少，还有跑顺手的多智能体工作流下次怎么一键复用。**DSH Visor** 把这些零散的小工具收进同一个插件里，支持在内置「Visor 设置」中按模块自由开关。

| 模块 | 解决什么问题 |
| :--- | :--- |
| [**极光状态条与可观测浮层**](#极光状态条) | 输入框底下实时看滚动速度（>300 tok/s 触发极光）、10+ 厂商分段花费账本、TPS 折线图、缓存命中与上下文告警 |
| [**ZCode 风格工作流**](#zcode-风格工作流) | 把常用编排存成文件带参复用，对话里看横向阶段轨，支持置顶、3 套内置模板、历史 Diff 对比、报告导出与时间线抽屉 |
| [**模型面板与思考滑杆**](#模型面板与思考滑杆) | 左挑服务商、右选模型，底栏直接拖思考强度和团队协作开关，切模型时窗口纹丝不动 |
| [**GLM 额度双环**](#glm-额度双环) | 切到 GLM Coding Plan 自动亮起 5 小时与每周双环，悬停看明细、重置倒计时与消耗速率 ETA 预警 |
| [**状态胶囊与子智能体卡片**](#状态胶囊与子智能体卡片) | 谁在跑、跑了多久、用的什么模型、消耗多少 Token/花费一目了然，随时可停，失败一键复制报错 |
| [**权限模式着色 & Visor 设置**](#权限模式着色) | 四档权限按颜色区分；支持按模块开关、币种/汇率/自定义单价、阈值与独立动效开关，多窗口自动同步 |

---

## 极光状态条

替换输入框底部的统计条，并把紧挨着的上下文按钮也套上同款圆角胶囊。速度、花费、缓存、上下文四个读数都在视线余光里，平时不用特意点开看。

<div align="center">
  <img src="assets/tps-hud-aurora.png" width="49%" alt="浅色详细模式：334 tok/s 极光档与实时会话统计" />
  <img src="assets/tps-hud-compact.png" width="49%" alt="深色简洁模式：268 tok/s 紫档与红档上下文提醒" />
</div>

- **滚动吐字速度与折线图**：只算最近 20 次已完成采样的解码速率（不含首字等待），聊到上百轮也不会被早期的历史速度拖住；冲过 `300 tok/s` 会触发流动极光和星屑，并在详情浮层内附带近期 TPS 迷你折线图；按会话持久在本地（滚动保留最近 60 个会话），刷新页面接着用。
- **分段花费账本、缓存与上下文**：内置 DeepSeek 官方人民币峰谷价，以及 GLM / MiMo / GPT / Claude / Gemini / Qwen / Kimi / MiniMax 公开价目表；按 `tokenUsage` 增量分段记账，中途切模型或跨峰谷依然准确，同时统计今日与近 7 日累计花费；支持低缓存命中率与 TTFT 尖峰轻提示。
- **点击展开详情浮层**：点击统计组或 Token 组胶囊即可原地向上弹出原生风格详情浮层——分别展示**会话统计**（模型用时、工具用时、平均首字 TTFT、TPS 折线图与全程平均、估算花费、当前模型与单行费率，右上角齿轮直达 **Visor 设置**）与 **Token 用量**（缓存命中率、未缓存输入、缓存读取/写入、输出与推理 token 明细）；鼠标与键盘互斥切换，支持 `Esc` 与外点关闭。
- **简洁 / 详细自适应**：实时跟着原生 `ui-chat.performanceUsage` 设置切换——切到简洁模式只收起轮次和步数，速度、花费、总 token、缓存、上下文与点击详情浮层照常可用。

<details>
<summary>查看色阶阈值、计价与 Visor 设置说明</summary>

- **速度六档**：`< 70` 红 · `≥ 70` 黄 · `≥ 120` 绿 · `≥ 180` 蓝 · `≥ 250` 紫 · `> 300` 极光渐变 + 星屑（首次越线带一圈扩散光环）
- **缓存命中**：`≥ 95%` 绿 · `≥ 85%` 黄 · 其余红
- **上下文占用**：`≤ 50%` 绿 · `> 50%` 黄 · `≥ 70%` 红并带轻脉冲提醒
- **估算花费与设置**：可在 **Visor 设置**（会话统计浮层齿轮或工作流中心工具栏打开）中开关任意模块、切换 `¥ / $`、调整 `USD/CNY` 汇率、配置自定义单价（`model=in,hit,out`）、自定义色阶阈值及独立关闭极光/粒子动效；设置与账本支持多窗口 `localStorage` 实时同步。未收录模型显示 `≈ —`，仅作参考，以实际账单为准。

</details>

---

## ZCode 风格工作流

写过一次顺手的多智能体编排，下次没必要再重新敲一遍长提示词。`v1.0.0` 把原先独立的 `dsh-workflows` 合并了进来，并照着 ZCode 的交互细节重新补齐；`v1.1.0` 进一步加入了置顶收藏、零消耗模板、运行 Diff 对比与报告导出。

### 1. 已保存工作流中心

在侧栏「自动化任务」旁集成「工作流」页签（宿主页面结构变动时自动退回独立入口）。全局工作流置顶、项目工作流随后按双栏卡片排布，支持**收藏置顶**、`已置顶 / 待修复` 快速筛选与 **3 套零消耗开箱模板**（`parallel-code-review`、`bug-fix-verify`、`research-compare`）。

<div align="center">
  <img src="assets/workflow-hub-light.png" width="49%" alt="浅色主题下的已保存工作流中心" />
  <img src="assets/workflow-hub-dark.png" width="49%" alt="深色主题下的已保存工作流中心" />
</div>

无参的项目工作流点「运行」直接开跑；全局或带参工作流会弹出参数框，全局工作流还能当场指定要跑在哪个项目里。详情页可在「定义」和「历史」间切换，支持内联编辑元数据与脚本（带头部与 JS 语法校验）、**两次运行并排 Diff 对比**（含「对比上次成功」快捷按钮）、一键复制定时命令、跨项目互转、AI 泛化提升为全局，以及导入导出 `.dwf.js` / ZCode `.dwf.ts`。

### 2. 对话内的草稿预览与横向运行卡

助手刚开始写工作流脚本时，对话里会先亮起轻量的草稿预览，实时显示已经写出的阶段；真正跑起来以后，冗长的工具 JSON 自动折成一行摘要，紧接着挂出 ZCode 风格的横向阶段轨道卡——并行分支、阶段重入回环弧线、中性取消态和结算后的耗时 / Token / 估算花费汇总一应俱全。

<div align="center">
  <img src="assets/workflow-card-light.png" width="49%" alt="浅色主题下的对话内工作流运行卡" />
  <img src="assets/workflow-card-dark.png" width="49%" alt="深色主题下的对话内工作流运行卡" />
</div>

跑完觉得顺手？直接点卡片上的「保存」就能零消耗存成本地工作流（带实时重名与覆盖提示），也可以让助手先帮你把写死的路径整理成参数再存。

### 3. 实时时间线抽屉

点开输入框上方的活动胶囊，切到「工作流」目录并点任意一条运行记录，右侧直接滑出时间线抽屉：通过 SSE 实时跟进阶段日志、看来源与参数、一键导出 Markdown / JSON 时间线报告、随时就地停止，点里面的任意子智能体直接跳进右侧边栏看它的完整对话。

<div align="center">
  <img src="assets/workflow-drawer-light.png" width="49%" alt="浅色主题下的右侧时间线抽屉" />
  <img src="assets/workflow-drawer-dark.png" width="49%" alt="深色主题下的右侧时间线抽屉" />
</div>

<details>
<summary>常用 <code>/workflow</code> 命令与本地文件位置</summary>

- `/workflow list` — 列出当前项目与全局已保存的工作流
- `/workflow <名称> key=value` — 带参数直接运行指定工作流
- `/workflow save <名称> [--global] [--force]` — 把刚跑通的编排存为项目或全局工作流
- `/workflow import <路径>` — 导入 ZCode 的 `.dwf.ts` 或本地 `.dwf.js`
- `/workflow delete <名称>` — 删除指定工作流
- **存储路径**（与原 `dsh-workflows` 100% 兼容，零迁移成本）：项目级 `<项目>/.dsh/workflows/*.dwf.js`，全局级 `~/.dsh/workflows/*.dwf.js`，运行记录与时间线快照保存在 `~/.dsh/dsh-workflows/`。

</details>

---

## 模型面板与思考滑杆

把原生模型菜单换成了左右双栏：左边选服务商，右边选模型，底下顺手放了思考强度滑杆和「智能体团队协作」开关（宿主支持时自动出现）。开着面板切换模型或拖滑杆，窗口位置完全不跳动，切完在顶部给一条 3 秒自动收起的轻提示。

<div align="center">
  <img src="assets/model-picker-light.png" width="49%" alt="浅色主题下的双栏模型选择面板" />
  <img src="assets/model-picker-dark.png" width="49%" alt="深色主题下的双栏模型选择面板" />
</div>

拉到最高档（Max）时轨道会叠上对称分层流光粒子（普通模型蓝→绿，GLM FlashX / Highspeed 走蓝→紫高速档），系统开启「减少动态效果」或在 Visor 设置中关闭动效时自动静默。

---

## GLM 额度双环

切到 GLM Coding Plan 路由时，模型按钮左边会自动亮起同心双环（用其他模型时零请求、不占位）：外环看 5 小时窗口，内环看每周窗口，鼠标移上去展开明细、重置倒计时、零额外请求的消耗速率 ETA 预测和手动刷新。

<div align="center">
  <img src="assets/quota-ring-light.png" width="49%" alt="浅色主题下的 GLM 额度双环与面板" />
  <img src="assets/quota-ring-dark.png" width="49%" alt="深色主题下的 GLM 额度双环与面板" />
</div>

---

## 状态胶囊与子智能体卡片

输入框上方常驻一行紧凑胶囊：待办在左，活动汇总在右。子智能体跑起来时显示「活跃中 N」，点开能看名册（含内联 Token 与估算花费）、就地停止，失败条目支持一键复制错误信息；全部结束后自动变成「已完成 N」留在原处，刷新或切走回来都在。

<div align="center">
  <img src="assets/capsule-live.png" width="49%" alt="运行中的状态胶囊与活动名册" />
  <img src="assets/capsule-summary.png" width="49%" alt="任务结束后的常驻完成汇总" />
</div>

浮层底部挂着子智能体、工作流、命令三个目录；对话流里每次派发子智能体也会画成一张带计时和固定配色小表情的卡片，同一个子智能体在胶囊、目录和对话里永远保持同一种颜色。

<div align="center">
  <img src="assets/capsule-directory.png" width="49%" alt="带模型标签的子智能体目录" />
  <img src="assets/tool-cards.png" width="49%" alt="对话流里的子智能体卡片" />
</div>

---

## 权限模式着色

左下角权限触发器按当前档位直接着色：完全权限橙色、工作区内修改蓝色、仅可查看绿色、自动审查紫色。

<div align="center">
  <img src="assets/permission-modes-light.png" width="49%" alt="浅色主题下的四种权限模式" />
  <img src="assets/permission-modes-dark.png" width="49%" alt="深色主题下的四种权限模式" />
</div>

---

## 安装与升级

**1. 命令行（npm 预构建，推荐）**：

```bash
dsh plugin --profile desktop add dsh-visor
# 或直接从 GitHub 仓库安装：
dsh plugin --profile desktop add github:DanMo661/dsh-visor
```

**2. 直接在 DSH 对话里让 Agent 装**：

```text
请用 plugin_manager 的 install_bundle 安装 dsh-visor
```

**3. 图形界面 / 插件市场**：在 `dsh-market` 搜索 `dsh-visor` 一键安装，或在「插件管理 → 添加插件」输入 `dsh-visor`（或粘贴 `https://github.com/DanMo661/dsh-visor`）。

装完重启 DSH 并刷新页面即可，禁用或卸载后所有改动自动还原。

> **升级提示**：如果之前装过旧名 `dsh-zui`、`dsh-tps-aurora` 或独立的 `dsh-workflows`，启用 `dsh-visor v1.1.0` 前请先把它们禁用或卸载，避免重复占槽位和 `/workflow` 命令。已有工作流文件保存在 `.dsh/workflows/` 与 `~/.dsh/workflows/`，无需迁移。

---

## 几点说明

- 在 DeepSeek Harness `0.2.2-rc.5 ~ 0.3.0-rc.2`（Windows Desktop）上实测通过，零第三方运行时依赖，纯本地运行、无遥测。
- GLM 额度查询的 API Key 只在 Host 侧按凭据引用读取并请求官方接口，绝不传给浏览器，也不进日志。
- 子智能体的模型标签只做展示，实际派发模型仍由 DSH 自身设置决定。
- 欢迎查阅 [更新日志](CHANGELOG.md)、[贡献指南](CONTRIBUTING.md) 或在 [Discussions](https://github.com/DanMo661/dsh-visor/discussions) 分享你的工作流模板与想法。

## 许可与致谢

本项目以 MIT 协议开源，详见 [LICENSE](LICENSE)。

部分动效思路与交互细节参考了智谱开源的 [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0，其中最高档粒子已重写）；工作流子系统由原独立插件 [DSH-Workflows](https://github.com/DanMo661/DSH-Workflows) 并入；Host 侧 GLM 额度代理路由参考了 [Everglow28/dsh-glm-quota-dock](https://github.com/Everglow28/dsh-glm-quota-dock)（MIT）。完整归属见 [NOTICE.md](NOTICE.md)。

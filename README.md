<div align="center">

<img src="icon.svg" width="84" height="84" alt="DSH Visor" />

# DSH Visor

给 DeepSeek Harness 装上一块趁手的仪表盘，顺手把 ZCode 那套工作流也搬了过来。

[![Version](https://img.shields.io/badge/version-1.0.2-4D6BFE?style=flat-square)](package.json)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%20~%200.3.x-6366F1?style=flat-square)](#几点说明)

**简体中文** · [English](README.en.md)

<br />

<img src="assets/hero-light.png" width="49%" alt="浅色主题下的 DSH Visor 输入区全景" />
<img src="assets/hero-dark.png" width="49%" alt="深色主题下的 DSH Visor 输入区全景" />

</div>

<br />

平时用 DeepSeek Harness 写代码，总免不了频繁盯着几件事：现在吐字快不快、这轮大概花了多少、上下文是不是快顶到头了、后台子智能体跑到哪一步、GLM 额度还剩多少，还有跑顺手的多智能体工作流下次怎么一键复用。**DSH Visor** 把这些零散的小工具收进同一个插件里，装完即用，样式完全跟随 DSH 的明暗主题。

| 模块 | 解决什么问题 |
| :--- | :--- |
| [**极光状态条**](#极光状态条) | 输入框底下实时看滚动速度（>300 tok/s 触发极光）、本会话估算花费、缓存命中和上下文告警 |
| [**ZCode 风格工作流**](#zcode-风格工作流) | 把常用编排存成文件带参复用，对话里看横向阶段轨，跑完一键保存，点胶囊直达时间线抽屉 |
| [**模型面板与思考滑杆**](#模型面板与思考滑杆) | 左挑服务商、右选模型，底栏直接拖思考强度和团队协作开关，切模型时窗口纹丝不动 |
| [**GLM 额度双环**](#glm-额度双环) | 切到 GLM Coding Plan 自动亮起 5 小时与每周双环，悬停看用量明细和重置倒计时 |
| [**状态胶囊与子智能体卡片**](#状态胶囊与子智能体卡片) | 谁在跑、跑了多久、用的什么模型一目了然，随时可停，结束后汇总常驻在原处 |
| [**权限模式着色**](#权限模式着色) | 四档权限按颜色区分，开着高权限一眼就能察觉 |

---

## 极光状态条

替换输入框底部的统计条，并把紧挨着的上下文按钮也套上同款圆角胶囊。速度、花费、缓存、上下文四个读数都在视线余光里，平时不用特意点开看。

<div align="center">
  <img src="assets/tps-hud-aurora.png" width="49%" alt="浅色详细模式：334 tok/s 极光档与实时会话统计" />
  <img src="assets/tps-hud-compact.png" width="49%" alt="深色简洁模式：268 tok/s 紫档与红档上下文提醒" />
</div>

- **滚动吐字速度**：只算最近 20 次已完成采样的解码速率（不含首字等待），聊到上百轮也不会被早期的历史速度拖住；冲过 `300 tok/s` 会触发流动极光和星屑，并按会话记在本地（自动滚动保留最近 60 个会话），刷新页面接着用。
- **花费、缓存与上下文**：本会话估算花费、总 token、缓存命中和上下文占比都在同一行排开，超阈值自动换色提醒；宽窄屏自动适配且不会出现重复币符。
- **点击展开详情浮层**：点击统计组或 Token 组胶囊即可原地向上弹出原生风格详情浮层——分别展示**会话统计**（模型用时、工具用时、平均首字 TTFT、近期与全程平均 TPS、估算花费、当前模型与单行费率/无价目说明）与 **Token 用量**（缓存命中率、未缓存输入、缓存读取/写入、输出与推理 token 明细）；两组浮层鼠标与键盘互斥切换，支持 `Esc` 与外点关闭。
- **简洁 / 详细自适应**：实时跟着原生 `ui-chat.performanceUsage` 设置切换——切到简洁模式只收起轮次和步数，速度、花费、总 token、缓存、上下文与点击详情浮层照常可用。

<details>
<summary>查看色阶阈值与计价说明</summary>

- **速度六档**：`< 70` 红 · `≥ 70` 黄 · `≥ 120` 绿 · `≥ 180` 蓝 · `≥ 250` 紫 · `> 300` 极光渐变 + 星屑（首次越线带一圈扩散光环）
- **缓存命中**：`≥ 95%` 绿 · `≥ 85%` 黄 · 其余红
- **上下文占用**：`≤ 50%` 绿 · `> 50%` 黄 · `≥ 70%` 红并带轻脉冲提醒
- **估算花费**：按 `tokenUsage` 与当前/最近一次请求的模型静态价目表推算（DeepSeek 按官方人民币峰谷价，内置其他模型按美元价 × 7.2 折算，未收录模型显示 `≈ —`；仅作参考，以实际账单为准）

</details>

---

## ZCode 风格工作流

写过一次顺手的多智能体编排，下次没必要再重新敲一遍长提示词。`v1.0.0` 把原先独立的 `dsh-workflows` 合并了进来，并照着 ZCode 的交互细节重新补齐了一遍。

### 1. 已保存工作流中心

在侧栏「自动化任务」旁集成「工作流」页签（宿主页面结构变动时自动退回独立入口）。全局工作流置顶、项目工作流随后按双栏卡片排布，每张卡片直接带着最近一次运行状态和参数标签。

<div align="center">
  <img src="assets/workflow-hub-light.png" width="49%" alt="浅色主题下的已保存工作流中心" />
  <img src="assets/workflow-hub-dark.png" width="49%" alt="深色主题下的已保存工作流中心" />
</div>

无参的项目工作流点「运行」直接开跑；全局或带参工作流会弹出参数框，全局工作流还能当场指定要跑在哪个项目里。详情页可以在「定义」和「历史」之间切换，直接在线改说明和参数，也支持在项目与全局间互转、交由助手泛化路径，以及导入导出 `.dwf.js` / ZCode 的 `.dwf.ts`。

### 2. 对话内的草稿预览与横向运行卡

助手刚开始写工作流脚本时，对话里会先亮起轻量的草稿预览，实时显示已经写出的阶段；真正跑起来以后，冗长的工具 JSON 自动折成一行摘要，紧接着挂出 ZCode 风格的横向阶段轨道卡——并行分支、阶段重入回环弧线、中性取消态和结算后的耗时 / Token 汇总一应俱全。

<div align="center">
  <img src="assets/workflow-card-light.png" width="49%" alt="浅色主题下的对话内工作流运行卡" />
  <img src="assets/workflow-card-dark.png" width="49%" alt="深色主题下的对话内工作流运行卡" />
</div>

跑完觉得顺手？直接点卡片上的「保存」就能零消耗存成本地工作流（带实时重名与覆盖提示），也可以让助手先帮你把写死的路径整理成参数再存。

### 3. 实时时间线抽屉

点开输入框上方的活动胶囊，切到「工作流」目录并点任意一条运行记录，右侧直接滑出时间线抽屉：通过 SSE 实时跟进阶段日志、看来源与参数、随时就地停止，点里面的任意子智能体直接跳进右侧边栏看它的完整对话。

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

拉到最高档（Max）时轨道会叠上对称分层流光粒子（普通模型蓝→绿，GLM FlashX / Highspeed 走蓝→紫高速档），系统开启「减少动态效果」时自动静默。

---

## GLM 额度双环

切到 GLM Coding Plan 路由时，模型按钮左边会自动亮起同心双环（用其他模型时零请求、不占位）：外环看 5 小时窗口，内环看每周窗口，鼠标移上去展开明细、重置倒计时和手动刷新。

<div align="center">
  <img src="assets/quota-ring-light.png" width="49%" alt="浅色主题下的 GLM 额度双环与面板" />
  <img src="assets/quota-ring-dark.png" width="49%" alt="深色主题下的 GLM 额度双环与面板" />
</div>

---

## 状态胶囊与子智能体卡片

输入框上方常驻一行紧凑胶囊：待办在左，活动汇总在右。子智能体跑起来时显示「活跃中 N」，点开能看名册并就地停止；全部结束后自动变成「已完成 N」留在原处，刷新或切走回来都在。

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

**1. 直接在 DSH 对话里让 Agent 装**

```text
请用 plugin_manager 的 install_bundle 安装 https://github.com/DanMo661/dsh-visor
```

**2. 图形界面**：插件管理 → 添加插件 → 粘贴 `https://github.com/DanMo661/dsh-visor`。

**3. 命令行**：

```bash
dsh plugin --profile desktop add github:DanMo661/dsh-visor
```

装完重启 DSH 并刷新页面即可，禁用或卸载后所有改动自动还原。

> **升级提示**：如果之前装过旧名 `dsh-zui`、`dsh-tps-aurora` 或独立的 `dsh-workflows`，启用 `dsh-visor v1.0.2` 前请先把它们禁用或卸载，避免重复占槽位和 `/workflow` 命令。

---

## 几点说明

- 在 DeepSeek Harness `0.2.2-rc.5 ~ 0.3.0-rc.2`（Windows Desktop）上实测通过，零第三方运行时依赖。
- GLM 额度查询的 API Key 只在 Host 侧按凭据引用读取并请求官方接口，绝不传给浏览器，也不进日志。
- 子智能体的模型标签只做展示，实际派发模型仍由 DSH 自身设置决定。

## 许可与致谢

本项目以 MIT 协议开源，详见 [LICENSE](LICENSE)。

部分动效思路与交互细节参考了智谱开源的 [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0，其中最高档粒子已重写）；工作流子系统由原独立插件 [DSH-Workflows](https://github.com/DanMo661/DSH-Workflows) 并入；Host 侧 GLM 额度代理路由参考了 [Everglow28/dsh-glm-quota-dock](https://github.com/Everglow28/dsh-glm-quota-dock)（MIT）。完整归属见 [NOTICE.md](NOTICE.md)。

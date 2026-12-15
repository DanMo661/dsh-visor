<div align="center">

<img src="icon.svg" width="88" height="88" alt="DSH Visor" />

# DSH Visor

**DeepSeek Harness 一体化界面、工作流与实时状态增强**

上方状态胶囊与子智能体卡片 · 中间双栏模型面板、思考滑杆、额度双环与权限着色 · 下方极光 TPS、缓存命中、会话花费与上下文告警 · 对话流与侧栏集成 ZCode 风格已保存工作流

[![License](https://img.shields.io/badge/license-MIT-2da442)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.0-4D6BFE)](package.json)

**简体中文** · [English](README.en.md)

</div>

## 做了什么

只动输入框上下左右这一小圈，聊天正文和其余页面保持原样。平时用 DeepSeek Harness 写代码，最常盯着的几件事——模型和推理档、子智能体谁在跑、GLM 额度剩多少、现在吐字有多快、这轮花了多少钱、上下文是不是快满了——全收进这一个包里，不用装一堆零散插件。

<div align="center">
  <img src="assets/hero-light.png" width="49%" alt="浅色主题下的输入区" />
  <img src="assets/hero-dark.png" width="49%" alt="深色主题下的输入区" />
</div>

| 位置 | 功能 | 说明 |
| --- | --- | --- |
| 输入框下方 | [极光 TPS 与会话仪表](#极光-tps-与会话仪表) | 滚动 TPS 六档色阶（>300 极光）、本会话估算花费、总 token、缓存命中色阶、上下文告警 |
| 输入框右下 | [模型选择面板与思考滑杆](#模型选择面板与思考滑杆) | 左 provider 右模型，切模型面板不抖，底部带思考强度滑杆和团队协作开关 |
| 模型旁 | [GLM 额度双环](#glm-额度双环) | 同心双环一眼看 5 小时和每周用量，悬停看明细和重置时间 |
| 输入框上方 | [状态胶囊](#状态胶囊) | 子智能体活跃中 / 已完成常驻汇总，点开直接看名册、停止任务或进目录 |
| 对话流内 | [子智能体卡片](#子智能体卡片) | 每次派发子智能体都有实时状态、计时和固定配色的小表情卡 |
| 输入框左下 | [权限模式配色](#权限模式配色) | 四种权限模式按颜色区分，高权限一眼看得出来 |
| 对话流 / 侧栏 | [ZCode 风格工作流](#zcode-风格工作流) | 已保存工作流中心、横向阶段运行卡、流式草稿卡、活动胶囊时间线抽屉与 `/workflow` 命令 |

## 极光 TPS 与会话仪表

通过公开的 `conversation.composer.dock` 槽替换原生 `activity` / `usage` 两格，并给紧挨着的原生上下文按钮套上同款圆角胶囊壳（点开明细的功能照常保留）。

<div align="center">
  <img src="assets/tps-hud-aurora.png" width="96%" alt="334 tok/s 极光档实拍" />
</div>

<div align="center">
  <img src="assets/tps-hud-compact.png" width="96%" alt="compact 简洁模式实拍：收起轮次步数，保留总 token 与 51% 黄色上下文告警" />
</div>

- **滚动 TPS**：只算最近 20 次已完成采样的 token 加权解码速度（`decodeTokens ÷ decodeMs`，不含首 token 等待），聊到上百轮也不会被早期的历史速度拖住；悬浮提示里会同时给出全程平均。采样按会话存在 `localStorage`，刷新页面接着用。
  - `< 70` 红 · `≥ 70` 黄 · `≥ 120` 绿 · `≥ 180` 蓝 · `≥ 250` 紫 · `> 300` 触发无缝极光渐变 + 闪烁星屑，首次越过 300 有一圈扩散光环。
- **本会话估算花费**：拿 `tokenUsage` 和最近一次请求的模型按单价估算（前面标 `≈`，实际以账单为准）。DeepSeek 走官方人民币峰谷价（UTC 周一至周五高峰段翻倍，未区分法定节假日），GLM / MiMo 等内置模型按美元挂牌价 × 7.2 折算，表里没有的模型显示 `≈ —`。
- **缓存命中与上下文占用**：缓存命中 `≥ 95%` 绿、`≥ 85%` 黄、其余红；上下文占用 `≤ 50%` 绿、`> 50%` 黄、`≥ 70%` 红并带外圈轻脉冲提醒。
- **简洁 / 详细模式**：实时跟着原生 `ui-chat.performanceUsage` 设置走。切到 `compact` 时只收起轮次/步数，总 token 跟 TPS、花费、缓存、上下文一起保留。

## 模型选择面板与思考滑杆

替换原生模型选择器：左边 provider，右边模型，底下是思考强度滑杆和「启用智能体团队协作」开关（宿主支持 `remote.agentTeams` 时自动出现）。开着面板切模型或拖滑杆，窗口位置纹丝不动；切完顶部弹一条「已从 X 切换至 Y」，3 秒后自动收掉。

滑杆拉到最高档（Max）时，普通模型叠蓝→绿流光，GLM FlashX / Highspeed 走蓝→紫高速档。0.9.0 重写了最高档的粒子动效：按 14px 轨道中线上下对称分层，由远景微尘、中景柔光点和带尾迹的流光叠出层次，两侧带柔和淡入淡出，在系统开启「减少动态效果」时自动关闭。

<div align="center">
  <img src="assets/model-picker-light.png" width="49%" alt="浅色主题下的模型选择面板" />
  <img src="assets/model-picker-dark.png" width="49%" alt="深色主题下的模型选择面板" />
</div>

## GLM 额度双环

切到 GLM Coding Plan 路由时，模型触发器左边会出现一组同心双环（不用这个路由时零请求、不占位）：

- 外环和旁边的数字是 **5 小时窗口**已用比例：`< 60%` 绿、`60–85%` 黄、`≥ 85%` 红；
- 内环是 **每周窗口**已用比例：平时蓝色，到 `60%` 转黄、`85%` 转红；
- 鼠标移上去展开面板，可以看到 5 小时、每周、工具（月）三个窗口的进度和重置时间，也能手动刷新或跳官方用量页。

<div align="center">
  <img src="assets/quota-ring-light.png" width="49%" alt="额度双环与悬浮面板" />
  <img src="assets/quota-ring-dark.png" width="49%" alt="深色主题下的额度面板" />
</div>

## 状态胶囊

输入框上方的一行状态胶囊：待办在左，智能体活动在右。有子智能体或后台任务在跑时显示「活跃中 N」，点开能看运行名册并就地停止；全部结束后变成「已完成 N」并常驻，刷新页面或切走回来都还在。

浮层底下还挂了三个目录：子智能体、工作流、命令。点子智能体目录里任意一行，直接把它的会话在右侧边栏打开；每一行右边都标着它正在用的模型和档位。

<div align="center">
  <img src="assets/capsule-live.png" width="49%" alt="活跃中胶囊与运行名册" />
  <img src="assets/capsule-summary.png" width="49%" alt="已完成胶囊与本轮总结" />
</div>

<div align="center">
  <img src="assets/capsule-directory.png" width="62%" alt="子智能体目录" />
</div>

## 子智能体卡片

对话流里派发子智能体的那一步，会渲染成一张带任务名、实时状态、计时和小表情的卡片；回合里的团队/子智能体触发节点也会带上对应发送者的头像。同一个子智能体在胶囊、名册和卡片里始终用同一种颜色。

<div align="center">
  <img src="assets/tool-cards.png" width="49%" alt="对话里的子智能体卡片" />
</div>

## 权限模式配色

左下角权限模式触发器按当前档位上色：完全权限橙色、工作区内修改蓝色、仅可查看绿色、自动审查紫色。

<div align="center">
  <img src="assets/permission-modes-light.png" width="49%" alt="四种权限模式" />
  <img src="assets/permission-modes-dark.png" width="49%" alt="深色主题下的四种权限模式" />
</div>

## ZCode 风格工作流

v1.0.0 起把原独立的 `dsh-workflows` 完整并入 DSH Visor，并按 ZCode 最新工作流界面继续补齐：

<div align="center">
  <img src="assets/workflow-hub-light.png" width="49%" alt="浅色主题下的已保存工作流中心" />
  <img src="assets/workflow-hub-dark.png" width="49%" alt="深色主题下的已保存工作流中心" />
</div>

<div align="center">
  <img src="assets/workflow-card-light.png" width="49%" alt="浅色主题下的对话内横向工作流运行卡" />
  <img src="assets/workflow-card-dark.png" width="49%" alt="深色主题下的对话内横向工作流运行卡" />
</div>

<div align="center">
  <img src="assets/workflow-drawer-light.png" width="49%" alt="浅色主题下的活动胶囊与右侧 RunTimeline 时间线抽屉" />
  <img src="assets/workflow-drawer-dark.png" width="49%" alt="深色主题下的活动胶囊与右侧 RunTimeline 时间线抽屉" />
</div>

- **已保存工作流中心**：在「自动化任务」旁集成「工作流」页签（页面结构不可用时自动退回独立侧栏入口）。全局工作流置顶、项目工作流随后（带 `当前` 徽标）按双栏卡片网格排布，带最近运行状态 `LastRunBadge` 与参数标签（超出 3 个折叠为 `+N`）。无参项目工作流点「运行」一键直跑；全局或带参工作流弹出运行框并支持 `Run in` 指定目标项目；卡片 `⋯` 菜单支持「移至项目…」、在对话里修订、AI 泛化提升为全局与导出 `.dwf.js`；详情页支持「定义 | 历史」切换与 `MetaEditor` 内联编辑元信息，工具栏支持 `.dwf.js`（零 token 直存）与 `.dwf.ts`（AI 协助移植）导入。
- **对话内 `WorkflowRunCard` 与 `WorkflowToolView`**：工具调用流式起草阶段时，`WorkflowToolView` 先以 `WorkflowDraftCard` 实时展示探测到的 `phase()` 阶段，一旦正式运行卡挂载或工具结算立即折叠为单行摘要并保留 `[脚本]` 展开开关。`WorkflowRunCard` 采用 ZCode 横向阶段轨道（按 `(title, titleOrdinal)` 分列、重入同一阶段不合并）、并行与回环 SVG 弧线、中性停止态（`cancelled`/`interrupted`/`stopped` 不标红错）、结算统计条（耗时、实时聚合子会话 token 总量、子智能体数、阶段数），以及零消耗一键「保存」气泡（200ms 防抖 `/check-name` 冲突与遮蔽提示 → `已保存` 芯片）。
- **活动胶囊联动 `RunTimeline` 抽屉**：在输入框上方活动胶囊的「工作流」目录里点击任意运行行，直接拉出右侧 `RunTimeline` 抽屉（带来源徽标、SSE 实时推送、纵向阶段脊柱、点击子智能体药丸打开右侧边栏、运行中可就地停止），点右上「管理」直达工作流中心。
- **`/workflow` 命令与数据兼容**：完整支持 `/workflow`（`list`、`<name> key=value`、`save [--global] [--force]`、`delete`、`import`），直接读取现有的 `<项目>/.dsh/workflows/` 与 `~/.dsh/workflows/`（或 `<DSH_HOME>/workflows/`）文件与运行记录，零迁移成本。

## 安装

**直接让 DSH 里的 Agent 帮着装**：

```
请用 plugin_manager 的 install_bundle 安装 https://github.com/DanMo661/dsh-visor
```

**图形界面**：插件管理 → 添加插件，填入仓库地址 `https://github.com/DanMo661/dsh-visor`。

**命令行**：

```bash
dsh plugin --profile desktop add github:DanMo661/dsh-visor
```

装完重启 DSH 并刷新页面即可。卸载或禁用后，所有改动都会还原成内置界面。如果你之前单独装过旧名 `dsh-zui`、`dsh-tps-aurora` 或独立的 `dsh-workflows`，启用 `dsh-visor` v1.0.0 前请先把它们禁用或卸载，避免抢占同一套槽位、`/workflow` 命令或 `/api/dsh-workflows/*` 路由。

## 兼容性与说明

- 在 DeepSeek Harness 0.2.2-rc.5 ～ 0.3.0-rc.2（Desktop，Windows）上开发并验证。
- 额度双环只在 GLM Coding Plan 路由下启用；API Key 由 Host 侧按凭据引用读取，仅用于请求智谱官方用量接口，不会发到浏览器或别处。
- 花费数字是按内置静态价目表算出的估算值，且整条会话按当前/最近一次模型计价，换过模型或跨峰谷段时仅供参考。
- 子智能体用的模型由 DSH 自身设置决定，插件只展示实际模型与档位，不替你改派发配置。

## 许可与致谢

本项目以 MIT 协议开源，见 [LICENSE](LICENSE)。

部分动效、工作流界面交互与局部架构参考了外部开源作品：子智能体的方块脸动作、胶囊进出场过渡、最高推理档滑杆的粒子概念，以及工作流中心、横向阶段运行卡与时间线抽屉的交互设计参考了智谱开源的 [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0，其中最高档粒子已重写）；工作流子系统由原自研插件 [DSH-Workflows](https://github.com/DanMo661/DSH-Workflows) 并入；Host 侧 GLM 额度查询路由参考了 [Everglow28/dsh-glm-quota-dock](https://github.com/Everglow28/dsh-glm-quota-dock)（MIT）。详细归属与改编清单见 [NOTICE.md](NOTICE.md)。

# NOTICE

本插件（DSH Visor / `dsh-visor` v1.0.2）以 MIT 许可证发布（见 `LICENSE`）。自 v1.0.0 起吸收并整合了原独立工作流插件 `dsh-workflows`（`DanMo661/DSH-Workflows`，同为本作者以 MIT 开源）与 `dsh-tps-aurora`。以下局部设计、动效或实现思路参考了第三方开源项目；其余部分（包括输入框下方的极光 TPS / 缓存命中 / 本会话花费 / 上下文状态条及点击展开的会话统计与 Token 用量浮层、重做后的最高档流光粒子动画、同心双环额度水润质感与悬浮面板、模型面板防抖定位与团队开关接线、工作流 Host 运行引擎与存储/SSE 路由等）均为本项目自实现。

## ZCode — 局部动效与界面参考

- 来源：[zai-org/ZCode](https://github.com/zai-org/ZCode)（仓库根目录 `LICENSE` 为 Apache License 2.0）
- 版权：ZCode 贡献者
- 许可证：Apache License 2.0（全文见 `LICENSES/ZCode-APACHE-2.0.txt`）

具体参考范围如下：

- **子智能体瓦片脸与出场动效**（`Face`、`startFaceMotion`、`.dsc-face-*`、`Presence`、`.dsc-presence-*`、`.dsc-arrive`）：参考了 `WorkflowAgentFace.tsx`、`workflow-face-motion.ts`、`ConversationBottomDockTransition.tsx` 与 `styles.css` 中的方块双眸轮廓、眨眼/巡视节奏及进出场位移曲线；状态映射与无 AnimatePresence 的最小编排由本插件自实现。
- **最高推理档滑杆动效思路**（`EffortSlider`、`.dsc-slider-*`）：普通档蓝→绿（oklch）与高速档蓝→紫（oklab）在最高档叠层淡入并流动粒子的思路参考了 `composer-thought-slider.css`；0.9.0 起粒子坐标模型、对称分层几何与三层流光尾迹/扫光动效已按 14px 轨道完全重写。
- **其余局部约定**：
  - 双栏模型选择面板的左右分栏结构与 `aria-disabled` 防抖提交思路参考了 `ComposerModelMenu.tsx`，切换提示文案参考 `docs/ui/model-switch-toast.md`；
  - 状态胶囊的「明细 / 历史」收口口径参考 `ConversationStatusPanel.tsx` 与 `docs/ui/chat-summary-panel.md`，数据侧完全基于 DSH 持久投影自实现；
  - 权限模式里高权限保持 warning 色、guarded 用蓝色的约定参考 `display.tsx`（「仅可查看」绿与「自动审查」紫为自定）；
  - 额度圆环最初的 12 点起画圆环几何借自 `context.tsx`（该文件头注明派生自 `vercel/ai-elements`，Copyright 2023 Vercel, Inc.，Apache License 2.0），同心双环、水润高光层、面板与阈值色为自实现。
- **ZCode 风格工作流中心、运行卡与时间线交互**（原 `dsh-workflows` 并入）：
  - 对话流横向运行卡（`WorkflowRunCard`、`.dwf-rc-*`、`timelineLayout`、`assignArcLanes`、`arcTerminalOffsets`、`arcGeometry`、`foldStations`）与流式草稿扫参（`scanWorkflowDraft`）参照了 ZCode 工作流实现中的 `WorkflowRunDigest.tsx`、`WorkflowCompletionCard.tsx`、`WorkflowTimeline.tsx`、`WorkflowTimelineTracks.tsx`、`WorkflowTimelineArcs.tsx`、`WorkflowTimelineLedge.tsx`、`WorkflowAgentPill.tsx`、`timeline-model.ts`、`timeline-geometry.ts`、`timeline-ledge.ts`、`roster-model.ts` 与 `draft-scan.ts` 的视觉规格与几何布局思路；
  - 已保存工作流管理中心（`WorkflowsPage`、全局置顶+项目双栏分组卡片、`LastRunBadge`、零参一键运行、`Run in` 目标选择、`Definition | History` 切换与 `MetaEditor`）、一键保存气泡（`WorkflowSavePopover`）、`.dwf.js` 头部约定与命名校验规则（`isValidWorkflowName` / `isValidName`）参照了 ZCode 的 `saved-workflow.ts` 与工作流管理界面设计；全部浏览器端 DOM/CSS 规则与 Host 侧存储/运行器/SSE 路由均以零第三方依赖方式自实现，并在 v1.0.0 中修复了阶段重入分桶、中性取消态、并行/回环弧线绘制及子智能体右侧边栏跳转等缺陷。

未复制 ZCode 的数据模型、浮层框架或整套样式体系；界面主题色跟随 DSH 自身的 `--dsw-alias-*` 变量。

## dsh-glm-quota-dock — GLM Coding Plan 额度路由（Host 侧）

- 来源：[Everglow28/dsh-glm-quota-dock](https://github.com/Everglow28/dsh-glm-quota-dock) 的 `index.js`
- 版权：dsh-glm-quota-dock contributors
- 许可证：MIT（全文见本节末尾）

### 改编说明

Host 半边的额度查询路由（`index.js` 的 `Config` / `apply` / `getQuota` / `refresh` / `resolveKey` / `fetchQuota`）按 `dsh-glm-quota-dock` 改写：

- `export const inject = ["connection", "credentials"]` 与 `connection.fetch.register(...)` 的精确 Fetch 路由注册形态；
- 零依赖 Standard Schema `Config` 与默认值（`ZAI_CODING_CN_API_KEY`、`https://open.bigmodel.cn`、缓存 60 秒 / 下限 30 秒、超时 20 秒）；
- 上游接口 `GET {endpoint}/api/monitor/usage/quota/limit`（裸 key `Authorization`）与 `{ code: 200, success, data }` 信封判断；
- 内存缓存、并发去重、失败回退 `stale` 及 payload 字段词汇。

本插件在其基础上调整了以下行为：缺少 `connection` 服务时仅 `console.warn` 并降级，不影响客户端加载；缓存和去重状态绑定单次 `apply` 实例；对上游回显的 key 一律脱敏为 `[redacted]` 并截断错误文本。浏览器侧保留官方用量页入口，并在自有路由不可用时回退兼容 `/api/glm-quota`。

### 许可证全文

```
MIT License

Copyright (c) 2026 dsh-glm-quota-dock contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

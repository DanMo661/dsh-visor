![DSH Visor：带状态胶囊、额度双环、四色权限档位和双栏模型面板的输入区](preview.zh.svg)

输入框下方同步替换为统一胶囊风格的运行状态条：

- **滚动 TPS**：取最近 20 次已完成采样的 token 加权解码速率（不含首 token 等待），分六档着色（<70 红、≥70 黄、≥120 绿、≥180 蓝、≥250 紫、>300 触发流动极光渐变、闪烁星屑和越线光环）。采样按会话存在 `localStorage`，刷新可续，悬浮同时看全程平均。
- **本会话估算花费**：按 `tokenUsage` 与最近请求的模型单价估算（DeepSeek 走官方人民币峰谷价，其余内置模型按 models.dev 美元价 × 7.2 折算），未知模型显示 `≈ —`。
- **总 token 与缓存命中**：总 token 在 `compact` 模式下照常保留；缓存命中按 ≥95% 绿、≥85% 黄、<85% 红着色。
- **上下文占用告警**：保留原生 ContextMeter 点击展开明细，外壳统一成圆角胶囊并按占用率变色（≤50% 绿、>50% 黄、≥70% 红档轻脉冲）。
- **compact / detailed**：实时跟随 `ui-chat.performanceUsage`，compact 只收起轮次/步数，其余读数全部保留。

v1.0.0 起同时并入 ZCode 风格的工作流管理与编排（原 `dsh-workflows`）：

- **已保存工作流中心**：在「自动化任务」旁集成「工作流」页签（不可用时自动退回独立侧栏入口），全局置顶 + 项目分组双栏卡片网格，带最近运行状态 `LastRunBadge`、参数标签（`+N`）、无参项目工作流一键直跑、`Run in` 目标项目选择、`定义 | 历史` 切换与 `MetaEditor` 内联编辑元信息、`移至项目` / 复制或 AI 泛化`提升为全局`、`.dwf.js` / `.dwf.ts` 导入导出。
- **对话内 `WorkflowRunCard` 与 `WorkflowToolView`**：`WorkflowToolView` 在草稿流式生成时实时显示探测到的阶段，运行卡挂载后折叠为单行带 `[脚本]` 开关；`WorkflowRunCard` 绘制 ZCode 横向阶段轨道、并行与回环 SVG 弧线、中性停止状态与结算统计条（耗时、聚合子会话总 token、子智能体数、阶段数），支持零消耗一键 `保存` 气泡。
- **活动胶囊联动时间线抽屉与 `/workflow` 命令**：点活动胶囊「工作流」目录行可直接拉出右侧 `RunTimeline` 抽屉（来源徽标、SSE 实时推送、子智能体跳转右侧边栏、就地停止）；`/workflow` 命令与 `.dsh/workflows` / `~/.dsh/workflows` 存量文件完全兼容。启用前请禁用/卸载独立的 `dsh-workflows`、`dsh-zui` 与 `dsh-tps-aurora`。

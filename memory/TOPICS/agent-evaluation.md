
## 2026-12-04｜Anthropic: Measuring model capabilities for pacing the frontier
原文：https://www.anthropic.com/research/measuring-capabilities-pacing-frontier
预训练 loss 适合在 RL 前做同口径趋势预测，但不能单独当能力或推进门槛：它不反映后训练增益、可被指标优化扭曲，并可能把投入推向 RL。Claude 3.5/3.6/3.7 Sonnet 的 loss 近似相同，但内部综合能力 AECI 分别为 130/133/140。跨实验室 loss 的数据与单位不同；AECI 比较也有内部最优设置 vs 公开设置的差异。聚合分还受基准饱和影响；训练 FLOPs 更适合当资源信号。抓取在正文中段截断，未核实末尾完整提案。
工程启示（非原文主张）：把能力趋势与发布门禁分开。TypeScript/MCP Agent 用版本化的端到端任务回放，固定工具权限与预算并记录模型/提示词/工具版本；跟踪成功率、P95 延迟及单任务成本，另设审批绕过、越权写入、重复副作用等硬门槛。扩大自治前验证审批、审计和回滚。
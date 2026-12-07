<div align="center">

# ⚡ Always-Online

**面向个人与独立开发者的 7×24 事件驱动 Personal AI Agent 运行时**

[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite](https://img.shields.io/badge/SQLite-Native%20WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![MCP](https://img.shields.io/badge/Protocol-MCP%20%2B%20Skills-7C3AED?style=flat-square)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](#license)

> **核心理念**：7×24 在线是一种**用户体验**，而不是让大模型 24 小时死循环烧钱的系统架构。
> **Always-Online** 绝大多数时间处于零 Token 休眠状态，只在有效事件或定时器触发时苏醒，完成一次离散运行（Discrete Run）后立刻写盘休眠。

</div>

---

## 🧭 系统架构总览

系统采用 **五大核心原语（Event Inbox / Timers / Memory / Permissions / Outbox）** + **三层降本漏斗** + **多渠道统一连接器** 设计，全部状态持久化在 Node 22 原生 `node:sqlite` 与可读 Markdown 目录中，零重型外部中间件依赖。

```mermaid
flowchart LR
    subgraph Ingress["1. 多源接入层 (Pull / Push / IM)"]
        Pull["Pull 定时采集 (0 Token)<br/>RSS · GitHub · IMAP邮箱 · CalDAV日历"]
        Push["Push 网关 (/api/v1/ingest)<br/>短信/取件码 · 快递100 · Webhook"]
        IM["IM 与生活连接器<br/>微信 ClawBot · 飞书 CLI · QQ · 抖音 CLI · 小红书 · Gmail"]
    end

    subgraph Runtime["2. Always-Online 五大核心原语 (SQLite + Markdown)"]
        Inbox[("📥 Event Inbox<br/>幂等去重 · 优先级队列 · 崩溃恢复")]
        Timers[("⏰ Timers<br/>Cron 周期 + Agent 自设唤醒")]
        Harness["🧠 透明 Run Loop (Harness)<br/>分级模型路由 (fast初筛 / smart主推理)<br/>Token 计量表 · 受控 run_cli · MCP · Skills"]
        Memory[("🗂️ Memory<br/>SOUL.md · PROFILE.md · TOPICS/")]
        Perms["🔐 Permissions<br/>只读自动放行 · 高危 Deferred 挂起审批"]
        Outbox[("📤 Outbox<br/>静默时段 · P0 破例直达 · 批合并")]
    end

    subgraph Egress["3. 交互前端与评测闭环"]
        WebUI["💬 用户对话页 (/)<br/>SSE 流式回复 · 热切模型 · 统一连接器商店 · 👍/👎 反馈"]
        AdminUI["⚙️ 架构监控页 (/admin)<br/>五原语实时观测 · Token 账单 · Eval 满意度"]
        IMOut["📲 飞书 / 微信 / Telegram 卡片推送"]
    end

    Pull --> Inbox
    Push --> Inbox
    IM --> Inbox
    Timers -- "到点投递" --> Inbox
    Inbox -- "唤醒单次 Run" --> Harness
    Memory <--> Harness
    Harness --> Perms
    Perms -- "需审批: 保存快照并休眠" --> Outbox
    Harness -- "写入高价值输出" --> Outbox
    Harness -- "自主设定下次跟进" --> Timers
    Outbox --> WebUI
    Outbox --> IMOut
    Runtime -.-> AdminUI
```

---

## 🔄 核心运行闭环：高危操作审批与异步唤醒（Deferred Tool Calls）

当 Agent 执行高风险外发动作（如 **AI 语音代拨电话预订**、**CLI 写入/发布命令**、**外部 Webhook 变更**）时，不会阻塞进程等待，而是持久化审批快照后直接休眠，等用户点击确认后再唤醒续跑：

```mermaid
sequenceDiagram
    participant U as 👤 用户 (Web / 飞书 / 微信)
    participant I as 📥 Event Inbox
    participant H as 🧠 Agent Harness
    participant P as 🔐 Permissions
    participant O as 📤 Outbox

    U->>I: "帮我给餐厅打电话订今晚7点4人位"
    I->>H: 唤醒单次 Run (smart 模型)
    H->>P: 调用 make_phone_call (命中 defer 策略)
    P->>O: 写入审批卡片 (含参数与审批ID)
    H-->>H: 保存上下文快照并立即休眠 (0 Token)
    O->>U: 推送审批卡片 [✅ 同意执行 / ❌ 拒绝]
    U->>I: 点击「✅ 同意执行」
    I->>H: 投递 approval_callback 再次唤醒
    H->>H: 发起真实外呼 + 启动后台结果轮询
    H->>O: 通话结束后自动总结结果并主动推送给用户
```

---

## ✨ 核心特性一览

| 模块 | 能力说明 |
| :--- | :--- |
| **五原语常驻引擎** | `event_inbox`（幂等去重+崩溃恢复）、`timers`（Cron+Agent自设提醒）、`memory/`（解耦文件记忆）、`pending_approvals`（高危挂起审批）、`outbox`（静默时段+P0破例直达） |
| **分级模型路由 & 计量表** | `fast` 轻量模型负责外部事件初筛打分（P0/P1/P2），`smart` 强模型负责对话、简报合成与自主处理；支持网页顶部**一键热切换模型**，并将今日 Token 计量表实时注入上下文 |
| **双视图 Web 界面** | **`/` 用户对话页**：SSE 流式打字机输出、工具调用状态胶囊、统一「连接器商店」弹窗；**`/admin` 架构监控页**：实时观测五原语、追踪包裹、模拟推流、在线编辑记忆 |
| **统一连接器生态** | 支持 **微信 ClawBot（官方 iLink 实时扫码）**、**飞书 CLI 一键跳转创建**、**QQ 官方机器人扫码**、**抖音官方 `douyin-open-cli` 实时扫码**、**小红书扫码**、**QQ/163 邮箱 IMAP**、**Gmail（Composio 一键 OAuth）**、**快递100** |
| **受控 CLI & MCP 扩展** | 内置白名单 `run_cli` 工具（仅放行 `douyin-open-cli` / `lark-cli`，只读自动执行、写操作自动触发审批），原生支持标准 **MCP Server** 与渐进式 **Agent Skills (`SKILL.md`)** |
| **在线反馈 + 离线 Eval** | 每条推送支持 **👍 / 👎** 反馈（点 👎 自动反哺 `memory/PROFILE.md` 降权规则），内置 `npm run eval` 安全边界/抽取/分流回归评测脚本 |

---

## 🚀 快速开始

### 1. 本机运行（需要 Node.js >= 22.5）

```bash
git clone https://github.com/Xiazhixuan119748/always-online.git
cd always-online
npm install
cp .env.example .env
# 在 .env 中填入你的 LLM API Key（支持 OpenAI 兼容 / DeepSeek / Google / OpenRouter 等）
npm run dev
```

启动后打开浏览器访问：
- **用户对话与连接器界面**：`http://127.0.0.1:3789/`
- **五原语架构监控与调试台**：`http://127.0.0.1:3789/admin`

### 2. Docker 一键常驻部署（VPS / NAS）

```bash
docker compose up -d --build
```

### 3. 测试与评测命令

```bash
# 运行核心原语与连接器单元测试
npm test

# 运行安全守门与抽取离线回归评测
npm run eval

# 运行含真实 LLM 分流精度的在线评测
npm run eval -- --live
```

---

## 📁 项目结构

```text
always-online/
├── config/sources.yaml          # Pull 数据源、静默时段与 MCP Server 配置
├── memory/                      # 解耦持久化记忆 (SOUL.md / PROFILE.md / TOPICS/)
├── skills/                      # 渐进式 Agent Skills (SKILL.md)
├── scripts/eval.ts              # 离线 & 在线 Eval 回归评测脚本
├── src/
│   ├── core/                    # harness.ts / llm.ts / memory.ts / skills.ts / permissions.ts
│   ├── runtime/                 # inbox-worker.ts / timer-daemon.ts / outbox-dispatcher.ts
│   ├── channels/                # wechat-clawbot.ts / feishu.ts / telegram.ts
│   ├── auth/                    # douyin-cli.ts / feishu-cli.ts / xhs-login.ts / composio.ts / oauth.ts
│   ├── connectors/              # pull (rss/github/imap/caldav/express) & push (http-ingest.ts)
│   ├── tools/safe-cli.ts        # 白名单受控 CLI 执行器
│   ├── voice/caller.ts          # AI 语音外呼与通话结果轮询回传
│   ├── mcp/client.ts            # 动态 MCP Client 管理器
│   └── web/                     # user-ui.ts (用户页) & dashboard.ts (架构监控页)
└── tests/                       # 单元测试套件
```

## License

MIT

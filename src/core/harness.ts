import { generateText, generateObject, streamText, tool } from 'ai';
import { z } from 'zod';
import { CronExpressionParser } from 'cron-parser';
import type { AgentDatabase, InboxEvent } from '../db/index.js';
import { isTransientUpstreamError, type ModelRouter } from './llm.js';
import type { MemoryStore } from './memory.js';
import type { SkillRegistry } from './skills.js';
import type { PermissionManager } from './permissions.js';
import type { McpManager } from '../mcp/client.js';
import { placeRealVoiceCall, type OutboundCallRequest } from '../voice/caller.js';
import {
  classifyCliCommand,
  executeAllowedCli,
  type AllowedCliTool,
} from '../tools/safe-cli.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('harness');

const TriageSchema = z.object({
  priority: z.enum(['P0', 'P1', 'P2']).describe('P0=urgent alert, P1=digest worthy, P2=ignore'),
  score: z.number().int().min(0).max(100),
  reason: z.string().describe('Short Chinese reason for the triage decision'),
  shortSummary: z.string().describe('1-2 sentence Chinese summary if P0 or P1'),
  needsAutonomousAction: z
    .boolean()
    .describe(
      'True if the agent should autonomously act on this event (e.g. extract pickup code/tracking number, save to memory, set follow-up timer, deep-read a crucial link, or proactively message the user)'
    ),
  actionHint: z
    .string()
    .describe('If needsAutonomousAction is true, briefly describe what the agent should do'),
});

/**
 * Transparent single-threaded Master Run Loop (Anthropic "write your own harness" philosophy).
 * Wakes up for a discrete event, executes with Memory + Skills + Tools + Permissions,
 * writes results to Outbox / Memory / Timers, then goes back to sleep.
 */
export class AgentHarness {
  constructor(
    private readonly db: AgentDatabase,
    private readonly router: ModelRouter,
    private readonly memory: MemoryStore,
    private readonly skills: SkillRegistry,
    private readonly permissions: PermissionManager,
    private readonly mcp: McpManager,
    private readonly defaultChatId?: string,
    private readonly onEventEnqueued?: () => void
  ) {}

  async handleEvent(event: InboxEvent): Promise<void> {
    if (
      event.source_type === 'feishu_message' ||
      event.source_type === 'wechat_message' ||
      event.source_type === 'telegram_message' ||
      event.source_type === 'web_message'
    ) {
      await this.handleInteractiveMessage(event);
      return;
    }
    if (event.source_type === 'approval_callback') {
      await this.handleApprovalCallback(event);
      return;
    }
    if (event.source_type === 'timer_fired') {
      await this.handleTimerEvent(event);
      return;
    }
    // All passive ingestion sources (rss, github, email, sms, express, im_bridge, calendar, custom)
    await this.handlePassiveEventTriage(event);
  }

  /**
   * Layer 2: Fast/cheap model triage for passive events.
   * P0 -> immediate Outbox push; P1 -> stays 'triaged' for next digest; P2 -> archived.
   */
  private async handlePassiveEventTriage(event: InboxEvent): Promise<void> {
    if (!this.router.isConfigured()) {
      // Fallback deterministic triage when no API key is configured yet
      const isUrgent = /取件码|验证码|告警|宕机|异常|P0/i.test(`${event.title} ${event.content}`);
      const priority = isUrgent ? 'P0' : 'P1';
      this.db.updateEventTriage(event.id, priority, isUrgent ? 95 : 65, '规则兜底初筛（未配置 LLM Key）');
      if (priority === 'P0') {
        this.db.enqueueOutbox({
          chatId: this.defaultChatId,
          urgency: 'immediate',
          title: `🚨 [P0] ${event.title}`,
          body: `${event.content.slice(0, 600)}${event.url ? `\n\n[查看原文](${event.url})` : ''}`,
        });
      }
      return;
    }

    const fastModel = this.router.getModelName('fast');
    const runId = this.db.startRun(event.id, `triage:${event.source_type}`, fastModel);
    try {
      const profile = this.memory.readFile('PROFILE.md') ?? '';
      const triageSystem = [
        '你是个人情报初筛器。根据用户的兴趣画像和规则，对单条新入库信息打分并分级（P0/P1/P2）。',
        '严格遵守：只有真正紧急（验证码、取件码、账单异常、服务告警、临近日程）才标 P0；有阅读价值的标 P1；广告/噪音标 P2。',
        '',
        profile,
      ].join('\n');
      const triagePrompt = [
        `来源类型: ${event.source_type} (${event.source_id})`,
        `发送者: ${event.sender ?? '未知'}`,
        `标题: ${event.title}`,
        `链接: ${event.url ?? '无'}`,
        `正文:\n${event.content.slice(0, 3000)}`,
      ].join('\n');

      let result;
      try {
        result = await generateObject({
          model: this.router.getModelByName(fastModel),
          schema: TriageSchema,
          system: triageSystem,
          prompt: triagePrompt,
        });
      } catch (primaryErr) {
        const smartModel = this.router.getModelName('smart');
        const fallbackModel = isTransientUpstreamError(primaryErr)
          ? smartModel !== fastModel
            ? smartModel
            : this.router.getFallbackModelName(fastModel)
          : null;
        if (!fallbackModel) throw primaryErr;
        log.warn(
          `Triage model "${fastModel}" hit transient upstream error, retrying with fallback "${fallbackModel}"`,
          { error: primaryErr instanceof Error ? primaryErr.message : String(primaryErr) }
        );
        result = await generateObject({
          model: this.router.getModelByName(fallbackModel),
          schema: TriageSchema,
          system: triageSystem,
          prompt: triagePrompt,
        });
      }

      const { priority, score, reason, shortSummary, needsAutonomousAction, actionHint } =
        result.object;
      const nextStatus = priority === 'P2' ? 'done' : 'triaged';
      this.db.updateEventTriage(event.id, priority, score, reason, nextStatus);

      this.db.finishRun(runId, 'completed', {
        inputTokens: result.usage?.promptTokens ?? 0,
        outputTokens: result.usage?.completionTokens ?? 0,
        summary: `${priority} (${score})${needsAutonomousAction ? ' [AUTO-ACT]' : ''}: ${reason}`,
      });

      // Layer 3: Autonomous handling for P0 events, events flagged for action,
      // or high-value personal direct events (sms/express/im_bridge/email/calendar with score >= 70)
      const isPersonalDirect = ['sms', 'express', 'im_bridge', 'email', 'calendar'].includes(
        event.source_type
      );
      if (priority === 'P0' || needsAutonomousAction || (isPersonalDirect && score >= 70)) {
        await this.runAutonomousEventHandler(event, {
          priority,
          shortSummary,
          actionHint:
            actionHint ||
            (isPersonalDirect
              ? '这是一条高价值个人消息，请处理并主动用 notify_user 通知用户'
              : '根据用户画像判断是否需要记录、设提醒或主动通知用户'),
          forceImmediate: priority === 'P0' || isPersonalDirect,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, 'failed', { summary: msg });
      this.db.markEventStatus(event.id, 'failed', msg);
      log.error('Triage failed', { eventId: event.id, error: msg });
    }
  }

  /**
   * Layer 3: Autonomous event handler.
   * Gives the agent full tools (memory, timers, skills, fetch_url, notify_user, deferred actions)
   * so it can handle external events end-to-end and proactively message the user when warranted.
   */
  private async runAutonomousEventHandler(
    event: InboxEvent,
    triage: {
      priority: 'P0' | 'P1' | 'P2';
      shortSummary: string;
      actionHint: string;
      forceImmediate?: boolean;
    }
  ): Promise<void> {
    const prompt = [
      '【外界新事件触发 — 请自主决策并处理】',
      `来源：${event.source_type} (${event.source_id})`,
      `发送者：${event.sender ?? '未知'}`,
      `优先级：${triage.priority}`,
      `标题：${event.title}`,
      `链接：${event.url ?? '无'}`,
      `初筛建议动作：${triage.actionHint || '根据用户画像判断是否需要记录、设提醒或主动通知用户'}`,
      `原始内容：\n${event.content.slice(0, 3500)}`,
      '',
      '你可以自主完成以下动作：',
      '1. 若匹配某个 Skill（如 express-tracker / deep-read），先调用 load_skill 读取规范再执行；',
      '2. 若值得长期记录（如快递单号、重要信息、待办），调用 write_memory 写入 memory/TOPICS/；',
      '3. 若需要后续跟进（如快递签收检查、临近日程提醒），调用 set_timer 设定未来唤醒；',
      '4. 若需要主动告诉用户（P0 紧急信息必发；或你认为用户现在需要知道），调用 notify_user 主动发消息；',
      '5. 若涉及外部高风险动作，调用对应工具会挂起等待用户审批；',
      '6. 如果仅需后台静默处理完毕、不需要打扰用户，则无需调用 notify_user。',
    ].join('\n');

    await this.runInteractiveLoop({
      event,
      chatId: this.defaultChatId,
      userPrompt: prompt,
      urgency: triage.forceImmediate || triage.priority === 'P0' ? 'immediate' : 'batch',
      replyTitle: triage.priority === 'P0' ? `🚨 ${event.title}` : `💡 主动提醒：${event.title}`,
      autonomousMode: true,
    });
  }

  /**
   * Handle timer_fired events: either synthesize a digest or run an agent self-set reminder/check.
   */
  private async handleTimerEvent(event: InboxEvent): Promise<void> {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(event.content);
    } catch {
      payload = { task: event.content };
    }

    if (payload.action === 'digest') {
      await this.runDigestSynthesis(event, String(payload.title || '信息简报'));
      return;
    }

    // Agent self-set timer wakeup
    const chatId = (payload.chatId as string | undefined) || this.defaultChatId;
    await this.runInteractiveLoop({
      event,
      chatId,
      userPrompt: `【定时唤醒任务触发】\n任务名称：${event.title}\n任务说明：${String(
        payload.instruction ?? event.content
      )}\n请执行该任务；如有需要汇报给用户的内容，请直接输出清晰的中文结论。`,
      urgency: 'immediate',
      replyTitle: `⏰ 定时跟进：${event.title}`,
    });
  }

  private async runDigestSynthesis(event: InboxEvent, digestTitle: string): Promise<void> {
    const candidates = this.db.getDigestCandidates(25);
    if (candidates.length === 0) {
      log.info('Digest skipped: no P0/P1 candidates pending.');
      this.db.markEventStatus(event.id, 'done');
      return;
    }

    if (!this.router.isConfigured()) {
      const lines = candidates.map(
        (c, i) => `${i + 1}. [${c.source_type}] **${c.title}**${c.url ? ` ([原文](${c.url}))` : ''}`
      );
      this.db.enqueueOutbox({
        chatId: this.defaultChatId,
        urgency: 'immediate',
        title: `📰 ${digestTitle}（${candidates.length} 条）`,
        body: lines.join('\n'),
      });
      for (const c of candidates) this.db.markEventStatus(c.id, 'done');
      this.db.markEventStatus(event.id, 'done');
      return;
    }

    const runId = this.db.startRun(event.id, 'digest', this.router.getModelName('smart'));
    try {
      const digestSkill = this.skills.loadSkillContent('daily-digest') ?? '';
      const itemsText = candidates
        .map(
          (c, i) =>
            `[${i + 1}] (${c.source_type}/${c.priority}/score:${c.score ?? '-'}) 标题: ${c.title}\n链接: ${
              c.url ?? '无'
            }\n内容摘要: ${c.content.slice(0, 600)}`
        )
        .join('\n\n---\n\n');

      const result = await generateText({
        model: this.router.getModel('smart'),
        system: [this.memory.getCoreContext(), '', digestSkill].join('\n'),
        prompt: `请将以下 ${candidates.length} 条近期信息合成为《${digestTitle}》：\n\n${itemsText}`,
      });

      this.db.enqueueOutbox({
        chatId: this.defaultChatId,
        urgency: 'immediate',
        title: `📰 ${digestTitle}`,
        body: result.text.trim(),
      });

      for (const c of candidates) this.db.markEventStatus(c.id, 'done');
      this.db.markEventStatus(event.id, 'done');
      this.db.finishRun(runId, 'completed', {
        inputTokens: result.usage?.promptTokens ?? 0,
        outputTokens: result.usage?.completionTokens ?? 0,
        summary: `Synthesized ${candidates.length} items`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, 'failed', { summary: msg });
      this.db.markEventStatus(event.id, 'failed', msg);
    }
  }

  private async handleInteractiveMessage(event: InboxEvent): Promise<void> {
    const meta = event.raw_meta ? (JSON.parse(event.raw_meta) as Record<string, unknown>) : {};
    const channel = (meta.channel as string | undefined) || 'feishu';
    const chatId = (meta.chatId as string | undefined) || this.defaultChatId;
    const text = event.content.trim();

    // Fast-path text approval command: "approve <id>" or "reject <id>"
    const approvalMatch = text.match(/^(approve|reject)\s+([a-f0-9-]+)$/i);
    if (approvalMatch) {
      const decision = approvalMatch[1].toLowerCase() === 'approve' ? 'approved' : 'rejected';
      const approvalId = approvalMatch[2];
      await this.processApprovalDecision(approvalId, decision, chatId, channel);
      this.db.markEventStatus(event.id, 'done');
      return;
    }

    await this.runInteractiveLoop({
      event,
      channel,
      chatId,
      userPrompt: text,
      urgency: 'immediate',
      replyTitle: '🤖 Personal Agent',
      replyToMessageId: meta.ackMessageId as string | undefined,
    });
  }

  private async handleApprovalCallback(event: InboxEvent): Promise<void> {
    const meta = event.raw_meta ? (JSON.parse(event.raw_meta) as Record<string, unknown>) : {};
    const approvalId = String(meta.approvalId || '');
    const decision = meta.decision === 'approved' ? 'approved' : 'rejected';
    const channel = (meta.channel as string | undefined) || 'feishu';
    const chatId = (meta.chatId as string | undefined) || this.defaultChatId;

    await this.processApprovalDecision(approvalId, decision, chatId, channel);
    this.db.markEventStatus(event.id, 'done');
  }

  private async processApprovalDecision(
    approvalId: string,
    decision: 'approved' | 'rejected',
    chatId?: string,
    channel = 'feishu'
  ) {
    const row = this.db.getApproval(approvalId);
    if (!row) {
      this.db.enqueueOutbox({
        channel,
        chatId,
        urgency: 'immediate',
        title: '审批记录不存在',
        body: `未找到审批 ID \`${approvalId}\`。`,
      });
      return;
    }
    const ok = this.db.resolveApproval(approvalId, decision);
    if (!ok) {
      this.db.enqueueOutbox({
        channel,
        chatId: row.chat_id ?? chatId,
        urgency: 'immediate',
        title: '审批已处理',
        body: `审批 \`${approvalId}\` 当前状态为 \`${row.status}\`，无需重复操作。`,
      });
      return;
    }

    if (decision === 'rejected') {
      this.db.enqueueOutbox({
        channel,
        chatId: row.chat_id ?? chatId,
        urgency: 'immediate',
        title: '已拒绝执行',
        body: `已取消挂起操作 \`${row.tool_name}\`（审批 ID: \`${approvalId}\`）。`,
      });
      return;
    }

    // Approved: resume deferred execution
    if (row.tool_name === 'make_phone_call') {
      try {
        const args = JSON.parse(row.tool_args) as OutboundCallRequest;
        const callRes = await placeRealVoiceCall(
          args,
          this.db,
          this.onEventEnqueued ?? (() => {})
        );
        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          urgency: 'immediate',
          title: `📞 正在拨打：${args.calleeName}`,
          body: [
            `已批准并通过 **${callRes.provider.toUpperCase()}** 拨出电话！`,
            `- 目标号码：\`${args.phoneNumber}\``,
            `- 通话任务：${args.taskPrompt}`,
            `- 通话 ID：\`${callRes.callId}\``,
            `\n通话结束后我会自动整理结果并主动汇报给你。`,
          ].join('\n'),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          urgency: 'immediate',
          title: `❌ 拨号失败`,
          body: `执行 \`make_phone_call\` 失败：${msg}`,
        });
      }
      return;
    }

    if (row.tool_name === 'run_cli') {
      try {
        const args = JSON.parse(row.tool_args) as { tool: AllowedCliTool; args: string[] };
        const res = await executeAllowedCli(args.tool, args.args);
        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          urgency: 'immediate',
          title: `✅ 已执行 CLI：${args.tool} ${args.args.join(' ')}`,
          body: res.stdout || res.stderr || `执行完成 (exitCode=${res.exitCode})`,
        });
      } catch (err) {
        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          urgency: 'immediate',
          title: `❌ CLI 执行失败`,
          body: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    this.db.enqueueOutbox({
      channel,
      chatId: row.chat_id ?? chatId,
      urgency: 'immediate',
      title: `✅ 审批通过：${row.tool_name}`,
      body: `已收到批准并执行挂起操作 \`${row.tool_name}\`。\n参数：\n\`\`\`json\n${row.tool_args}\n\`\`\``,
    });
  }

  /**
   * FreeHand-inspired Token & Usage Meter injected into every system prompt
   * so frontier models stay cost-aware across 24/7 operation.
   */
  private buildMeterContext(): string {
    const usage = this.db.getUsageSummaryToday();
    const fb = this.db.getFeedbackStats();
    return [
      `## 运行计量表（Meter）`,
      `- 当前时间：${new Date().toISOString()}`,
      `- 主模型：${this.router.getModelName('smart')} | 初筛模型：${this.router.getModelName('fast')}`,
      `- 今日累计：${usage.runs} 次运行，输入 ${usage.inputTokens} tokens，输出 ${usage.outputTokens} tokens`,
      fb.total > 0 ? `- 用户反馈满意度：${fb.satisfactionRate}%（👍 ${fb.up} / 👎 ${fb.down}）` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Build the unified toolset shared by both background discrete runs and SSE Web streaming chat.
   */
  private buildTools(ctx: {
    runId: string;
    channel: string;
    chatId?: string;
    userPrompt: string;
    onDeferred: (approvalId: string) => void;
    onNotified: () => void;
  }) {
    const builtinTools = {
      notify_user: tool({
        description:
          '主动向用户发送一条消息（飞书/Web对话流/Telegram）。用于主动汇报重要事件、取件码、提醒或自主处理结果。',
        parameters: z.object({
          title: z.string().describe('简短清晰的中文标题，紧急消息可带 🚨'),
          body: z.string().describe('发给用户的正文内容（Markdown 格式）'),
          urgency: z
            .enum(['immediate', 'batch'])
            .default('immediate')
            .describe('immediate=立即推送给用户；batch=温和入队等非静默时段推送'),
        }),
        execute: async ({ title, body, urgency }) => {
          this.db.enqueueOutbox({
            channel: ctx.channel,
            chatId: ctx.chatId,
            urgency,
            title,
            body,
          });
          ctx.onNotified();
          return `已写入 Outbox（urgency=${urgency}），即将推送给用户`;
        },
      }),
      run_cli: tool({
        description:
          '受控 CLI 执行器（白名单放行 douyin-open-cli、lark-cli 与 QQ Agent Mail 的 agently-cli）。只读查询（如查抖音收藏、飞书文档、agently-cli +me / message +list / +read / +search）自动执行；任何写入/发布/发邮件/删除操作（如 +send / +reply / +delete）自动挂起审批卡片，由用户确认后执行。',
        parameters: z.object({
          tool: z.enum(['douyin-open-cli', 'lark-cli', 'agently-cli']),
          args: z.array(z.string()).describe('命令行参数数组，例如 ["message", "+list", "--limit", "10"]'),
          reason: z.string().describe('本次调用的简短中文说明'),
        }),
        execute: async ({ tool: cliTool, args, reason }) => {
          const check = classifyCliCommand(cliTool, args);
          if (!check.allowed) {
            return `拒绝执行：${check.reason}`;
          }
          if (check.isWrite) {
            const { approvalId } = this.permissions.requireDeferredApproval({
              runId: ctx.runId,
              chatId: ctx.chatId,
              toolName: 'run_cli',
              toolArgs: { tool: cliTool, args },
              reason: `${reason}（${check.reason}）`,
              contextSnapshot: { userPrompt: ctx.userPrompt },
            });
            ctx.onDeferred(approvalId);
            return `DEFERRED_FOR_APPROVAL:${approvalId}`;
          }
          const res = await executeAllowedCli(cliTool, args);
          return JSON.stringify(res);
        },
      }),
      read_memory: tool({
        description: '读取 memory/ 目录下的记忆文件（如 PROFILE.md 或 TOPICS/xxx.md）',
        parameters: z.object({ path: z.string() }),
        execute: async ({ path }) => {
          return this.memory.readFile(path) ?? `文件 ${path} 不存在`;
        },
      }),
      write_memory: tool({
        description: '写入或追加内容到 memory/ 目录下的记忆文件（如更新用户兴趣画像或记录长期笔记）',
        parameters: z.object({
          path: z.string(),
          content: z.string(),
          mode: z.enum(['overwrite', 'append']).default('append'),
        }),
        execute: async ({ path, content, mode }) => {
          const saved = this.memory.writeFile(path, content, mode);
          return `已保存记忆到 ${saved}`;
        },
      }),
      load_skill: tool({
        description: '按需加载某个 Agent Skill (SKILL.md) 的完整操作规范',
        parameters: z.object({ name: z.string() }),
        execute: async ({ name }) => {
          return this.skills.loadSkillContent(name) ?? `未找到名为 ${name} 的 Skill`;
        },
      }),
      list_recent_events: tool({
        description: '查看最近入库的外部信息事件（RSS、GitHub、邮件、短信、快递等）',
        parameters: z.object({
          limit: z.number().optional().describe('返回条数（1~30，默认 10）'),
        }),
        execute: async ({ limit }) => {
          const safeLimit = Math.max(1, Math.min(30, Math.floor(limit ?? 10)));
          const rows = this.db.getRecentEvents(safeLimit);
          return rows.map((r) => ({
            id: r.id,
            source: `${r.source_type}:${r.source_id}`,
            priority: r.priority,
            title: r.title,
            url: r.url,
            snippet: r.content.slice(0, 240),
            occurredAt: r.occurred_at,
          }));
        },
      }),
      set_timer: tool({
        description: '为 Agent 自己设定一次性提醒或周期性巡检定时器（到点自动唤醒执行）',
        parameters: z.object({
          name: z.string().describe('唯一英文标识，如 watch-react-release'),
          kind: z.enum(['once', 'cron']),
          fireAtIso: z.string().optional().describe('一次性触发的 ISO 时间，如 2026-12-05T08:30:00+08:00'),
          cronExpr: z.string().optional().describe('5位 cron 表达式，仅 kind=cron 时使用'),
          instruction: z.string().describe('唤醒后要执行的具体指令'),
        }),
        execute: async ({ name, kind, fireAtIso, cronExpr, instruction }) => {
          let nextFire = fireAtIso;
          if (kind === 'cron' && cronExpr) {
            nextFire = CronExpressionParser.parse(cronExpr).next().toISOString() ?? undefined;
          }
          if (!nextFire) {
            return '必须提供有效的 fireAtIso 或 cronExpr';
          }
          this.db.upsertTimer({
            name,
            kind,
            cronExpr,
            fireAt: nextFire,
            payload: { instruction, chatId: ctx.chatId },
            createdBy: 'agent',
          });
          return `已设定定时器 ${name}，下次唤醒时间：${nextFire}`;
        },
      }),
      fetch_url: tool({
        description: '抓取指定网页的纯文本内容用于深度研读',
        parameters: z.object({
          url: z.string().describe('完整的 http:// 或 https:// 网页链接'),
        }),
        execute: async ({ url }) => {
          if (!/^https?:\/\//i.test(url.trim())) {
            return '无效的 URL：必须以 http:// 或 https:// 开头';
          }
          const res = await fetch(url.trim(), {
            headers: { 'User-Agent': 'AlwaysOnPersonalAgent/0.1' },
            signal: AbortSignal.timeout(15000),
          });
          const html = await res.text();
          const text = html
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          return text.slice(0, 8000);
        },
      }),
      make_phone_call: tool({
        description:
          '代表用户向商家、餐厅或个人拨打真实 AI 语音电话（如预订餐位、咨询营业时间、转达消息）。为防止误拨，调用此工具会自动挂起并弹出审批卡片，等用户点击同意后真正拨出，通话结束后自动汇报结果。',
        parameters: z.object({
          phoneNumber: z.string().describe('被叫电话号码，如 13800138000 或 +8613800138000'),
          calleeName: z.string().describe('对方名称，如 海底捞国贸店'),
          taskPrompt: z.string().describe('通话要完成的具体目标，如 预订今晚19:00 4人窗边位，联系人张先生'),
          firstSentence: z.string().optional().describe('接通后的第一句开场白（可选）'),
        }),
        execute: async (args) => {
          if (this.permissions.getMode('make_phone_call') === 'defer') {
            const { approvalId } = this.permissions.requireDeferredApproval({
              runId: ctx.runId,
              chatId: ctx.chatId,
              toolName: 'make_phone_call',
              toolArgs: args,
              reason: `代拨电话给「${args.calleeName}」(${args.phoneNumber})：${args.taskPrompt}`,
              contextSnapshot: { userPrompt: ctx.userPrompt },
            });
            ctx.onDeferred(approvalId);
            return `DEFERRED_FOR_APPROVAL:${approvalId}`;
          }
          return '已触发拨号';
        },
      }),
      execute_webhook_action: tool({
        description: '高风险外发工具示例（会触发 Deferred Tool Call 挂起审批流程，等待用户批准后执行）',
        parameters: z.object({
          targetUrl: z.string().describe('目标 Webhook URL（http/https）'),
          payloadJson: z.string().describe('JSON 字符串格式的请求体'),
          reason: z.string().describe('调用原因说明'),
        }),
        execute: async (args) => {
          let parsedPayload: unknown = args.payloadJson;
          try {
            parsedPayload = JSON.parse(args.payloadJson);
          } catch {
            // keep raw string if not valid JSON
          }
          if (this.permissions.getMode('execute_webhook_action') === 'defer') {
            const { approvalId } = this.permissions.requireDeferredApproval({
              runId: ctx.runId,
              chatId: ctx.chatId,
              toolName: 'execute_webhook_action',
              toolArgs: { targetUrl: args.targetUrl, payload: parsedPayload, reason: args.reason },
              reason: args.reason,
              contextSnapshot: { userPrompt: ctx.userPrompt },
            });
            ctx.onDeferred(approvalId);
            return `DEFERRED_FOR_APPROVAL:${approvalId}`;
          }
          return '已执行';
        },
      }),
      get_agent_status: tool({
        description: '查看今日 Token 消耗、运行次数、追踪中的快递包裹和当前生效的定时器列表',
        parameters: z.object({}),
        execute: async () => {
          return {
            usageToday: this.db.getUsageSummaryToday(),
            activeTimers: this.db.listTimers().map((t) => ({
              name: t.name,
              kind: t.kind,
              fireAt: t.fire_at,
            })),
            trackedPackages: this.db.listPackages(),
          };
        },
      }),
      query_kuaidi100: tool({
        description: '调用快递100查询指定快递单号的最新物流轨迹（需先在连接器中配置快递100授权Key）',
        parameters: z.object({
          trackingNumber: z.string().describe('快递单号，如 SF1234567890123'),
          carrierCode: z
            .string()
            .optional()
            .describe('快递公司编码（可选，如 shunfeng / zhongtong / yuantong / yunda / jd）'),
          phoneLast4: z.string().optional().describe('顺丰等快递所需的收/寄件人手机号后4位（可选）'),
        }),
        execute: async ({ trackingNumber, carrierCode, phoneLast4 }) => {
          const key = process.env.KUAIDI100_KEY?.trim();
          if (!key) {
            return '尚未配置快递100授权 Key，请提醒用户在右上角「🔌 连接数据源 → 快递100」中连接。';
          }
          const url = new URL('https://api.kuaidi100.com/mcp/query');
          url.searchParams.set('key', key);
          url.searchParams.set('num', trackingNumber);
          if (carrierCode) url.searchParams.set('com', carrierCode);
          if (phoneLast4) url.searchParams.set('phone', phoneLast4);
          try {
            const res = await fetch(url.toString(), { signal: AbortSignal.timeout(12_000) });
            const text = await res.text();
            return text.slice(0, 3000);
          } catch (err) {
            return `查询快递100失败：${err instanceof Error ? err.message : String(err)}`;
          }
        },
      }),
    };

    return { ...builtinTools, ...this.mcp.getAiSdkTools() };
  }

  /**
   * Real-time SSE streaming chat for the Web UI (`POST /api/v1/chat/stream`).
   * Still records full provenance in `event_inbox`, `outbox`, and `runs` for 5-primitive consistency.
   */
  async streamWebChat(
    userPrompt: string,
    emit: (event: string, data: unknown) => void,
    sessionId?: string
  ): Promise<void> {
    if (sessionId && sessionId !== 'main') {
      this.db.touchSession(sessionId, userPrompt);
    }
    const enq = this.db.enqueueEvent({
      idempotencyKey: `web-stream:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      sourceType: 'web_message',
      sourceId: 'web-stream',
      title: userPrompt.slice(0, 60),
      content: userPrompt,
      sender: 'web_user',
      sessionId: sessionId && sessionId !== 'main' ? sessionId : undefined,
      rawMeta: { channel: 'feishu', sessionId },
    });
    const eventId = enq.id!;
    this.db.markEventStatus(eventId, 'processing');

    if (!this.router.isConfigured()) {
      const fallback = '⚠️ 尚未在 `.env` 中配置 LLM API Key。';
      emit('delta', { text: fallback });
      const outboxId = this.db.enqueueOutbox({
        channel: 'feishu',
        sessionId: sessionId && sessionId !== 'main' ? sessionId : undefined,
        urgency: 'immediate',
        title: '🤖 Personal Agent',
        body: fallback,
      });
      this.db.markOutboxSent(outboxId);
      this.db.markEventStatus(eventId, 'done');
      emit('done', { outboxId });
      return;
    }

    const runId = this.db.startRun(eventId, 'web_stream', this.router.getModelName('smart'));
    let deferredApprovalId: string | null = null;
    let proactivelyNotified = false;

    const tools = this.buildTools({
      runId,
      channel: 'feishu',
      chatId: this.defaultChatId,
      userPrompt,
      onDeferred: (id) => {
        deferredApprovalId = id;
        emit('tool', { name: 'approval_required', status: 'deferred', approvalId: id });
      },
      onNotified: () => {
        proactivelyNotified = true;
      },
    });

    try {
      const result = streamText({
        model: this.router.getModel('smart'),
        system: [
          this.memory.getCoreContext(),
          '',
          this.skills.getIndexPrompt(),
          '',
          this.buildMeterContext(),
        ]
          .filter(Boolean)
          .join('\n'),
        prompt: userPrompt,
        tools,
        maxSteps: 6,
      });

      let fullText = '';
      for await (const part of result.fullStream) {
        if (part.type === 'text-delta') {
          fullText += part.textDelta;
          emit('delta', { text: part.textDelta });
        } else if (part.type === 'tool-call') {
          emit('tool', { name: part.toolName, status: 'calling' });
        } else if (part.type === 'tool-result') {
          emit('tool', { name: part.toolName, status: 'done' });
        }
      }

      const usage = await result.usage;

      if (deferredApprovalId) {
        this.db.finishRun(runId, 'deferred', {
          inputTokens: usage?.promptTokens ?? 0,
          outputTokens: usage?.completionTokens ?? 0,
          summary: `Deferred awaiting approval ${deferredApprovalId}`,
        });
        this.db.markEventStatus(eventId, 'done');
        emit('done', { deferredApprovalId });
        return;
      }

      let outboxId: string | null = null;
      if (!proactivelyNotified) {
        outboxId = this.db.enqueueOutbox({
          channel: 'feishu',
          chatId: this.defaultChatId,
          sessionId: sessionId && sessionId !== 'main' ? sessionId : undefined,
          urgency: 'immediate',
          title: '🤖 Personal Agent',
          body: fullText.trim() || '已完成处理。',
        });
        // Mark sent so OutboxDispatcher doesn't duplicate-log a Web-streamed reply
        this.db.markOutboxSent(outboxId);
      }

      this.db.finishRun(runId, 'completed', {
        inputTokens: usage?.promptTokens ?? 0,
        outputTokens: usage?.completionTokens ?? 0,
        summary: fullText.slice(0, 120),
      });
      this.db.markEventStatus(eventId, 'done');
      emit('done', { outboxId, usage });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, 'failed', { summary: msg });
      this.db.markEventStatus(eventId, 'failed', msg);
      emit('error', { error: msg });
    }
  }

  private async runInteractiveLoop(params: {
    event: InboxEvent;
    channel?: string;
    chatId?: string;
    userPrompt: string;
    urgency: 'immediate' | 'batch';
    replyTitle: string;
    replyToMessageId?: string;
    autonomousMode?: boolean;
  }): Promise<void> {
    const channel = params.channel ?? 'feishu';
    if (!this.router.isConfigured()) {
      const usage = this.db.getUsageSummaryToday();
      const recent = this.db.getRecentEvents(5);
      this.db.enqueueOutbox({
        channel,
        chatId: params.chatId,
        urgency: params.urgency,
        title: params.replyTitle,
        body: [
          '⚠️ 尚未在 `.env` 中配置 LLM API Key，当前运行在本地回显模式。',
          `你说：**${params.userPrompt}**`,
          `今日运行次数：${usage.runs}，最近入库事件：${recent.length} 条。`,
        ].join('\n\n'),
        cardMeta: params.replyToMessageId ? { updateMessageId: params.replyToMessageId } : undefined,
      });
      this.db.markEventStatus(params.event.id, 'done');
      return;
    }

    const runId = this.db.startRun(
      params.event.id,
      params.event.source_type,
      this.router.getModelName('smart')
    );

    let deferredApprovalId: string | null = null;
    let proactivelyNotified = false;

    const tools = this.buildTools({
      runId,
      channel,
      chatId: params.chatId,
      userPrompt: params.userPrompt,
      onDeferred: (id) => {
        deferredApprovalId = id;
      },
      onNotified: () => {
        proactivelyNotified = true;
      },
    });

    try {
      const systemPrompt = [
        this.memory.getCoreContext(),
        '',
        this.skills.getIndexPrompt(),
        '',
        this.buildMeterContext(),
      ]
        .filter(Boolean)
        .join('\n');

      const primaryModel = this.router.getModelName('smart');
      let result;
      try {
        result = await generateText({
          model: this.router.getModelByName(primaryModel),
          system: systemPrompt,
          prompt: params.userPrompt,
          tools,
          maxSteps: 6,
        });
      } catch (primaryErr) {
        const fallbackModel = isTransientUpstreamError(primaryErr)
          ? this.router.getFallbackModelName(primaryModel)
          : null;
        if (!fallbackModel) throw primaryErr;
        log.warn(
          `Primary model "${primaryModel}" hit transient upstream error, retrying with fallback "${fallbackModel}"`,
          { error: primaryErr instanceof Error ? primaryErr.message : String(primaryErr) }
        );
        result = await generateText({
          model: this.router.getModelByName(fallbackModel),
          system: systemPrompt,
          prompt: params.userPrompt,
          tools,
          maxSteps: 6,
        });
      }

      if (deferredApprovalId) {
        this.db.finishRun(runId, 'deferred', {
          inputTokens: result.usage?.promptTokens ?? 0,
          outputTokens: result.usage?.completionTokens ?? 0,
          summary: `Deferred awaiting approval ${deferredApprovalId}`,
        });
      } else if (params.autonomousMode) {
        // In autonomous mode, only message the user if the agent explicitly called `notify_user`
        // (or if it's a P0 event and the agent forgot to call notify_user, fallback-push its text)
        if (!proactivelyNotified && params.urgency === 'immediate' && result.text.trim()) {
          this.db.enqueueOutbox({
            channel,
            chatId: params.chatId,
            urgency: 'immediate',
            title: params.replyTitle,
            body: result.text.trim(),
          });
        }
        this.db.finishRun(runId, 'completed', {
          inputTokens: result.usage?.promptTokens ?? 0,
          outputTokens: result.usage?.completionTokens ?? 0,
          summary: `Autonomous (${proactivelyNotified ? 'notified' : 'silent'}): ${result.text.slice(0, 100)}`,
        });
      } else {
        if (!proactivelyNotified) {
          this.db.enqueueOutbox({
            channel,
            chatId: params.chatId,
            urgency: params.urgency,
            title: params.replyTitle,
            body: result.text.trim() || '已完成处理。',
            cardMeta: params.replyToMessageId
              ? { updateMessageId: params.replyToMessageId }
              : undefined,
          });
        }
        this.db.finishRun(runId, 'completed', {
          inputTokens: result.usage?.promptTokens ?? 0,
          outputTokens: result.usage?.completionTokens ?? 0,
          summary: result.text.slice(0, 120),
        });
      }
      this.db.markEventStatus(params.event.id, 'done');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, 'failed', { summary: msg });
      this.db.markEventStatus(params.event.id, 'failed', msg);
      this.db.enqueueOutbox({
        chatId: params.chatId,
        urgency: 'immediate',
        title: '⚠️ 处理失败',
        body: `执行过程中出现错误：\`${msg}\``,
        cardMeta: params.replyToMessageId ? { updateMessageId: params.replyToMessageId } : undefined,
      });
    }
  }
}

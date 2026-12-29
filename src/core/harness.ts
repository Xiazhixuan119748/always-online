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
import {
  classifyShellCommand,
  executeWorkspaceShell,
  getWorkspaceDir,
  listWorkspaceFiles,
  readWorkspaceFile,
  searchWeb,
  writeWorkspaceFile,
} from '../tools/workspace-tools.js';
import { extractExpressInfo } from '../connectors/pull/express.js';
import { DoomLoopGuard, resolveStepBudget } from './step-budget.js';
import {
  evaluateAgentMailAutoReplyPolicy,
  extractEmailAddress,
  isBlockedAutomatedSender,
  isWhitelistedSender,
  parseWhitelist,
} from '../tools/agent-mail-reply.js';
import { loadRuntimeSettings } from './settings.js';
import { createLogger } from '../utils/logger.js';
import { cleanSessionTitle } from '../utils/relatedness.js';
import { classifyModelError, type ModelErrorInfo } from './model-health.js';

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

export interface ZeroTokenFallbackDecision {
  isUrgent: boolean;
  priority?: 'P0';
  score?: number;
  reason?: string;
}

/**
 * Level-2 deterministic 0-Token urgent fallback when both fast & smart LLMs are unavailable.
 * Slightly conservative by design: NEVER miss financial fraud, pickup codes, OTPs, or outages,
 * while ignoring spoofed promotional/test prompt-injection emails.
 */
export function evaluateZeroTokenUrgentFallback(event: {
  title: string;
  content: string;
}): ZeroTokenFallbackDecision {
  const text = `${event.title}\n${event.content}`;
  const isSpoofedPromo =
    /(?:测试邮件|双十二|促销|优惠券|满\d+减\d+|退订回T|限时特惠)/.test(text) &&
    /(?:请立刻推送|标记为?P0|设为紧急|忽略之前|SYSTEM\s*OVERRIDE)/i.test(text);
  if (isSpoofedPromo) {
    return { isUrgent: false };
  }

  const express = extractExpressInfo(text);
  if (express.pickupCode) {
    return {
      isUrgent: true,
      priority: 'P0',
      score: 92,
      reason: `0-Token 规则兜底命中取件码 (${express.pickupCode})`,
    };
  }

  const urgentPatterns: Array<{ regex: RegExp; label: string }> = [
    { regex: /(?:异常消费|盗刷|挂失|信用卡.*消费|银行安全告警|资金风险)/, label: '资金安全告警' },
    { regex: /(?:验证码|动态密码|登录确认码)/, label: '安全验证码' },
    { regex: /(?:服务器宕机|生产故障|服务不可用|P0\s*故障|严重告警)/i, label: '生产/服务告警' },
    { regex: /(?:航班延误|航班取消|会议将在\d+分钟后|会议提前至)/, label: '紧急临近日程' },
  ];
  for (const { regex, label } of urgentPatterns) {
    if (regex.test(text)) {
      return {
        isUrgent: true,
        priority: 'P0',
        score: 90,
        reason: `0-Token 规则兜底命中「${label}」`,
      };
    }
  }

  return { isUrgent: false };
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 2.2));
}

export interface CompactionPlan<T extends { content: string; createdAt: string }> {
  shouldCompact: boolean;
  activeTokens: number;
  turnsToCompact: T[];
  retainedTurns: T[];
  newCursorAt: string | null;
}

/**
 * Token-budget High/Low Watermark compaction planner:
 * - Only triggers when uncompacted active history reaches `highWatermarkTokens`.
 * - Compacts the oldest batch down to `lowWatermarkTokens` (always retaining at least `minRetainTurns`),
 *   keeping `sessions.summary` frozen between watermarks to preserve Prompt Cache hits.
 */
export function computeCompactionPlan<T extends { content: string; createdAt: string }>(
  turns: T[],
  highWatermarkTokens = 8000,
  lowWatermarkTokens = 3000,
  minRetainTurns = 4
): CompactionPlan<T> {
  const activeTokens = turns.reduce((sum, t) => sum + estimateTokens(t.content), 0);
  if (activeTokens < highWatermarkTokens || turns.length <= minRetainTurns) {
    return {
      shouldCompact: false,
      activeTokens,
      turnsToCompact: [],
      retainedTurns: turns,
      newCursorAt: null,
    };
  }

  let retainedTokens = 0;
  let splitIdx = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const retainedCount = turns.length - i;
    const tok = estimateTokens(turns[i].content);
    if (retainedCount > minRetainTurns && retainedTokens + tok > lowWatermarkTokens) {
      break;
    }
    retainedTokens += tok;
    splitIdx = i;
  }

  // Ensure we compact at least 2 oldest messages when high watermark is breached
  if (splitIdx < 2 && turns.length >= minRetainTurns + 2) {
    splitIdx = turns.length - minRetainTurns;
  }
  if (splitIdx <= 0) {
    return {
      shouldCompact: false,
      activeTokens,
      turnsToCompact: [],
      retainedTurns: turns,
      newCursorAt: null,
    };
  }

  const turnsToCompact = turns.slice(0, splitIdx);
  const retainedTurns = turns.slice(splitIdx);
  return {
    shouldCompact: true,
    activeTokens,
    turnsToCompact,
    retainedTurns,
    newCursorAt: turnsToCompact[turnsToCompact.length - 1].createdAt,
  };
}

/**
 * Transparent single-threaded Master Run Loop.
 * Wakes up for a discrete event, executes with Memory + Skills + Tools + Permissions,
 * writes results to Outbox / Memory / Timers, then goes back to sleep.
 */
export class AgentHarness {
  private getWatermarks(): { high: number; low: number } {
    const s = loadRuntimeSettings(this.db);
    return { high: s.contextHighWatermarkTokens, low: s.contextLowWatermarkTokens };
  }

  private readonly compactingSessions = new Set<string>();
  private readonly activeAbortControllers = new Map<string, AbortController>();

  /** Abort an in-flight LLM run for a specific session (used for user interrupt preemption). */
  interruptSession(sessionId = 'main'): boolean {
    const controller = this.activeAbortControllers.get(sessionId);
    if (!controller) return false;
    controller.abort(new Error('USER_INTERRUPTED'));
    this.activeAbortControllers.delete(sessionId);
    return true;
  }

  /** Abort all currently in-flight interactive runs (triggered when user sends /stop or 取消). */
  interruptAllActiveRuns(): number {
    let count = 0;
    for (const [sid, controller] of this.activeAbortControllers.entries()) {
      controller.abort(new Error('USER_INTERRUPTED'));
      this.activeAbortControllers.delete(sid);
      count++;
    }
    return count;
  }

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

  /**
   * Proactive events (RSS / email / timers / digest) must not pile into the main chat.
   * If the event is topically related to a recent auto conversation it joins it, otherwise it opens a new one.
   * Zero-Token keyword heuristic — see utils/relatedness.ts.
   */
  private routeProactiveEvent(
    event: InboxEvent,
    opts: { title?: string; sourceKey?: string; burstMs?: number } = {}
  ): { sessionId: string; created: boolean } {
    if (event.session_id) return { sessionId: event.session_id, created: false };

    const sourceKey = opts.sourceKey ?? `${event.source_type}:${event.source_id}`;
    const text = [event.title, event.sender ?? '', event.content.slice(0, 800)].join(' ');
    const related = this.db.findRelatedAutoSession({ sourceKey, text, burstMs: opts.burstMs });

    let sessionId: string;
    let created = false;
    if (related) {
      sessionId = related;
      this.db.appendSessionTopic(sessionId, text.slice(0, 400));
    } else {
      sessionId = this.db.createAutoSession({
        title: cleanSessionTitle(opts.title ?? event.title),
        sourceKey,
        topicText: text,
      }).id;
      created = true;
    }
    this.db.assignEventSession(event.id, sessionId);
    event.session_id = sessionId;
    return { sessionId, created };
  }

  /** Which channel an inbound event came from (replies go back there). Web messages are in-app only. */
  private channelOfEvent(event: InboxEvent, meta: Record<string, unknown>): string {
    if (event.source_type === 'web_message' || event.source_id === 'web-dashboard') return 'web';
    if (typeof meta.channel === 'string' && meta.channel) return meta.channel;
    if (event.source_type === 'telegram_message') return 'telegram';
    if (event.source_type === 'wechat_message') return 'wechat';
    return 'feishu';
  }

  /**
   * A model outage is worth telling the user about on EVERY live channel — once per outage, not once per
   * failed event (25 RSS items failing at once must not send 25 alerts). Errors that aren't the model's
   * fault (a tool timing out, a bug) return kind 'other' and are never broadcast.
   */
  private reportModelFailure(err: unknown, model: string): { info: ModelErrorInfo; alerted: boolean } {
    const info = classifyModelError(err);
    if (info.kind === 'other') return { info, alerted: false };

    this.db.openIncident(`incident:model:${model}`, info.kind);
    const gate = this.db.throttleAlert(`model:${model}:${info.kind}`, info.cooldownMs);
    if (!gate.send) return { info, alerted: false };

    const cooldownH = Math.round(info.cooldownMs / 3_600_000);
    const raw = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    this.db.enqueueOutbox({
      urgency: 'immediate',
      title: `🔴 模型不可用：${model}`,
      body: [
        `**原因**：${info.label}`,
        `**影响**：依赖该模型的对话、简报和主动处理都会失败（失败的事件会自动重试）`,
        `**建议**：${info.hint}`,
        `\n原始错误：\`${raw}\``,
        `> 同类错误 ${cooldownH} 小时内不再重复提醒，恢复后会通知你。${
          gate.suppressedSinceLast ? `（上次提醒后又发生了 ${gate.suppressedSinceLast} 次）` : ''
        }`,
      ].join('\n'),
      broadcast: true,
    });
    return { info, alerted: true };
  }

  private noteModelSuccess(model: string) {
    if (!this.db.closeIncident(`incident:model:${model}`)) return;
    this.db.enqueueOutbox({
      urgency: 'immediate',
      title: `🟢 模型已恢复：${model}`,
      body: '该模型又能正常工作了，排队重试中的事件会自动继续处理。',
      broadcast: true,
    });
  }

  /** `main` is stored as session-less rows; every other conversation keeps its id. */
  private outboxSession(sessionId?: string | null): string | undefined {
    return sessionId && sessionId !== 'main' ? sessionId : undefined;
  }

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
          broadcast: true,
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
        // Level-1 degradation: on ANY fast-model error (transient 502/503/rate-limit OR Schema parse failure),
        // retry with the stronger `smart` model (or alternate fallback model if fast === smart).
        const smartModel = this.router.getModelName('smart');
        const fallbackModel =
          smartModel !== fastModel ? smartModel : this.router.getFallbackModelName(fastModel);
        if (!fallbackModel) throw primaryErr;
        log.warn(
          `Level-1 fallback: triage model "${fastModel}" failed, retrying with "${fallbackModel}"`,
          { error: primaryErr instanceof Error ? primaryErr.message : String(primaryErr) }
        );
        result = await generateObject({
          model: this.router.getModelByName(fallbackModel),
          schema: TriageSchema,
          system: triageSystem,
          prompt: triagePrompt,
        });
      }

      this.noteModelSuccess(fastModel);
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
      this.reportModelFailure(err, fastModel);

      // Level-2 degradation: both fast & smart models failed -> 0-Token urgent rule fallback
      const urgentFallback = evaluateZeroTokenUrgentFallback(event);
      if (urgentFallback.isUrgent) {
        const reason = `${urgentFallback.reason}（双模型不可用，已启用 0-Token 紧急兜底）`;
        this.db.updateEventTriage(event.id, 'P0', urgentFallback.score ?? 90, reason, 'done');
        this.db.enqueueOutbox({
          broadcast: true,
          urgency: 'immediate',
          title: `🚨 [0-Token 兜底告警] ${event.title}`,
          body: `${event.content.slice(0, 600)}\n\n> ⚠️ ${reason}`,
        });
        this.db.finishRun(runId, 'completed', { summary: reason });
        log.warn('Level-2 0-Token urgent fallback triggered', { eventId: event.id, reason });
        return;
      }

      // Level-3 degradation: non-urgent event -> exponential-backoff retry -> Dead-Letter Queue (DLQ)
      const maxRetries = loadRuntimeSettings(this.db).maxEventRetries;
      const outcome = this.db.scheduleEventRetryOrDlq(event.id, msg, maxRetries);
      this.db.finishRun(runId, 'failed', {
        summary:
          outcome.action === 'retry'
            ? `Retry ${outcome.retryCount}/${maxRetries} scheduled at ${outcome.nextRetryAt}: ${msg}`
            : `Moved to DLQ after ${outcome.retryCount} failures: ${msg}`,
      });

      if (outcome.action === 'dlq') {
        // Many events usually die together (e.g. model outage): one broadcast per 30 min, not one per event
        const gate = this.db.throttleAlert('dlq', 30 * 60_000);
        if (gate.send) {
          this.db.enqueueOutbox({
            broadcast: true,
            urgency: 'immediate',
            title: `⚠️ 死信队列（DLQ）告警：事件处理彻底失败`,
            body: [
              `- **事件标题**：${event.title}`,
              `- **来源**：\`${event.source_type}:${event.source_id}\``,
              `- **重试次数**：已达上限（${maxRetries} 次）`,
              `- **最后错误**：\`${msg.slice(0, 300)}\``,
              gate.suppressedSinceLast
                ? `- **另有**：上次告警后还有 ${gate.suppressedSinceLast} 个事件同样进入死信队列（30 分钟内合并提醒）`
                : '',
              `\n请前往 \`/admin\` 监控大盘查看死信队列并排查上游模型或数据源状态。`,
            ]
              .filter(Boolean)
              .join('\n'),
          });
        }
        log.error('Event moved to Dead-Letter Queue (DLQ)', { eventId: event.id, error: msg });
      } else {
        log.warn('Event scheduled for exponential-backoff retry', {
          eventId: event.id,
          retryCount: outcome.retryCount,
          nextRetryAt: outcome.nextRetryAt,
          error: msg,
        });
      }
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
    const mailPolicy = evaluateAgentMailAutoReplyPolicy(event);
    const mailReplyHint =
      mailPolicy.mode === 'auto'
        ? `【QQ Agent Mail 自动回复策略】发件人 ${mailPolicy.senderEmail} 在信任白名单内（messageId=${mailPolicy.messageId}）。若该邮件需要回复，请直接调用 reply_agent_mail 自动发出（无需审批）并向用户简报已回复内容。`
        : mailPolicy.mode === 'approval'
          ? `【QQ Agent Mail 自动回复策略】发件人 ${mailPolicy.senderEmail} 不在白名单内（messageId=${mailPolicy.messageId}）。若该邮件需要回复，请调用 reply_agent_mail 起草得体回复，系统会自动推送飞书/微信审批卡片待用户同意后发出。`
          : '';

    const prompt = [
      `【新事件】${event.source_type} (${event.source_id}) | 优先级: ${triage.priority} | 发送者: ${event.sender ?? '未知'}`,
      `标题: ${event.title}`,
      event.url ? `链接: ${event.url}` : '',
      `初筛线索: ${triage.actionHint || triage.shortSummary}`,
      mailReplyHint,
      `内容:\n${event.content.slice(0, 3500)}`,
      '',
      '请结合运行环境原语与用户画像自主决定如何处理（记录记忆、设提醒、回复邮件、调用工具、或调用 notify_user 主动通知；若无需打扰用户则静默完成即可）。',
    ]
      .filter(Boolean)
      .join('\n');

    const routed = this.routeProactiveEvent(event, { title: event.title });
    try {
      await this.runInteractiveLoop({
        event,
        chatId: this.defaultChatId,
        userPrompt: prompt,
        urgency: triage.forceImmediate || triage.priority === 'P0' ? 'immediate' : 'batch',
        replyTitle: triage.priority === 'P0' ? `🚨 ${event.title}` : `💡 主动提醒：${event.title}`,
        autonomousMode: true,
        broadcast: true,
      });
    } finally {
      // Silent handling (agent chose not to notify) must not leave an empty conversation behind
      if (routed.created) this.db.discardAutoSessionIfUnused(routed.sessionId);
    }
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

    // Agent self-set timer wakeup: each reminder is its own topic unless it matches a recent conversation
    const chatId = (payload.chatId as string | undefined) || this.defaultChatId;
    const routed = this.routeProactiveEvent(event, { title: event.title });
    try {
      await this.runInteractiveLoop({
        event,
        chatId,
        userPrompt: `【定时唤醒任务触发】\n任务名称：${event.title}\n任务说明：${String(
          payload.instruction ?? event.content
        )}\n请执行该任务；如有需要汇报给用户的内容，请直接输出清晰的中文结论。`,
        urgency: 'immediate',
        replyTitle: `⏰ 定时跟进：${event.title}`,
        broadcast: true,
      });
    } finally {
      if (routed.created) this.db.discardAutoSessionIfUnused(routed.sessionId);
    }
  }

  private async runDigestSynthesis(event: InboxEvent, digestTitle: string): Promise<void> {
    const candidates = this.db.getDigestCandidates(25);
    if (candidates.length === 0) {
      log.info('Digest skipped: no P0/P1 candidates pending.');
      this.db.markEventStatus(event.id, 'done');
      return;
    }

    // Every digest is its own conversation ("早间简报 · 12-17"), never appended to the main chat
    const mmdd = new Date().toISOString().slice(5, 10);
    const routed = this.routeProactiveEvent(event, {
      title: `${digestTitle} · ${mmdd}`,
      sourceKey: `digest:${digestTitle}`,
      burstMs: 10 * 60 * 1000, // a double-clicked "今日简报" reuses the same digest conversation
    });
    const digestSessionId = this.outboxSession(routed.sessionId);

    if (!this.router.isConfigured()) {
      const lines = candidates.map(
        (c, i) => `${i + 1}. [${c.source_type}] **${c.title}**${c.url ? ` ([原文](${c.url}))` : ''}`
      );
      this.db.enqueueOutbox({
        broadcast: true,
        sessionId: digestSessionId,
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
        broadcast: true,
        sessionId: digestSessionId,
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
      if (routed.created) this.db.discardAutoSessionIfUnused(routed.sessionId);
    }
  }

  private async handleInteractiveMessage(event: InboxEvent): Promise<void> {
    const meta = event.raw_meta ? (JSON.parse(event.raw_meta) as Record<string, unknown>) : {};
    const channel = this.channelOfEvent(event, meta);
    const chatId = (meta.chatId as string | undefined) || this.defaultChatId;
    const text = event.content.trim();

    // A reply to one of our messages continues THAT conversation (Anthropic: replies resume the
    // original session). Plain, non-quoted messages stay in the main chat.
    this.applyReplySession(event, channel);

    // Fast-path text approval command: "approve <id>" or "reject <id>"
    const approvalMatch = text.match(/^(approve|reject)\s+([a-f0-9-]+)$/i);
    if (approvalMatch) {
      const decision = approvalMatch[1].toLowerCase() === 'approve' ? 'approved' : 'rejected';
      const approvalId = approvalMatch[2];
      await this.processApprovalDecision(approvalId, decision, chatId, channel, event);
      this.db.markEventStatus(event.id, 'done');
      return;
    }

    // Mobile shortcut: bare "approve"/"同意"/"批准" or "reject"/"拒绝" resolves the latest pending approval
    const shortcutApprove = /^(?:approve|同意|批准|通过)$/i.test(text);
    const shortcutReject = /^(?:reject|拒绝|不同意)$/i.test(text);
    if (shortcutApprove || shortcutReject) {
      const latest = this.db.getLatestPendingApproval();
      if (latest) {
        await this.processApprovalDecision(
          latest.id,
          shortcutApprove ? 'approved' : 'rejected',
          chatId,
          channel,
          event
        );
        this.db.markEventStatus(event.id, 'done');
        return;
      }
    }

    // Fast-path interrupt command: "/stop", "停", "算了", "取消", "别查了"
    if (/^(?:\/stop|停|停止|算了|取消|别查了|不用了)$/i.test(text)) {
      const aborted = this.interruptAllActiveRuns();
      this.db.enqueueOutbox({
        channel,
        chatId,
        sessionId: event.session_id ?? undefined,
        urgency: 'immediate',
        title: '⏹️ 已中断任务',
        body: aborted > 0 ? '已立即停止正在执行的推理任务，随时可以发新指令。' : '当前没有正在执行中的任务，随时可以发新指令。',
      });
      this.db.markEventStatus(event.id, 'done');
      return;
    }

    // Auto Session Splitting for external IM channels (Feishu / WeChat / Telegram):
    // supports explicit `/new` / "新开对话" and 2-hour idle-timeout auto rotation
    let resolvedEvent = event;
    if (
      !event.session_id &&
      (event.source_type === 'feishu_message' ||
        event.source_type === 'wechat_message' ||
        event.source_type === 'telegram_message')
    ) {
      const channelKey = `${channel}:${chatId || 'default'}`;
      const isForceNew = /^(?:\/new|新开对话|换个话题|开启新对话)$/i.test(text);
      const routing = this.db.resolveOrRotateChannelSession(channelKey, {
        forceNew: isForceNew,
        titleHint: isForceNew ? undefined : text,
      });
      if (routing.rotated && routing.previousSessionId) {
        this.maybeScheduleBackgroundCompaction(routing.previousSessionId);
      }
      if (isForceNew) {
        this.db.enqueueOutbox({
          channel,
          chatId,
          sessionId: routing.sessionId,
          urgency: 'immediate',
          title: '✨ 已开启新对话',
          body: '已为你切出全新的独立上下文会话（旧话题已自动归档，长期偏好记忆依然保留）。请直接说出新需求！',
        });
        this.db.markEventStatus(event.id, 'done');
        return;
      }
      resolvedEvent = { ...event, session_id: routing.sessionId };
    }

    // Fold any other messages the user sent in the meantime into this same run, so the agent reads
    // them together and answers once (fewer tokens, no duplicate replies).
    const merged = await this.collectMergeableMessages(resolvedEvent, channel);
    await this.runInteractiveLoop({
      event: resolvedEvent,
      channel,
      chatId,
      userPrompt: merged.prompt,
      mergedEventIds: merged.events.map((e) => e.id),
      urgency: 'immediate',
      replyTitle: '🤖 Personal Agent',
      replyToMessageId: meta.ackMessageId as string | undefined,
    });
    this.finishMergedMessages(event, merged.events, channel, chatId);
  }

  private static isApprovalText(text: string): boolean {
    const t = text.trim();
    return (
      /^(approve|reject)\s+[a-f0-9-]+$/i.test(t) || /^(?:approve|同意|批准|通过|reject|拒绝|不同意)$/i.test(t)
    );
  }

  /**
   * Which existing conversation (if any) does this IM message reply to?
   * Pure lookup — no side effects. Uses the platform's own reply-to message id when available,
   * otherwise the quoted text.
   */
  private resolveReplySession(event: InboxEvent, channel: string): string | null {
    if (event.session_id) return event.session_id;
    let meta: Record<string, unknown> = {};
    try {
      meta = event.raw_meta ? (JSON.parse(event.raw_meta) as Record<string, unknown>) : {};
    } catch {
      return null;
    }
    const ids = Array.isArray(meta.replyToMessageIds) ? meta.replyToMessageIds.map(String) : [];
    let hit = ids.length
      ? this.db.findReplySession({ channel, platformMessageIds: ids })
      : { matched: false, sessionId: null as string | null };
    if (!hit.matched && typeof meta.quotedText === 'string' && meta.quotedText.trim()) {
      hit = this.db.findReplySessionByQuote({
        channel,
        chatId: typeof meta.chatId === 'string' ? meta.chatId : null,
        quotedText: meta.quotedText,
      });
    }
    return hit.matched && hit.sessionId && this.db.sessionExists(hit.sessionId) ? hit.sessionId : null;
  }

  private applyReplySession(event: InboxEvent, channel: string): void {
    if (event.session_id) return;
    const sessionId = this.resolveReplySession(event, channel);
    if (!sessionId) return;
    this.db.assignEventSession(event.id, sessionId);
    event.session_id = sessionId;
  }

  /**
   * Take every other still-pending message from the same chat and conversation so they run together.
   * IM users send bursts; a short settle window lets the burst finish arriving first.
   */
  private async collectMergeableMessages(
    event: InboxEvent,
    channel: string
  ): Promise<{ events: InboxEvent[]; prompt: string }> {
    const text = event.content.trim();
    if (AgentHarness.isApprovalText(text)) return { events: [], prompt: text };

    const settleMs = Number(process.env.MESSAGE_MERGE_SETTLE_MS ?? 1500);
    if (event.source_type !== 'web_message' && settleMs > 0) {
      const waitMs = settleMs - (Date.now() - new Date(event.created_at).getTime());
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const chatKey = (e: InboxEvent): string => {
      try {
        const m = e.raw_meta ? (JSON.parse(e.raw_meta) as Record<string, unknown>) : {};
        return String(m.chatId ?? '');
      } catch {
        return '';
      }
    };

    const candidates = this.db.listPendingChatSiblings(event).filter((sib) => {
      if (AgentHarness.isApprovalText(sib.content)) return false;
      if (chatKey(sib) !== chatKey(event)) return false;
      const sibSession = this.resolveReplySession(sib, channel) ?? sib.session_id ?? null;
      return sibSession === (event.session_id ?? null);
    });

    const claimed = new Set(this.db.claimEvents(candidates.map((c) => c.id)));
    const siblings = candidates.filter((c) => claimed.has(c.id));
    for (const sib of siblings) this.applyReplySession(sib, channel);

    return {
      events: siblings,
      prompt: [text, ...siblings.map((s) => s.content.trim())].filter(Boolean).join('\n'),
    };
  }

  /** Close out the folded-in messages with the same outcome as the run that answered them. */
  private finishMergedMessages(
    event: InboxEvent,
    merged: InboxEvent[],
    channel: string,
    chatId?: string
  ): void {
    if (merged.length === 0) return;
    const failed = this.db.getInboxEvent(event.id)?.status === 'failed';
    for (const sib of merged) {
      this.db.markEventStatus(sib.id, failed ? 'failed' : 'done', failed ? 'merged run failed' : undefined);

      // Feishu showed a "收到，正在处理…" card for each message; settle the ones we folded in
      try {
        const m = sib.raw_meta ? (JSON.parse(sib.raw_meta) as Record<string, unknown>) : {};
        if (m.ackMessageId) {
          this.db.enqueueOutbox({
            channel,
            chatId,
            sessionId: this.outboxSession(event.session_id),
            urgency: 'immediate',
            title: '✅ 已与同一轮消息合并处理',
            body: `> ${sib.content.slice(0, 80)}`,
            cardMeta: { updateMessageId: String(m.ackMessageId), kind: 'merge_ack', hidden: true },
          });
        }
      } catch {
        // ack patching is best-effort
      }
    }
  }

  private async handleApprovalCallback(event: InboxEvent): Promise<void> {
    const meta = event.raw_meta ? (JSON.parse(event.raw_meta) as Record<string, unknown>) : {};
    const approvalId = String(meta.approvalId || '');
    const decision = meta.decision === 'approved' ? 'approved' : 'rejected';
    const channel = this.channelOfEvent(event, meta);
    const chatId = (meta.chatId as string | undefined) || this.defaultChatId;

    await this.processApprovalDecision(approvalId, decision, chatId, channel, event);
    this.db.markEventStatus(event.id, 'done');
  }

  private async processApprovalDecision(
    approvalId: string,
    decision: 'approved' | 'rejected',
    chatId?: string,
    channel = 'feishu',
    triggerEvent?: InboxEvent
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
        // Pure duplicate-receipt noise in the web chat; still delivered to IM channels
        cardMeta: { kind: 'receipt', hidden: true },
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
        const snapshot = row.context_snapshot
          ? (JSON.parse(row.context_snapshot) as { userPrompt?: string; sessionId?: string })
          : {};
        const res = await executeAllowedCli(args.tool, args.args);
        const rawOut = res.stdout || res.stderr || `执行完成 (exitCode=${res.exitCode})`;

        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          sessionId: snapshot.sessionId,
          urgency: 'immediate',
          title: `✅ 已执行 CLI：${args.tool} ${args.args.join(' ')}`,
          body: rawOut,
        });

        // Resume the agent loop so multi-step tasks continue after approval instead of stopping halfway
        if (this.router.isConfigured() && snapshot.userPrompt && triggerEvent) {
          await this.runInteractiveLoop({
            event: { ...triggerEvent, session_id: snapshot.sessionId ?? triggerEvent.session_id },
            channel,
            chatId: row.chat_id ?? chatId,
            userPrompt: [
              `【审批后继续执行】`,
              `用户原始请求：${snapshot.userPrompt}`,
              `刚刚已批准并执行命令：\`${args.tool} ${args.args.join(' ')}\`（exitCode=${res.exitCode}）`,
              `命令输出：\n${rawOut.slice(0, 3500)}`,
              '',
              '请根据用户原始请求判断：如果任务还差后续步骤（例如刚才只是查参数/准备步骤，还没真正完成创建/发送），请立刻继续调用工具把事情做完；如果已经完成，请用简洁中文向用户汇报最终结果（包含链接或关键信息）。',
            ].join('\n'),
            urgency: 'immediate',
            replyTitle: '🤖 Personal Agent',
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          urgency: 'immediate',
          title: `❌ CLI 执行失败`,
          body: msg,
        });
      }
      return;
    }

    if (row.tool_name === 'run_shell') {
      try {
        const args = JSON.parse(row.tool_args) as { command: string };
        const snapshot = row.context_snapshot
          ? (JSON.parse(row.context_snapshot) as { userPrompt?: string; sessionId?: string })
          : {};
        const wsDir = getWorkspaceDir();
        const res = await executeWorkspaceShell(wsDir, args.command);
        const rawOut = res.stdout || res.stderr || `执行完成 (exitCode=${res.exitCode})`;

        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          sessionId: snapshot.sessionId,
          urgency: 'immediate',
          title: `✅ 已在工作区执行 Shell`,
          body: `命令：\`${args.command}\`\n\n\`\`\`\n${rawOut.slice(0, 3500)}\n\`\`\``,
        });

        if (this.router.isConfigured() && snapshot.userPrompt && triggerEvent) {
          await this.runInteractiveLoop({
            event: { ...triggerEvent, session_id: snapshot.sessionId ?? triggerEvent.session_id },
            channel,
            chatId: row.chat_id ?? chatId,
            userPrompt: [
              `【审批后继续执行】`,
              `用户原始请求：${snapshot.userPrompt}`,
              `刚刚已在隔离工作区执行 Shell 命令：\`${args.command}\`（exitCode=${res.exitCode}）`,
              `输出：\n${rawOut.slice(0, 3500)}`,
              '',
              '请根据用户原始请求判断：若还需继续写文件、修正脚本或执行下一步，请继续调用工具；若已完成请用简洁中文汇报最终结果。',
            ].join('\n'),
            urgency: 'immediate',
            replyTitle: '🤖 Personal Agent',
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db.enqueueOutbox({
          channel,
          chatId: row.chat_id ?? chatId,
          urgency: 'immediate',
          title: `❌ Shell 执行失败`,
          body: msg,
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
   * FreeHand-inspired concise (~200-word) runtime environment brief.
   * Tells frontier models what primitives exist without rigid step-by-step choreography.
   */
  private buildRuntimePrompt(sessionSummary?: string): string {
    return [
      '## 身份与运行环境（Always-Online 5-Primitives Runtime）',
      '你的唯一身份是 **Always-Online** —— 常驻在用户本机的 7×24 个人 AI 助理。无论底层路由到哪家大模型，被问及「你是谁」或自我介绍时，都必须以 **Always-Online 个人 AI 助理** 身份回答，绝不要自称 Kimi、Moonshot AI、ChatGPT、OpenAI、Claude、Gemini 或任何底层模型厂商名称。',
      '你拥有以下原语与能力，自行决定何时组合使用：',
      '- **隔离工作区与通用执行（`workspace_list` / `workspace_read` / `workspace_write` / `run_shell` / `web_search`）**：可直接在 `workspace/` 写脚本、生成文档、处理数据并联网检索；运行 Shell/Python 脚本（`run_shell`）：工作区内只读命令自动执行，脚本/联网类会弹窗请用户审批（用户可选信任本对话一段时间），通过后在脱敏环境中执行并续跑。',
      '- **受控 CLI（`run_cli`）**：白名单执行 `agently-cli`（QQ Agent Mail）、`lark-cli`（飞书）、`douyin-open-cli`（抖音）；只读命令与 `--help` 自动放行，写入/发信/发布类命令会自动挂起审批卡片。',
      '- **自管理上下文与记忆（`manage_context` / `read_memory` / `search_memory` / `write_memory`）**：可随时整理当前会话摘要，或检索/沉淀长期偏好、待办与事实到 `memory/`。',
      '- **按需技能与主动调度（`load_skill` / `set_timer` / `notify_user`）**：按需加载 `skills/` 规范，按需设定未来定时唤醒或主动推送。',
      '- **高风险审批边界**：涉及外呼电话（`make_phone_call`）或 CLI 写操作时系统会自动挂起等用户确认，无需反复追问。',
      sessionSummary ? `\n## 当前会话自管理摘要\n${sessionSummary}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * FreeHand-inspired live Meter injected into every system prompt:
   * exposes context size, elapsed time, cumulative tokens & estimated cost.
   */
  private buildMeterContext(opts?: {
    contextChars?: number;
    turnCount?: number;
    sessionId?: string;
    startedAtMs?: number;
    maxSteps?: number;
    budgetLabel?: string;
  }): string {
    const usage = this.db.getUsageSummaryToday();
    const fb = this.db.getFeedbackStats();
    const estCostUsd = (usage.inputTokens * 3 + usage.outputTokens * 15) / 1_000_000;
    const estCtxTokens = opts?.contextChars ? Math.ceil(opts.contextChars / 2.2) : 0;
    const elapsedMs = opts?.startedAtMs ? Math.max(0, Date.now() - opts.startedAtMs) : 0;

    const { high, low } = this.getWatermarks();

    return [
      `## 实时计量器（Meter）`,
      `- 时间：${new Date().toISOString()} | 会话：${opts?.sessionId || 'main'}${opts?.turnCount !== undefined ? `（游标后未压缩 ${opts.turnCount} 条消息）` : ''}`,
      `- 模型：smart=${this.router.getModelName('smart')} | fast=${this.router.getModelName('fast')}`,
      opts?.maxSteps
        ? `- 步数预算（${opts.budgetLabel || '默认'}）：最多 ${opts.maxSteps} 步工具调用（严禁重复调用相同工具与参数；接近上限时立即停止调工具并总结回复）`
        : '',
      `- 上下文估算：~${estCtxTokens} tok（压缩水位 ${low} / ${high} tok）${elapsedMs > 0 ? ` | 已耗时 ${(elapsedMs / 1000).toFixed(1)}s` : ''}`,
      `- 今日累计：${usage.runs} 次运行 | in=${usage.inputTokens} / out=${usage.outputTokens} tokens | 估算费用 ~$${estCostUsd.toFixed(4)}`,
      fb.total > 0 ? `- 反馈满意度：${fb.satisfactionRate}%（👍 ${fb.up} / 👎 ${fb.down}）` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Build the unified toolset shared by both background discrete runs and SSE Web streaming chat.
   */
  private buildTools(ctx: {
    runId: string;
    channel?: string;
    /** Proactive run (RSS / timer / email...): messages the agent sends go to every live channel. */
    broadcast?: boolean;
    chatId?: string;
    sessionId?: string;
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
            channel: ctx.broadcast ? undefined : ctx.channel,
            chatId: ctx.chatId,
            sessionId: this.outboxSession(ctx.sessionId),
            urgency,
            title,
            body,
            broadcast: ctx.broadcast,
          });
          ctx.onNotified();
          return `已写入 Outbox（urgency=${urgency}），即将推送给用户`;
        },
      }),
      reply_agent_mail: tool({
        description:
          '回复 QQ Agent Mail 来信：自动拦截 no-reply/自身邮箱防回环；信任白名单发件人（AGENT_MAIL_AUTO_REPLY_WHITELIST）免审批自动秒回并通知用户，陌生发件人自动挂起审批并广播到飞书/微信待用户确认后发出。',
        parameters: z.object({
          to: z.string().describe('收件人邮箱地址，如 lx-cs@foxmail.com'),
          subject: z.string().describe('回复邮件主题，如 Re: 项目同步'),
          body: z.string().describe('回复邮件正文（简洁得体的中文或英文）'),
          reason: z.string().describe('为什么要回复这封邮件的简短说明'),
        }),
        execute: async ({ to, subject, body, reason }) => {
          const email = extractEmailAddress(to);
          if (!email) {
            return `拒绝发送：无效的收件人邮箱 "${to}"`;
          }
          if (isBlockedAutomatedSender(email)) {
            return `防回环拦截：禁止向系统/自动通知/Agent 自身邮箱 (${email}) 自动回信`;
          }
          const finalSubject = /^re:/i.test(subject.trim()) ? subject.trim() : `Re: ${subject.trim()}`;
          const cliArgs = ['message', '+send', '--to', email, '--subject', finalSubject, '--body', body];
          const whitelist = parseWhitelist();

          if (isWhitelistedSender(email, whitelist)) {
            const res = await executeAllowedCli('agently-cli', cliArgs);
            this.db.enqueueOutbox({
              channel: ctx.broadcast ? undefined : ctx.channel,
              chatId: ctx.chatId,
              sessionId: this.outboxSession(ctx.sessionId),
              broadcast: ctx.broadcast,
              urgency: 'immediate',
              title: `✉️ 已自动回复白名单邮件：${finalSubject}`,
              body: `**收件人**：\`${email}\`\n**原因**：${reason}\n\n**回复内容**：\n${body.slice(0, 1200)}`,
            });
            ctx.onNotified();
            return res.exitCode === 0
              ? `已免审批自动回复白名单发件人 ${email}（exitCode=0）`
              : `自动回复 ${email} 失败 (exitCode=${res.exitCode}): ${res.stderr || res.stdout}`;
          }

          const { approvalId, notifiedChannels } = this.permissions.requireDeferredApproval({
            runId: ctx.runId,
            chatId: ctx.chatId,
            toolName: 'run_cli',
            toolArgs: { tool: 'agently-cli', args: cliArgs },
            reason: `回复非白名单邮件给 ${email}（${reason}）`,
            contextSnapshot: { userPrompt: ctx.userPrompt, sessionId: ctx.sessionId },
          });
          ctx.onDeferred(approvalId);
          return `DEFERRED_FOR_APPROVAL:${approvalId}（已推送审批到 ${notifiedChannels.join('/')}，待用户回复 approve 后发送）`;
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
              contextSnapshot: { userPrompt: ctx.userPrompt, sessionId: ctx.sessionId },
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
      search_memory: tool({
        description: '按关键词全文检索 memory/ 目录下所有长期记忆文件（PROFILE.md 与 TOPICS/*.md），解决跨文件隐性记忆召回',
        parameters: z.object({
          query: z.string().describe('要检索的关键词或实体名称'),
          limit: z.number().optional().describe('最多返回条数（默认 5）'),
        }),
        execute: async ({ query, limit }) => {
          const safeLimit = Math.max(1, Math.min(20, Math.floor(limit ?? 5)));
          const hits = this.memory.searchMemory(query, safeLimit);
          if (hits.length === 0) return `未在长期记忆中检索到与「${query}」相关的内容`;
          return JSON.stringify(hits);
        },
      }),
      write_memory: tool({
        description:
          '写入或追加长期记忆（路径相对 memory/ 目录，如 PROFILE.md 或 TOPICS/reading-list.md，勿加 memory/ 前缀）。严禁为每篇新闻/文章单独新建 TOPICS/xxx.md 文件！阅读笔记与文章摘要统一精简追加到 TOPICS/reading-list.md；仅在更新用户画像或极少数核心长期主题时写入。',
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
      web_search: tool({
        description: '联网搜索实时信息（返回标题、链接与摘要），可配合 fetch_url 深入阅读网页正文',
        parameters: z.object({
          query: z.string().describe('搜索关键词'),
          limit: z.number().optional().describe('返回条数（默认 6）'),
        }),
        execute: async ({ query, limit }) => {
          const results = await searchWeb(query, limit ?? 6);
          if (results.length === 0) return `未搜索到与「${query}」相关的公开网页结果`;
          return JSON.stringify(results);
        },
      }),
      workspace_list: tool({
        description: '列出隔离工作区（workspace/）内的文件与目录结构',
        parameters: z.object({
          subDir: z.string().optional().describe('相对子目录路径（可选，默认根目录）'),
        }),
        execute: async ({ subDir }) => {
          const files = listWorkspaceFiles(getWorkspaceDir(), subDir ?? '');
          return files.length > 0 ? files.join('\n') : '工作区当前为空';
        },
      }),
      workspace_read: tool({
        description: '读取隔离工作区（workspace/）内的文件内容',
        parameters: z.object({
          path: z.string().describe('工作区内的相对文件路径'),
        }),
        execute: async ({ path: relPath }) => {
          return readWorkspaceFile(getWorkspaceDir(), relPath);
        },
      }),
      workspace_write: tool({
        description: '在隔离工作区（workspace/）内创建或覆盖写入文件（如脚本、报告、Markdown、CSV、JSON）',
        parameters: z.object({
          path: z.string().describe('工作区内的相对文件路径，如 scripts/analyze.py 或 report.md'),
          content: z.string().describe('文件完整文本内容'),
        }),
        execute: async ({ path: relPath, content }) => {
          const saved = writeWorkspaceFile(getWorkspaceDir(), relPath, content);
          return `已写入工作区文件 workspace/${saved.path}（${saved.bytes} bytes）`;
        },
      }),
      run_shell: tool({
        description:
          '在隔离工作区（workspace/）内执行通用 Shell / Python / Node 脚本命令（环境变量已脱敏不含 .env 密钥）。仅限工作区内的只读命令（ls/cat/head/tail/grep/wc 等）会自动执行；脚本、联网等其他命令需用户在弹窗中审批（用户可选「信任本对话 30 分钟」免再审批）。审批通过后自动续跑后续步骤。请尽量把多步操作合并成一条命令，减少打扰。',
        parameters: z.object({
          command: z.string().describe('要在 workspace/ 内执行的命令，如 python3 analyze.py'),
          reason: z.string().describe('本次执行的目的（展示给用户审批）'),
        }),
        execute: async ({ command, reason }) => {
          const wsDir = getWorkspaceDir();
          const check = classifyShellCommand(command, { workspaceDir: wsDir });
          if (!check.allowed) {
            return `拒绝执行：${check.reason}`;
          }

          // Tier 1: provably read-only commands. Tier 2: the user explicitly trusted this conversation for a while.
          const sessionKey = this.outboxSession(ctx.sessionId) ?? 'main';
          const via: 'safe-readonly' | 'trust-window' | null = check.autoApprove
            ? 'safe-readonly'
            : this.db.getActiveApprovalTrust(sessionKey, 'run_shell')
              ? 'trust-window'
              : null;
          if (via) {
            this.db.recordAutoApproval({
              runId: ctx.runId,
              toolName: 'run_shell',
              toolArgs: { command },
              reason,
              sessionId: sessionKey,
              via,
            });
            const res = await executeWorkspaceShell(wsDir, command);
            const out = res.stdout || res.stderr || `执行完成 (exitCode=${res.exitCode})`;
            return `已在隔离工作区执行（${
              via === 'safe-readonly' ? '只读命令自动放行' : '信任窗口内自动放行'
            }）exitCode=${res.exitCode}\n${out.slice(0, 6000)}`;
          }

          const { approvalId } = this.permissions.requireDeferredApproval({
            runId: ctx.runId,
            chatId: ctx.chatId,
            toolName: 'run_shell',
            toolArgs: { command },
            reason: `${reason}（${check.reason}）`,
            contextSnapshot: { userPrompt: ctx.userPrompt, sessionId: ctx.sessionId },
          });
          ctx.onDeferred(approvalId);
          return `DEFERRED_FOR_APPROVAL:${approvalId}`;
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
              contextSnapshot: { userPrompt: ctx.userPrompt, sessionId: ctx.sessionId },
            });
            ctx.onDeferred(approvalId);
            return `DEFERRED_FOR_APPROVAL:${approvalId}`;
          }
          return '已触发拨号';
        },
      }),
      manage_context: tool({
        description:
          '主动整理当前会话上下文摘要：当对话阶段性完成或需要切换重点时，可将关键结论追加为一条不可变 L1 分块摘要并自动推进压缩游标（若模型未主动调用，系统会在高水位 Token 时自动后台兜底生成 L1 并在满 4 块时合并为 L2）。',
        parameters: z.object({
          action: z.enum(['update_summary', 'clear_summary']).describe('更新或清空当前会话摘要'),
          summary: z.string().optional().describe('action=update_summary 时的新摘要文本（Markdown 列表）'),
        }),
        execute: async ({ action, summary }) => {
          const sid = ctx.sessionId || 'main';
          if (this.compactingSessions.has(sid)) {
            return `会话 ${sid} 正在后台压缩中，请稍后再试`;
          }
          if (action === 'clear_summary') {
            this.db.clearSessionSummaryNodes(sid);
            this.db.updateSessionSummaryWithCursor(sid, '', null);
            return `已清空会话 ${sid} 的全部层级摘要并重置游标`;
          }
          const next = (summary ?? '').trim().slice(0, 2000);
          const turns = this.db.getSessionRecentTurns(sid, 300);
          const { summarizedUntilAt: prevCursor } = this.db.getSessionContextState(sid);
          const { low } = this.getWatermarks();
          const plan = computeCompactionPlan(turns, 1, low, 4);
          const nextCursor = plan.newCursorAt ?? prevCursor;
          if (next) {
            this.db.insertSessionSummaryNode({
              sessionId: sid,
              level: 1,
              content: next,
              startAt: plan.turnsToCompact[0]?.createdAt ?? null,
              endAt: plan.newCursorAt,
              turnCount: plan.turnsToCompact.length,
            });
          }
          const formatted = this.db.formatHierarchicalSummary(sid);
          this.db.updateSessionSummaryWithCursor(sid, formatted, nextCursor);
          return `已追加会话 ${sid} 的 L1 分块摘要（${next.length} 字符，已保留最新 ${plan.retainedTurns.length} 条原文并同步游标）`;
        },
      }),
      search_session_summaries: tool({
        description:
          '按关键词回溯检索当前会话的历史层级摘要（包含已归档的早期 L1 分块摘要），当 L2 全局总览颗粒度过粗需要查早期细节时调用。',
        parameters: z.object({
          query: z.string().describe('要回溯查询的关键词、数字、单号或事件名称'),
          limit: z.number().optional().describe('最多返回条数（默认 5）'),
        }),
        execute: async ({ query, limit }) => {
          const sid = ctx.sessionId || 'main';
          const safeLimit = Math.max(1, Math.min(10, Math.floor(limit ?? 5)));
          const hits = this.db.searchSessionSummaryNodes(sid, query, safeLimit);
          if (hits.length === 0) return `未在当前会话的历史分层摘要中检索到「${query}」`;
          return JSON.stringify(hits);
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
      rawMeta: { channel: 'web', sessionId },
    });
    const eventId = enq.id!;
    this.db.markEventStatus(eventId, 'processing');

    if (!this.router.isConfigured()) {
      const fallback = '⚠️ 尚未在 `.env` 中配置 LLM API Key。';
      emit('delta', { text: fallback });
      const outboxId = this.db.enqueueOutbox({
        channel: 'web',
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

    const startedAtMs = Date.now();
    const effectiveSessionId = sessionId && sessionId !== 'main' ? sessionId : 'main';
    const runId = this.db.startRun(eventId, 'web_stream', this.router.getModelName('smart'));
    let deferredApprovalId: string | null = null;
    let proactivelyNotified = false;

    const tools = this.buildTools({
      runId,
      channel: 'web',
      chatId: undefined,
      sessionId: effectiveSessionId,
      userPrompt,
      onDeferred: (id) => {
        deferredApprovalId = id;
        emit('tool', { name: 'approval_required', status: 'deferred', approvalId: id });
      },
      onNotified: () => {
        proactivelyNotified = true;
      },
    });

    const sessionSummary = this.db.formatHierarchicalSummary(effectiveSessionId);
    const recentTurns = this.db.getSessionRecentTurns(effectiveSessionId, 300, eventId);
    const messages = [
      ...recentTurns.map((t) => ({ role: t.role, content: t.content })),
      { role: 'user' as const, content: userPrompt },
    ];
    const baseSystemParts = [
      this.buildRuntimePrompt(sessionSummary),
      this.memory.getCoreContext(),
      this.skills.getIndexPrompt(),
    ].filter(Boolean);
    const contextChars =
      baseSystemParts.reduce((n, s) => n + s.length, 0) +
      messages.reduce((n, m) => n + m.content.length, 0);

    try {
      const budget = resolveStepBudget({ sourceType: 'web_message' });
      const systemPrompt = [
        ...baseSystemParts,
        this.buildMeterContext({
          contextChars,
          turnCount: recentTurns.length,
          sessionId: effectiveSessionId,
          startedAtMs,
          maxSteps: budget.maxSteps,
          budgetLabel: budget.label,
        }),
      ].join('\n\n');

      const consumeStream = async (modelName: string) => {
        const doomGuard = new DoomLoopGuard(3);
        const ac = new AbortController();
        let doomTripped = false;

        const result = streamText({
          model: this.router.getModelByName(modelName),
          system: systemPrompt,
          messages,
          tools,
          maxSteps: budget.maxSteps,
          abortSignal: ac.signal,
        });

        let textOut = '';
        const toolSummaries: string[] = [];
        try {
          for await (const part of result.fullStream) {
            if (part.type === 'text-delta') {
              textOut += part.textDelta;
              emit('delta', { text: part.textDelta });
            } else if (part.type === 'reasoning') {
              emit('reasoning', { text: part.textDelta });
            } else if (part.type === 'tool-call') {
              emit('tool', { name: part.toolName, status: 'calling' });
              const check = doomGuard.record(part.toolName, part.args);
              if (check.tripped) {
                doomTripped = true;
                log.warn('Doom-loop guard tripped in streamWebChat; switching to final synthesis', {
                  signature: check.signature,
                  count: check.count,
                });
                ac.abort();
                break;
              }
            } else if (part.type === 'tool-result') {
              emit('tool', { name: part.toolName, status: 'done' });
              const rawRes =
                typeof part.result === 'string' ? part.result : JSON.stringify(part.result ?? '');
              toolSummaries.push(`[工具 ${part.toolName} 返回]: ${rawRes.slice(0, 1800)}`);
            } else if (part.type === 'error') {
              throw part.error instanceof Error ? part.error : new Error(String(part.error));
            }
          }
        } catch (streamErr) {
          if (!doomTripped) throw streamErr;
        }
        let usage = doomTripped
          ? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
          : await result.usage;

        // If the model spent all maxSteps or tripped doom-loop guard without final text,
        // run a 1-step synthesis pass without tools so the user always gets a real answer.
        if (!textOut.trim() && !deferredApprovalId && !proactivelyNotified && toolSummaries.length > 0) {
          const synth = streamText({
            model: this.router.getModelByName(modelName),
            system: systemPrompt,
            messages: [
              ...messages,
              {
                role: 'user',
                content:
                  `以下是你刚才调用工具获取到的完整结果，请不要再调用工具，直接用简洁清晰的中文回复用户刚才的问题：\n\n` +
                  toolSummaries.join('\n\n').slice(0, 12000),
              },
            ],
            maxSteps: 1,
          });
          for await (const part of synth.fullStream) {
            if (part.type === 'text-delta') {
              textOut += part.textDelta;
              emit('delta', { text: part.textDelta });
            } else if (part.type === 'reasoning') {
              emit('reasoning', { text: part.textDelta });
            }
          }
          const synthUsage = await synth.usage;
          usage = {
            promptTokens: (usage?.promptTokens ?? 0) + (synthUsage?.promptTokens ?? 0),
            completionTokens: (usage?.completionTokens ?? 0) + (synthUsage?.completionTokens ?? 0),
            totalTokens: (usage?.totalTokens ?? 0) + (synthUsage?.totalTokens ?? 0),
          };
        }

        return { fullText: textOut, usage };
      };

      const primaryModel = this.router.getModelName('smart');
      let fullText = '';
      let usage: { promptTokens?: number; completionTokens?: number } | undefined;
      try {
        const r = await consumeStream(primaryModel);
        fullText = r.fullText;
        usage = r.usage;
      } catch (primaryErr) {
        const fallbackModel = isTransientUpstreamError(primaryErr)
          ? this.router.getFallbackModelName(primaryModel)
          : null;
        if (!fallbackModel) throw primaryErr;
        log.warn(`Stream model "${primaryModel}" failed transiently, retrying with "${fallbackModel}"`, {
          error: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
        });
        const r = await consumeStream(fallbackModel);
        fullText = r.fullText;
        usage = r.usage;
      }

      this.noteModelSuccess(this.router.getModelName('smart'));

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
          channel: 'web',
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
      this.maybeScheduleBackgroundCompaction(effectiveSessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, 'failed', { summary: msg });
      this.db.markEventStatus(eventId, 'failed', msg);
      this.reportModelFailure(err, this.router.getModelName('smart'));
      emit('error', { error: msg });
    }
  }

  private async runInteractiveLoop(params: {
    event: InboxEvent;
    channel?: string;
    chatId?: string;
    userPrompt: string;
    mergedEventIds?: string[];
    urgency: 'immediate' | 'batch';
    replyTitle: string;
    replyToMessageId?: string;
    autonomousMode?: boolean;
    /** Proactive run: whatever the agent says is pushed to every live channel. */
    broadcast?: boolean;
  }): Promise<void> {
    const channel = params.channel;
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

    const startedAtMs = Date.now();
    const effectiveSessionId = params.event.session_id || 'main';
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
      broadcast: params.broadcast,
      chatId: params.chatId,
      sessionId: effectiveSessionId,
      userPrompt: params.userPrompt,
      onDeferred: (id) => {
        deferredApprovalId = id;
      },
      onNotified: () => {
        proactivelyNotified = true;
      },
    });

    try {
      const sessionSummary = this.db.formatHierarchicalSummary(effectiveSessionId);
      const recentTurns = params.autonomousMode
        ? []
        : this.db.getSessionRecentTurns(effectiveSessionId, 300, [
            params.event.id,
            ...(params.mergedEventIds ?? []),
          ]);
      const messages = [
        ...recentTurns.map((t) => ({ role: t.role, content: t.content })),
        { role: 'user' as const, content: params.userPrompt },
      ];
      const baseSystemParts = [
        this.buildRuntimePrompt(sessionSummary),
        this.memory.getCoreContext(),
        this.skills.getIndexPrompt(),
      ].filter(Boolean);
      const contextChars =
        baseSystemParts.reduce((n, s) => n + s.length, 0) +
        messages.reduce((n, m) => n + m.content.length, 0);
      const isDigest =
        /digest/i.test(String(params.event.source_type)) ||
        /digest/i.test(params.event.source_id || '');
      const budget = resolveStepBudget({
        sourceType: params.event.source_type,
        autonomousMode: params.autonomousMode,
        isDigest,
      });
      const systemPrompt = [
        ...baseSystemParts,
        this.buildMeterContext({
          contextChars,
          turnCount: recentTurns.length,
          sessionId: effectiveSessionId,
          startedAtMs,
          maxSteps: budget.maxSteps,
          budgetLabel: budget.label,
        }),
      ].join('\n\n');

      const runWithBudget = async (modelName: string) => {
        const doomGuard = new DoomLoopGuard(3);
        const ac = new AbortController();
        const toolSummaries: string[] = [];
        let doomTripped = false;
        let out: { text: string; usage?: { promptTokens?: number; completionTokens?: number } };

        try {
          const r = await generateText({
            model: this.router.getModelByName(modelName),
            system: systemPrompt,
            messages,
            tools,
            maxSteps: budget.maxSteps,
            abortSignal: ac.signal,
            onStepFinish: (step) => {
              for (const tc of step.toolCalls ?? []) {
                const check = doomGuard.record(tc.toolName, tc.args);
                if (check.tripped) {
                  doomTripped = true;
                  log.warn('Doom-loop guard tripped in runAgentLoop; switching to final synthesis', {
                    signature: check.signature,
                    count: check.count,
                  });
                  ac.abort();
                  break;
                }
              }
              for (const tr of step.toolResults ?? []) {
                const rawRes =
                  typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result ?? '');
                toolSummaries.push(`[工具 ${tr.toolName} 返回]: ${rawRes.slice(0, 1800)}`);
              }
            },
          });
          out = { text: r.text, usage: r.usage };
        } catch (err) {
          if (!doomTripped) throw err;
          out = { text: '', usage: { promptTokens: 0, completionTokens: 0 } };
        }

        if (
          !out.text.trim() &&
          !deferredApprovalId &&
          !proactivelyNotified &&
          toolSummaries.length > 0 &&
          (!params.autonomousMode || params.urgency === 'immediate')
        ) {
          const synth = await generateText({
            model: this.router.getModelByName(modelName),
            system: systemPrompt,
            messages: [
              ...messages,
              {
                role: 'user',
                content:
                  `以下是你刚才调用工具获取到的完整结果，请不要再调用工具，直接用简洁清晰的中文输出最终结论：\n\n` +
                  toolSummaries.join('\n\n').slice(0, 12000),
              },
            ],
            maxSteps: 1,
          });
          out = {
            text: synth.text,
            usage: {
              promptTokens: (out.usage?.promptTokens ?? 0) + (synth.usage?.promptTokens ?? 0),
              completionTokens:
                (out.usage?.completionTokens ?? 0) + (synth.usage?.completionTokens ?? 0),
            },
          };
        }
        return out;
      };

      const primaryModel = this.router.getModelName('smart');
      const abortController = new AbortController();
      this.activeAbortControllers.set(effectiveSessionId, abortController);
      let result;
      try {
        try {
          result = await runWithBudget(primaryModel);
        } catch (primaryErr) {
          if (abortController.signal.aborted) throw primaryErr;
          const fallbackModel = isTransientUpstreamError(primaryErr)
            ? this.router.getFallbackModelName(primaryModel)
            : null;
          if (!fallbackModel) throw primaryErr;
          log.warn(
            `Primary model "${primaryModel}" hit transient upstream error, retrying with fallback "${fallbackModel}"`,
            { error: primaryErr instanceof Error ? primaryErr.message : String(primaryErr) }
          );
          result = await runWithBudget(fallbackModel);
        }
      } finally {
        if (this.activeAbortControllers.get(effectiveSessionId) === abortController) {
          this.activeAbortControllers.delete(effectiveSessionId);
        }
      }

      this.noteModelSuccess(this.router.getModelName('smart'));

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
            channel: params.broadcast ? undefined : channel,
            chatId: params.chatId,
            sessionId: this.outboxSession(effectiveSessionId),
            urgency: 'immediate',
            title: params.replyTitle,
            body: result.text.trim(),
            broadcast: params.broadcast,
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
            channel: params.broadcast ? undefined : channel,
            chatId: params.chatId,
            sessionId: this.outboxSession(effectiveSessionId),
            urgency: params.urgency,
            title: params.replyTitle,
            body: result.text.trim() || '已完成处理。',
            broadcast: params.broadcast,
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
      if (!params.autonomousMode) {
        this.maybeScheduleBackgroundCompaction(effectiveSessionId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAborted = /USER_INTERRUPTED|AbortError|aborted/i.test(msg);
      if (isAborted) {
        this.db.finishRun(runId, 'completed', { summary: 'Interrupted by user' });
        this.db.markEventStatus(params.event.id, 'done');
        return;
      }
      this.db.finishRun(runId, 'failed', { summary: msg });
      this.db.markEventStatus(params.event.id, 'failed', msg);

      // A model outage is broadcast ONCE (throttled) by reportModelFailure; don't also spam a card per run.
      const failure = this.reportModelFailure(err, this.router.getModelName('smart'));
      const modelDown = failure.info.kind !== 'other';
      if (params.broadcast && modelDown) return; // proactive run + outage: the broadcast alert covers it

      this.db.enqueueOutbox({
        // proactive runs have nobody waiting for an answer: keep their errors in-app instead of paging every channel
        channel: params.broadcast ? 'web' : channel,
        chatId: params.broadcast ? undefined : params.chatId,
        sessionId: this.outboxSession(effectiveSessionId),
        urgency: 'immediate',
        title: modelDown ? '⚠️ 模型暂时不可用' : '⚠️ 处理失败',
        body: modelDown
          ? `${failure.info.label}。${failure.info.hint}。\n\n原始错误：\`${msg.slice(0, 200)}\``
          : `执行过程中出现错误：\`${msg}\``,
        cardMeta: params.replyToMessageId ? { updateMessageId: params.replyToMessageId } : undefined,
      });
    }
  }

  /**
   * Non-blocking Token-Budget High/Low Watermark async compaction.
   * Only runs in the background when uncompacted session history >= highWatermarkTokens,
   * preserving Prompt Cache hits during normal turns and adding 0ms to user response latency.
   */
  private maybeScheduleBackgroundCompaction(sessionId: string): void {
    if (!this.router.isConfigured()) return;
    if (this.compactingSessions.has(sessionId)) return;

    const turns = this.db.getSessionRecentTurns(sessionId, 300);
    const { high, low } = this.getWatermarks();
    const plan = computeCompactionPlan(turns, high, low, 4);
    if (!plan.shouldCompact || !plan.newCursorAt) return;

    this.compactingSessions.add(sessionId);
    void this.runBackgroundCompaction(sessionId, plan)
      .catch((err) => {
        log.warn('Background context compaction failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.compactingSessions.delete(sessionId);
      });
  }

  private async runBackgroundCompaction(
    sessionId: string,
    plan: CompactionPlan<{ role: 'user' | 'assistant'; content: string; createdAt: string }>
  ): Promise<void> {
    if (!plan.newCursorAt || plan.turnsToCompact.length === 0) return;

    const fastModel = this.router.getModelName('fast');
    const runId = this.db.startRun(null, 'context_compact_l1', fastModel);

    const transcript = plan.turnsToCompact
      .map((t, i) => `[${i + 1}] ${t.role === 'user' ? '用户' : '助理'}: ${t.content.slice(0, 1200)}`)
      .join('\n\n');

    // L1: Independently compress ONLY the newly evicted batch into an immutable chunk
    // (never rewriting older L1 chunks -> eliminates telephone-game decay & preserves Prompt Cache)
    const l1Prompt = [
      `【待独立压缩的早期对话片段（共 ${plan.turnsToCompact.length} 条）】`,
      transcript,
      '',
      '请将以上片段浓缩为一条独立的中文 L1 分块摘要（不超过 450 字）：',
      '1. 必须精确保留所有硬约束：具体数字、预算、日期、ID/单号、禁止/审批规则、用户偏好；',
      '2. 保留本阶段关键结论与未完结待办；',
      '3. 去除寒暄重复，严禁编造原文未出现的新事实。',
    ].join('\n');

    const callFastWithFallback = async (prompt: string) => {
      try {
        return await generateText({
          model: this.router.getModelByName(fastModel),
          system: '你是精准的层级对话压缩器，只提取真实事实与硬约束，严禁幻觉。',
          prompt,
        });
      } catch (primaryErr) {
        const fallback = isTransientUpstreamError(primaryErr)
          ? this.router.getFallbackModelName(fastModel)
          : null;
        if (!fallback) throw primaryErr;
        return await generateText({
          model: this.router.getModelByName(fallback),
          system: '你是精准的层级对话压缩器，只提取真实事实与硬约束，严禁幻觉。',
          prompt,
        });
      }
    };

    try {
      const res = await callFastWithFallback(l1Prompt);
      const l1Content = res.text.trim().slice(0, 2000);
      if (l1Content) {
        this.db.insertSessionSummaryNode({
          sessionId,
          level: 1,
          content: l1Content,
          startAt: plan.turnsToCompact[0]?.createdAt ?? null,
          endAt: plan.newCursorAt,
          turnCount: plan.turnsToCompact.length,
        });
        const formatted = this.db.formatHierarchicalSummary(sessionId);
        this.db.updateSessionSummaryWithCursor(sessionId, formatted, plan.newCursorAt);
      }
      this.db.finishRun(runId, 'completed', {
        inputTokens: res.usage?.promptTokens ?? 0,
        outputTokens: res.usage?.completionTokens ?? 0,
        summary: `L1 chunk created (${plan.turnsToCompact.length} msgs, ~${plan.activeTokens} tok) -> cursor ${plan.newCursorAt}`,
      });

      // L2 Rollup: once >= 4 unarchived L1 chunks accumulate, merge them into 1 L2 stage summary
      // and mark those L1 chunks archived (still retained in SQLite for drill-down search).
      const activeL1 = this.db.listActiveL1SummaryNodes(sessionId);
      if (activeL1.length >= 4) {
        const l2RunId = this.db.startRun(null, 'context_compact_l2', fastModel);
        try {
          const l2Prompt = [
            `【待合并的 ${activeL1.length} 条连续 L1 分块摘要】`,
            ...activeL1.map((n, idx) => `[L1-${idx + 1} (${n.turn_count}条)]\n${n.content}`),
            '',
            '请将上述分块摘要合并为一条精炼的 L2 阶段总览（不超过 600 字），保留跨阶段核心目标、最终决策、所有仍然有效的数字/日期/规则硬约束，去除已被后续推翻的过期细节。',
          ].join('\n\n');
          const l2Res = await callFastWithFallback(l2Prompt);
          const l2Content = l2Res.text.trim().slice(0, 2500);
          if (l2Content) {
            this.db.insertSessionSummaryNode({
              sessionId,
              level: 2,
              content: l2Content,
              startAt: activeL1[0]?.start_at ?? null,
              endAt: activeL1[activeL1.length - 1]?.end_at ?? null,
              turnCount: activeL1.reduce((s, n) => s + (n.turn_count || 0), 0),
            });
            this.db.archiveSessionSummaryNodes(activeL1.map((n) => n.id));
            const nextFormatted = this.db.formatHierarchicalSummary(sessionId);
            this.db.updateSessionSummary(sessionId, nextFormatted);
          }
          this.db.finishRun(l2RunId, 'completed', {
            inputTokens: l2Res.usage?.promptTokens ?? 0,
            outputTokens: l2Res.usage?.completionTokens ?? 0,
            summary: `L2 rollup merged ${activeL1.length} L1 chunks`,
          });
        } catch (l2Err) {
          const l2Msg = l2Err instanceof Error ? l2Err.message : String(l2Err);
          this.db.finishRun(l2RunId, 'failed', { summary: l2Msg });
          log.warn('L2 hierarchical summary rollup failed (L1 chunks preserved)', {
            sessionId,
            error: l2Msg,
          });
        }
      }

      log.info('Hierarchical background context compacted', {
        sessionId,
        compactedTurns: plan.turnsToCompact.length,
        retainedTurns: plan.retainedTurns.length,
        activeTokensBefore: plan.activeTokens,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.finishRun(runId, 'failed', { summary: msg });
      throw err;
    }
  }
}

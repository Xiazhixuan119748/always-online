import type { AgentDatabase } from '../db/index.js';

export type PermissionMode = 'auto' | 'defer';

/**
 * Always-Online Permissions Primitive:
 * - Low-risk read/memory/timer tools run in `auto` mode.
 * - High-stakes external mutation tools run in `defer` mode (Deferred Tool Calls):
 *   suspend execution, persist approval request, broadcast to all connected channels
 *   (Feishu / WeChat / Telegram), and sleep until user approves.
 */
export class PermissionManager {
  private readonly deferredTools: Set<string>;
  private channelResolver?: () => string[];

  constructor(
    private readonly db: AgentDatabase,
    deferredToolNames: string[] = [
      'make_phone_call',
      'send_external_email',
      'execute_webhook_action',
    ],
    channelResolver?: () => string[]
  ) {
    this.deferredTools = new Set(deferredToolNames);
    this.channelResolver = channelResolver;
  }

  setChannelResolver(resolver: () => string[]) {
    this.channelResolver = resolver;
  }

  private resolveTargetChannels(): string[] {
    if (this.channelResolver) {
      const active = this.channelResolver().filter(Boolean);
      if (active.length > 0) return Array.from(new Set(active));
    }
    // Fallback auto-detection from persisted connector_configs + env
    const detected: string[] = [];
    if (process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET) {
      detected.push('feishu');
    }
    const configs = this.db.listConnectorConfigs();
    if (configs.some((c) => c.id === 'wechat')) {
      detected.push('wechat');
    }
    return detected.length > 0 ? detected : ['feishu'];
  }

  getMode(toolName: string): PermissionMode {
    return this.deferredTools.has(toolName) ? 'defer' : 'auto';
  }

  requireDeferredApproval(params: {
    runId: string;
    chatId?: string;
    toolName: string;
    toolArgs: unknown;
    reason: string;
    contextSnapshot: unknown;
  }): { approvalId: string; notifiedChannels: string[] } {
    const approvalId = this.db.createApproval(params);
    const channels = this.resolveTargetChannels();
    // Keep the approval card inside the conversation that triggered it (main stays session-less)
    const snapSession = (params.contextSnapshot as { sessionId?: string } | null)?.sessionId;
    const cardSessionId = snapSession && snapSession !== 'main' ? snapSession : undefined;
    const body = [
      `**操作**：\`${params.toolName}\``,
      `**原因**：${params.reason}`,
      `**参数**：\n\`\`\`json\n${JSON.stringify(params.toolArgs, null, 2)}\n\`\`\``,
      `\n审批 ID：\`${approvalId}\``,
      `👉 快捷授权：直接回复 \`approve\`（或「同意」/「批准」）即可批准本条操作，回复 \`reject\`（或「拒绝」）拒绝；也可指定 ID（\`approve ${approvalId}\`）。`,
    ].join('\n');

    // One visible card in the web chat + a hidden copy for every other live channel (each with its own retry)
    this.db.enqueueOutbox({
      broadcast: true,
      chatId: params.chatId,
      chatIdChannel: 'feishu',
      sessionId: cardSessionId,
      urgency: 'immediate',
      title: `需要审批：${params.toolName}`,
      body,
      cardMeta: {
        kind: 'approval',
        approvalId,
        toolName: params.toolName,
      },
    });
    return { approvalId, notifiedChannels: channels };
  }
}

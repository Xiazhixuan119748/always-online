import type { AgentDatabase } from '../db/index.js';

export type PermissionMode = 'auto' | 'defer';

/**
 * Anthropic Always-On Permissions Primitive:
 * - Low-risk read/memory/timer tools run in `auto` mode.
 * - High-stakes external mutation tools run in `defer` mode (Deferred Tool Calls):
 *   suspend execution, persist approval request, notify user via Outbox, and sleep.
 */
export class PermissionManager {
  private readonly deferredTools: Set<string>;

  constructor(
    private readonly db: AgentDatabase,
    deferredToolNames: string[] = [
      'make_phone_call',
      'send_external_email',
      'execute_webhook_action',
    ]
  ) {
    this.deferredTools = new Set(deferredToolNames);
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
  }): { approvalId: string } {
    const approvalId = this.db.createApproval(params);
    this.db.enqueueOutbox({
      chatId: params.chatId,
      urgency: 'immediate',
      title: `需要审批：${params.toolName}`,
      body: [
        `**操作**：\`${params.toolName}\``,
        `**原因**：${params.reason}`,
        `**参数**：\n\`\`\`json\n${JSON.stringify(params.toolArgs, null, 2)}\n\`\`\``,
        `\n审批 ID：\`${approvalId}\`（请在卡片点击批准/拒绝，或回复 \`approve ${approvalId}\` / \`reject ${approvalId}\`）`,
      ].join('\n'),
      cardMeta: {
        kind: 'approval',
        approvalId,
        toolName: params.toolName,
      },
    });
    return { approvalId };
  }
}

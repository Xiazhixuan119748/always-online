import * as lark from '@larksuiteoapi/node-sdk';
import type { AgentDatabase } from '../db/index.js';
import type { ChannelAdapter, OutboundMessage, SendResult } from './types.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('feishu-channel');

function buildFeishuCard(message: OutboundMessage): string {
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: message.body,
    },
  ];

  // Add interactive Approve / Reject buttons for Deferred Tool Calls
  if (message.cardMeta?.kind === 'approval' && message.cardMeta?.approvalId) {
    const approvalId = String(message.cardMeta.approvalId);
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '✅ 批准执行' },
          type: 'primary',
          value: { action: 'approval', approvalId, decision: 'approved' },
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '❌ 拒绝' },
          type: 'danger',
          value: { action: 'approval', approvalId, decision: 'rejected' },
        },
      ],
    });
  }

  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: message.title },
      template: message.title.includes('🚨')
        ? 'red'
        : message.cardMeta?.kind === 'approval'
          ? 'orange'
          : 'blue',
    },
    elements,
  });
}

/**
 * Feishu Channel using Official WebSocket Long Connection (WSClient).
 * Zero public IP / domain / HTTPS setup required — works locally, on NAS, or on a VPS.
 */
export class FeishuChannel implements ChannelAdapter {
  public readonly name = 'feishu';
  private client: lark.Client | null = null;
  private wsClient: lark.WSClient | null = null;

  constructor(
    private readonly config: {
      appId?: string;
      appSecret?: string;
      defaultChatId?: string;
    },
    private readonly db: AgentDatabase,
    private readonly onEventEnqueued: () => void
  ) {}

  isLive(): boolean {
    return this.isEnabled();
  }

  isEnabled(): boolean {
    return Boolean(this.config.appId && this.config.appSecret);
  }

  async start(): Promise<void> {
    if (!this.isEnabled()) {
      log.warn(
        'FEISHU_APP_ID / FEISHU_APP_SECRET not set — Feishu WS disabled (Outbox will log to console).'
      );
      return;
    }

    this.client = new lark.Client({
      appId: this.config.appId!,
      appSecret: this.config.appSecret!,
    });

    const eventDispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: Record<string, unknown>) => {
        try {
          const message = data.message as Record<string, unknown> | undefined;
          const sender = data.sender as Record<string, unknown> | undefined;
          if (!message) return;

          const messageId = String(message.message_id || '');
          const chatId = String(message.chat_id || '');
          const rawContent = String(message.content || '{}');

          let text = rawContent;
          try {
            const parsed = JSON.parse(rawContent) as { text?: string };
            if (parsed.text) text = parsed.text;
          } catch {
            // keep rawContent
          }
          // Strip @mention placeholders in group chats
          text = text.replace(/@_user_\d+\s*/g, '').trim();
          if (!text) return;

          // Instant Ack card so the user gets <1s feedback while the harness runs asynchronously
          let ackMessageId: string | undefined;
          if (this.client && chatId) {
            try {
              const ackRes = await this.client.im.message.create({
                params: { receive_id_type: 'chat_id' },
                data: {
                  receive_id: chatId,
                  msg_type: 'interactive',
                  content: buildFeishuCard({
                    title: '⏳ 收到，正在处理…',
                    body: `> ${text.slice(0, 120)}`,
                  }),
                },
              });
              ackMessageId = ackRes?.data?.message_id;
            } catch (ackErr) {
              log.warn('Failed to send instant Ack card', { error: String(ackErr) });
            }
          }

          const senderId =
            ((sender?.sender_id as Record<string, unknown> | undefined)?.open_id as string) ??
            'feishu_user';

          this.db.enqueueEvent({
            idempotencyKey: `feishu:${messageId}`,
            sourceType: 'feishu_message',
            sourceId: chatId,
            title: text.slice(0, 60),
            content: text,
            sender: senderId,
            rawMeta: {
              chatId,
              messageId,
              ackMessageId,
              // Set when the user replied to / threaded under one of our cards → maps back to its conversation
              replyToMessageIds: [String(message.parent_id || ''), String(message.root_id || '')].filter(
                (id) => id && id !== messageId
              ),
            },
          });
          this.onEventEnqueued();
        } catch (err) {
          log.error('Error handling Feishu im.message.receive_v1', { error: String(err) });
        }
      },
      'card.action.trigger': async (data: Record<string, unknown>) => {
        try {
          const action = data.action as { value?: Record<string, unknown> } | undefined;
          const val = action?.value;
          if (val?.action === 'approval' && val.approvalId) {
            const ctx = data.context as Record<string, unknown> | undefined;
            const chatId = ctx?.open_chat_id ? String(ctx.open_chat_id) : this.config.defaultChatId;
            this.db.enqueueEvent({
              idempotencyKey: `approval:${String(val.approvalId)}:${String(val.decision)}`,
              sourceType: 'approval_callback',
              sourceId: 'feishu_card',
              title: `Approval ${String(val.decision)}`,
              content: JSON.stringify(val),
              rawMeta: {
                approvalId: String(val.approvalId),
                decision: String(val.decision),
                chatId,
              },
            });
            this.onEventEnqueued();
            return {
              toast: {
                type: 'info',
                content: val.decision === 'approved' ? '已批准，正在唤醒 Agent 执行' : '已拒绝该操作',
              },
            };
          }
        } catch (err) {
          log.error('Error handling card.action.trigger', { error: String(err) });
        }
        return {};
      },
    });

    this.wsClient = new lark.WSClient({
      appId: this.config.appId!,
      appSecret: this.config.appSecret!,
      loggerLevel: lark.LoggerLevel.info,
    });

    this.wsClient.start({ eventDispatcher });
    log.info('Feishu WebSocket Long Connection started');
  }

  async send(message: OutboundMessage): Promise<SendResult | void> {
    if (!this.client) {
      console.log(`\n=== [FEISHU FALLBACK] ${message.title} ===\n${message.body}\n`);
      return;
    }

    const cardContent = buildFeishuCard(message);
    const updateMessageId = message.cardMeta?.updateMessageId as string | undefined;

    if (updateMessageId) {
      await this.client.im.message.patch({
        path: { message_id: updateMessageId },
        data: { content: cardContent },
      });
      // The "收到，正在处理" ack card becomes the answer card, so its id is the one users reply to
      return { messageId: updateMessageId };
    }

    const targetId = message.chatId || this.config.defaultChatId;
    if (!targetId) {
      log.warn('No target chat_id or FEISHU_DEFAULT_CHAT_ID configured; printing to console');
      console.log(`\n=== [FEISHU NO_CHAT_ID] ${message.title} ===\n${message.body}\n`);
      return;
    }

    const receiveIdType = targetId.startsWith('ou_') ? 'open_id' : 'chat_id';
    const created = await this.client.im.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: targetId,
        msg_type: 'interactive',
        content: cardContent,
      },
    });
    const messageId = created?.data?.message_id;
    return messageId ? { messageId: String(messageId) } : undefined;
  }

  async stop(): Promise<void> {
    this.wsClient = null;
    this.client = null;
    log.info('Feishu channel stopped');
  }
}

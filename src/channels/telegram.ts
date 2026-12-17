import type { AgentDatabase } from '../db/index.js';
import type { ChannelAdapter, OutboundMessage, SendResult } from './types.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('telegram-channel');

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    from?: { id: number; username?: string; first_name?: string };
    text?: string;
    reply_to_message?: { message_id: number };
  };
  callback_query?: {
    id: string;
    message?: { chat: { id: number } };
    data?: string;
  };
}

/**
 * Zero-dependency Telegram Bot Channel using official Bot API Long Polling.
 * Supports incoming messages, proactive pushes, and Inline Keyboard approval callbacks.
 */
export class TelegramChannel implements ChannelAdapter {
  public readonly name = 'telegram';
  private running = false;
  private offset = 0;

  constructor(
    private readonly config: {
      botToken?: string;
      defaultChatId?: string;
    },
    private readonly db: AgentDatabase,
    private readonly onEventEnqueued: () => void
  ) {}

  isLive(): boolean {
    return this.isEnabled();
  }

  isEnabled(): boolean {
    return Boolean(this.config.botToken);
  }

  private apiUrl(method: string): string {
    return `https://api.telegram.org/bot${this.config.botToken}/${method}`;
  }

  async start(): Promise<void> {
    if (!this.isEnabled()) return;
    this.running = true;
    void this.pollLoop();
    log.info('Telegram Long Polling started');
  }

  private async pollLoop() {
    while (this.running) {
      try {
        const res = await fetch(
          `${this.apiUrl('getUpdates')}?timeout=25&offset=${this.offset}`,
          { signal: AbortSignal.timeout(35_000) }
        );
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        const json = (await res.json()) as { ok: boolean; result?: TelegramUpdate[] };
        for (const upd of json.result ?? []) {
          this.offset = upd.update_id + 1;
          await this.handleUpdate(upd);
        }
      } catch (err) {
        if (this.running) {
          log.warn('Telegram polling error, retrying in 3s', { error: String(err) });
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
  }

  private async handleUpdate(upd: TelegramUpdate) {
    if (upd.message?.text) {
      const chatId = String(upd.message.chat.id);
      const text = upd.message.text.trim();
      if (!text) return;

      // Instant typing indicator
      void fetch(this.apiUrl('sendChatAction'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, action: 'typing' }),
      }).catch(() => {});

      this.db.enqueueEvent({
        idempotencyKey: `telegram:${upd.message.message_id}:${chatId}`,
        sourceType: 'telegram_message',
        sourceId: chatId,
        title: text.slice(0, 60),
        content: text,
        sender: upd.message.from?.username || upd.message.from?.first_name || 'telegram_user',
        rawMeta: {
          chatId,
          channel: 'telegram',
          // Telegram tells us exactly which bot message this is a reply to
          replyToMessageIds: upd.message.reply_to_message
            ? [String(upd.message.reply_to_message.message_id)]
            : [],
        },
      });
      this.onEventEnqueued();
      return;
    }

    if (upd.callback_query?.data) {
      const [prefix, decision, approvalId] = upd.callback_query.data.split(':');
      if (prefix === 'approval' && approvalId && (decision === 'approved' || decision === 'rejected')) {
        const chatId = upd.callback_query.message?.chat?.id
          ? String(upd.callback_query.message.chat.id)
          : this.config.defaultChatId;

        this.db.enqueueEvent({
          idempotencyKey: `tg-approval:${approvalId}:${decision}`,
          sourceType: 'approval_callback',
          sourceId: 'telegram_button',
          title: `Approval ${decision}`,
          content: JSON.stringify({ approvalId, decision }),
          rawMeta: { approvalId, decision, chatId, channel: 'telegram' },
        });
        this.onEventEnqueued();

        void fetch(this.apiUrl('answerCallbackQuery'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            callback_query_id: upd.callback_query.id,
            text: decision === 'approved' ? '已批准，正在唤醒 Agent' : '已拒绝',
          }),
        }).catch(() => {});
      }
    }
  }

  async send(message: OutboundMessage): Promise<SendResult | void> {
    if (!this.isEnabled()) return;
    const chatId = message.chatId || this.config.defaultChatId;
    if (!chatId) {
      log.warn('No Telegram chat_id configured');
      return;
    }

    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: `${message.title}\n\n${message.body}`.slice(0, 4000),
    };

    if (message.cardMeta?.kind === 'approval' && message.cardMeta?.approvalId) {
      const id = String(message.cardMeta.approvalId);
      payload.reply_markup = {
        inline_keyboard: [
          [
            { text: '✅ 批准执行', callback_data: `approval:approved:${id}` },
            { text: '❌ 拒绝', callback_data: `approval:rejected:${id}` },
          ],
        ],
      };
    }

    const res = await fetch(this.apiUrl('sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Telegram sendMessage failed: HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as { result?: { message_id?: number } } | null;
    const messageId = json?.result?.message_id;
    return messageId !== undefined ? { messageId: String(messageId) } : undefined;
  }

  async stop(): Promise<void> {
    this.running = false;
    log.info('Telegram channel stopped');
  }
}

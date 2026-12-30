import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { AgentDatabase } from '../db/index.js';
import type { ChannelAdapter, OutboundMessage } from './types.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('wechat-clawbot');

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';

export interface WechatClawBotCreds {
  botToken: string;
  botId: string;
  userId: string;
  baseUrl: string;
  lastContextToken?: string;
}

export interface WechatQrResult {
  qrcode: string;
  qrUrl: string;
  qrDataUrl: string;
}

export interface WechatQrStatusResult {
  status: 'wait' | 'scaned' | 'confirmed' | 'expired';
  creds?: WechatClawBotCreds;
}

function randomWechatUin(): string {
  const num = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), 'utf-8').toString('base64');
}

function buildHeaders(botToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': randomWechatUin(),
  };
}

/**
 * Request an official Tencent WeChat ClawBot QR code (iLink protocol).
 */
export async function requestWechatQrCode(): Promise<WechatQrResult> {
  const res = await fetch(`${DEFAULT_BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`WeChat iLink HTTP ${res.status}`);
  const data = (await res.json()) as {
    qrcode?: string;
    qrcode_img_content?: string;
    ret?: number;
    errmsg?: string;
  };
  if (!data.qrcode || !data.qrcode_img_content) {
    throw new Error(data.errmsg || '获取微信 ClawBot 二维码失败');
  }
  const qrDataUrl = await QRCode.toDataURL(data.qrcode_img_content, {
    width: 240,
    margin: 2,
  });
  return {
    qrcode: data.qrcode,
    qrUrl: data.qrcode_img_content,
    qrDataUrl,
  };
}

/**
 * Poll official WeChat ClawBot QR code scan status.
 */
export async function pollWechatQrStatus(qrcode: string): Promise<WechatQrStatusResult> {
  const res = await fetch(
    `${DEFAULT_BASE_URL}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
    {
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!res.ok) throw new Error(`WeChat status HTTP ${res.status}`);
  const data = (await res.json()) as {
    status?: string;
    bot_token?: string;
    ilink_bot_id?: string;
    ilink_user_id?: string;
    baseurl?: string;
  };

  const status = (data.status || 'wait') as WechatQrStatusResult['status'];
  if (status === 'confirmed' && data.bot_token) {
    return {
      status: 'confirmed',
      creds: {
        botToken: data.bot_token,
        botId: data.ilink_bot_id || '',
        userId: data.ilink_user_id || '',
        baseUrl: data.baseurl || DEFAULT_BASE_URL,
      },
    };
  }
  return { status };
}

/**
 * Official WeChat ClawBot Channel (Tencent iLink long-polling protocol).
 * Starts automatically once scanned & bound via QR code — zero AppID/Secret needed.
 */
export class WechatClawBotChannel implements ChannelAdapter {
  public readonly name = 'wechat';
  private running = false;
  private creds: WechatClawBotCreds | null = null;
  private getUpdatesBuf = '';
  private lastContextTokens = new Map<string, string>();

  constructor(
    private readonly db: AgentDatabase,
    private readonly onEventEnqueued: () => void
  ) {}

  private loadSavedCreds(): WechatClawBotCreds | null {
    const all = this.db.listConnectorConfigs();
    const row = all.find((r) => r.id === 'wechat');
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.config_json) as Partial<WechatClawBotCreds>;
      if (parsed.botToken) {
        return {
          botToken: parsed.botToken,
          botId: parsed.botId || '',
          userId: parsed.userId || '',
          baseUrl: parsed.baseUrl || DEFAULT_BASE_URL,
          lastContextToken: parsed.lastContextToken,
        };
      }
    } catch {
      // ignore invalid json
    }
    return null;
  }

  isLive(): boolean {
    return this.isConnected();
  }

  isConnected(): boolean {
    return Boolean(this.creds?.botToken || this.loadSavedCreds()?.botToken);
  }

  private hydrateLastContextToken(creds: WechatClawBotCreds) {
    if (creds.lastContextToken && creds.userId) {
      this.lastContextTokens.set(creds.userId, creds.lastContextToken);
      return;
    }
    // Fallback: recover the latest contextToken from event_inbox after restarts
    try {
      const recent = this.db.listAllInboxEvents(200);
      for (const ev of recent) {
        if (ev.source_type !== 'wechat_message' || !ev.raw_meta) continue;
        const meta = JSON.parse(ev.raw_meta) as { contextToken?: string; chatId?: string };
        if (meta.contextToken) {
          const uid = meta.chatId || ev.sender || creds.userId;
          if (uid) this.lastContextTokens.set(uid, meta.contextToken);
          break;
        }
      }
    } catch {
      // ignore hydration errors
    }
  }

  activateWithCreds(creds: WechatClawBotCreds) {
    this.creds = creds;
    this.hydrateLastContextToken(creds);
    if (!this.running) {
      this.running = true;
      void this.pollLoop();
      log.info('WeChat ClawBot channel activated after QR scan', {
        userId: creds.userId,
        hasContextToken: Boolean(this.lastContextTokens.get(creds.userId)),
      });
    }
  }

  async start(): Promise<void> {
    const saved = this.loadSavedCreds();
    if (!saved) {
      log.info('WeChat ClawBot not bound yet (scan QR in Web UI to connect)');
      return;
    }
    this.activateWithCreds(saved);
  }

  private async pollLoop() {
    while (this.running && this.creds) {
      try {
        const res = await fetch(`${this.creds.baseUrl}/ilink/bot/getupdates`, {
          method: 'POST',
          headers: buildHeaders(this.creds.botToken),
          body: JSON.stringify({
            get_updates_buf: this.getUpdatesBuf,
            base_info: { channel_version: '1.0.0' },
          }),
          signal: AbortSignal.timeout(40_000),
        });

        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        const data = (await res.json()) as {
          ret?: number;
          get_updates_buf?: string;
          msgs?: Array<{
            message_id?: string | number;
            from_user_id?: string;
            context_token?: string;
            item_list?: Array<{ type?: number; text_item?: { text?: string } }>;
            // Quote-reply payload. Unofficial / undocumented field: handled defensively, absent => no mapping.
            ref_msg?: {
              title?: string;
              item_list?: Array<{ text_item?: { text?: string } }>;
              message_item?: { text_item?: { text?: string } };
            };
          }>;
        };

        if (data.get_updates_buf) {
          this.getUpdatesBuf = data.get_updates_buf;
        }

        for (const msg of data.msgs ?? []) {
          const fromUser = msg.from_user_id || this.creds.userId;
          if (msg.context_token && fromUser) {
            this.lastContextTokens.set(fromUser, msg.context_token);
            if (this.creds && this.creds.lastContextToken !== msg.context_token) {
              this.creds.lastContextToken = msg.context_token;
              try {
                this.db.upsertConnectorConfig(
                  'wechat',
                  this.creds as unknown as Record<string, unknown>
                );
              } catch {
                // ignore persistence error
              }
            }
          }
          const textParts = (msg.item_list ?? [])
            .map((it) => it.text_item?.text)
            .filter((t): t is string => Boolean(t));
          const text = textParts.join('\n').trim();
          if (!text) continue;

          // If the user quote-replied to one of our messages, keep the quoted text so the reply can be
          // matched back to the conversation that message belonged to.
          const quotedText = [
            msg.ref_msg?.message_item?.text_item?.text,
            ...(msg.ref_msg?.item_list ?? []).map((it) => it.text_item?.text),
            msg.ref_msg?.title,
          ]
            .filter((t): t is string => Boolean(t))
            .join('\n')
            .trim();

          this.db.enqueueEvent({
            idempotencyKey: `wechat:${msg.message_id ?? Date.now()}`,
            sourceType: 'wechat_message',
            sourceId: fromUser,
            title: text.slice(0, 60),
            content: text,
            sender: fromUser,
            rawMeta: {
              channel: 'wechat',
              chatId: fromUser,
              contextToken: msg.context_token,
              ...(quotedText ? { quotedText } : {}),
            },
          });
          this.onEventEnqueued();
        }
      } catch (err) {
        if (this.running) {
          log.debug('WeChat ClawBot poll retry', { error: String(err) });
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
    }
  }

  async send(message: OutboundMessage): Promise<void> {
    if (!this.creds) {
      log.warn('WeChat ClawBot not connected; skipping outbound send');
      return;
    }
    const toUser = message.chatId || this.creds.userId;
    const contextToken =
      (message.cardMeta?.contextToken as string | undefined) || this.lastContextTokens.get(toUser);
    if (!toUser) return;

    const text =
      message.title && message.title !== '🤖 Personal Agent'
        ? `${message.title}\n\n${message.body}`
        : message.body;

    const res = await fetch(`${this.creds.baseUrl}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: buildHeaders(this.creds.botToken),
      body: JSON.stringify({
        msg: {
          from_user_id: '',
          to_user_id: toUser,
          client_id: crypto.randomUUID(),
          message_type: 2,
          message_state: 2,
          context_token: contextToken || '',
          item_list: [{ type: 1, text_item: { text: text.slice(0, 4000) } }],
        },
        base_info: { channel_version: '1.0.0' },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      throw new Error(`WeChat ClawBot sendmessage failed: HTTP ${res.status}`);
    }

    const bodyText = await res.text().catch(() => '');
    if (bodyText) {
      try {
        const parsed = JSON.parse(bodyText) as { ret?: number; errcode?: number; errmsg?: string };
        const code = parsed.ret ?? parsed.errcode ?? 0;
        if (code !== 0) {
          throw new Error(
            `WeChat ClawBot sendmessage rejected (code=${code}, hasContextToken=${Boolean(contextToken)}): ${parsed.errmsg || bodyText.slice(0, 160)}`
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('WeChat ClawBot sendmessage rejected')) {
          throw err;
        }
      }
    }
    log.info('WeChat ClawBot message sent', {
      toUser,
      hasContextToken: Boolean(contextToken),
      title: message.title,
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.creds = null;
    log.info('WeChat ClawBot channel stopped');
  }
}

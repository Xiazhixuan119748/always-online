export interface OutboundMessage {
  chatId?: string;
  title: string;
  body: string;
  cardMeta?: Record<string, unknown>;
}

/** What a channel can tell us about a delivered message (used to map IM replies back to a conversation). */
export interface SendResult {
  /** Platform-native id of the message we just posted (Feishu message_id / Telegram message_id). */
  messageId?: string;
}

export interface ChannelAdapter {
  readonly name: string;
  /** Whether this channel is actually configured/connected (registered adapters can be inert shells). */
  isLive?(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(message: OutboundMessage): Promise<void | SendResult>;
}

export interface OutboundMessage {
  chatId?: string;
  title: string;
  body: string;
  cardMeta?: Record<string, unknown>;
}

export interface ChannelAdapter {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(message: OutboundMessage): Promise<void>;
}

import type { AgentDatabase, OutboxRow } from '../db/index.js';
import type { SourcesConfig } from '../config/index.js';
import type { ChannelAdapter } from '../channels/types.js';
import { loadRuntimeSettings } from '../core/settings.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('outbox-dispatcher');

export function isWithinQuietHours(
  now: Date,
  quiet: SourcesConfig['quietHours']
): boolean {
  if (!quiet.enabled) return false;

  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: quiet.timezone || 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const currentHHMM = formatter.format(now); // e.g. "23:15"
  const { start, end } = quiet;

  if (start <= end) {
    return currentHHMM >= start && currentHHMM < end;
  }
  // Wraps across midnight, e.g. 23:00 -> 08:00
  return currentHHMM >= start || currentHHMM < end;
}

/**
 * Anthropic Always-On Outbox Primitive:
 * Decouples agent reasoning from outbound delivery.
 * Enforces Quiet Hours, throttles/batches non-urgent updates, and handles delivery retries.
 */
export class OutboxDispatcher {
  private interval: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    private readonly db: AgentDatabase,
    private readonly channels: Map<string, ChannelAdapter>,
    private readonly quietHours: SourcesConfig['quietHours'],
    private readonly pollMs = 2000
  ) {}

  start() {
    if (this.interval) return;
    this.interval = setInterval(() => {
      void this.flush();
    }, this.pollMs);
    log.info('OutboxDispatcher started');
  }

  async flush(now = new Date()): Promise<number> {
    if (this.flushing) return 0;
    this.flushing = true;
    let sentCount = 0;

    try {
      const hasSavedSettings = this.db
        .listConnectorConfigs()
        .some((c) => c.id === 'runtime-settings');
      const effectiveQuiet = hasSavedSettings
        ? (() => {
            const s = loadRuntimeSettings(this.db);
            return {
              ...this.quietHours,
              enabled: s.quietHoursEnabled,
              start: s.quietHoursStart,
              end: s.quietHoursEnd,
            };
          })()
        : this.quietHours;
      const quiet = isWithinQuietHours(now, effectiveQuiet);
      const pending = quiet
        ? this.db.getPendingOutbox('immediate', now.toISOString())
        : this.db.getPendingOutbox(undefined, now.toISOString());

      for (const item of pending) {
        // Only count messages that were actually delivered; failures are re-queued with backoff
        if (await this.deliver(item, now)) sentCount++;
      }
    } finally {
      this.flushing = false;
    }
    return sentCount;
  }

  private async deliver(item: OutboxRow, now = new Date()): Promise<boolean> {
    // `web` = shown in the app only; there is nothing to push, so it counts as delivered
    if (item.channel === 'web') {
      this.db.markOutboxSent(item.id);
      return true;
    }

    const adapter = this.channels.get(item.channel);
    if (!adapter) {
      log.warn(`No channel adapter registered for "${item.channel}", logging to console`, {
        title: item.title,
      });
      console.log(`\n=== [OUTBOX:${item.channel}] ${item.title} ===\n${item.body}\n`);
      this.db.markOutboxSent(item.id);
      return true;
    }

    // A registered adapter can still be an inert shell (Feishu without app id, Telegram without token).
    // Sending to it "succeeds" by printing to the console, which silently loses the message.
    if (adapter.isLive && !adapter.isLive()) {
      return this.handleInertChannel(item);
    }

    try {
      const cardMeta = item.card_meta ? (JSON.parse(item.card_meta) as Record<string, unknown>) : undefined;
      const result = await adapter.send({
        chatId: item.chat_id ?? undefined,
        title: item.title,
        body: item.body,
        cardMeta,
      });
      this.db.markOutboxSent(item.id, result?.messageId);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const outcome = this.db.markOutboxFailed(item.id, msg, 5, now);
      if (outcome.action === 'retry') {
        log.warn('Outbox delivery failed, will retry', {
          id: item.id,
          channel: item.channel,
          attempt: outcome.attempts,
          nextRetryAt: outcome.nextRetryAt,
          error: msg,
        });
      } else {
        log.error('Outbox delivery failed permanently on this channel', {
          id: item.id,
          channel: item.channel,
          attempts: outcome.attempts,
          error: msg,
        });
        this.failover(item, msg);
      }
      return false;
    }
  }

  private parseMeta(item: OutboxRow): Record<string, unknown> {
    try {
      return item.card_meta ? (JSON.parse(item.card_meta) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /**
   * The message is addressed to a channel that isn't configured/connected. Send it to a live one instead;
   * if nothing is live it stays in-app (web) and is marked delivered. Broadcast copies are just dropped:
   * the other copies already cover the live channels.
   */
  private handleInertChannel(item: OutboxRow): boolean {
    const meta = this.parseMeta(item);
    if (meta.broadcast || meta.mirrorOf) {
      this.db.markOutboxSent(item.id);
      return true;
    }
    const live = [...this.channels.entries()].find(
      ([name, adapter]) => name !== item.channel && adapter.isLive?.() === true
    );
    if (!live) {
      log.warn('No live channel; message is visible in the web UI only', { id: item.id, channel: item.channel });
      this.db.markOutboxSent(item.id);
      return true;
    }
    this.db.redirectOutbox(item.id, live[0]);
    return false; // picked up by the next flush on the live channel
  }

  /**
   * Retries exhausted on one channel. Don't silently drop the message: re-route it to another channel
   * that is actually live (so the user still gets it on WeChat / Feishu / Telegram). If no other live
   * channel is left, it stays `failed` with the error attached — the web UI always shows it.
   */
  private failover(item: OutboxRow, error: string) {
    const meta = this.parseMeta(item);
    // Housekeeping cards (e.g. "merged" patches of an ack card) aren't worth broadcasting elsewhere
    if (meta.kind === 'merge_ack') return;
    // Broadcast copies exist for every live channel already; failing over would only create duplicates
    if (meta.broadcast || meta.mirrorOf) return;

    const tried = new Set<string>(Array.isArray(meta.triedChannels) ? (meta.triedChannels as string[]) : []);
    tried.add(item.channel);

    const next = [...this.channels.entries()].find(
      ([name, adapter]) => !tried.has(name) && adapter.isLive?.() === true
    );
    if (!next) {
      log.error('No other live channel to fail over to; message stays visible in the web UI only', {
        id: item.id,
        tried: [...tried],
      });
      return;
    }

    this.db.rerouteOutbox({
      id: item.id,
      toChannel: next[0],
      triedChannels: [...tried],
      fromChannel: item.channel,
      error,
    });
    log.warn(`Outbox message failed over from ${item.channel} to ${next[0]}`, { id: item.id });
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    log.info('OutboxDispatcher stopped');
  }
}

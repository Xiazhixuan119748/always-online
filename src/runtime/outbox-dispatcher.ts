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
        ? this.db.getPendingOutbox('immediate')
        : this.db.getPendingOutbox();

      for (const item of pending) {
        await this.deliver(item);
        sentCount++;
      }
    } finally {
      this.flushing = false;
    }
    return sentCount;
  }

  private async deliver(item: OutboxRow) {
    const adapter = this.channels.get(item.channel);
    if (!adapter) {
      log.warn(`No channel adapter registered for "${item.channel}", logging to console`, {
        title: item.title,
      });
      console.log(`\n=== [OUTBOX:${item.channel}] ${item.title} ===\n${item.body}\n`);
      this.db.markOutboxSent(item.id);
      return;
    }

    try {
      const cardMeta = item.card_meta ? (JSON.parse(item.card_meta) as Record<string, unknown>) : undefined;
      await adapter.send({
        chatId: item.chat_id ?? undefined,
        title: item.title,
        body: item.body,
        cardMeta,
      });
      this.db.markOutboxSent(item.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.markOutboxFailed(item.id, msg);
      log.error('Outbox delivery failed', { id: item.id, channel: item.channel, error: msg });
    }
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    log.info('OutboxDispatcher stopped');
  }
}

import type { AgentDatabase } from '../db/index.js';
import type { AgentHarness } from '../core/harness.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('inbox-worker');

/**
 * Sequential consumer of `event_inbox`.
 * Sleeps (0 CPU, 0 Tokens) when the inbox is empty; wakes up immediately on `notify()`
 * or on a lightweight poll fallback.
 */
export class InboxWorker {
  private running = false;
  private processing = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: AgentDatabase,
    private readonly harness: AgentHarness,
    private readonly pollIntervalMs = 2000
  ) {}

  start() {
    if (this.running) return;
    this.running = true;
    const recovered = this.db.recoverStuckEvents();
    if (recovered > 0) {
      log.warn(`Recovered ${recovered} stuck event(s) back to pending`);
    }
    this.timer = setInterval(() => {
      void this.drain();
    }, this.pollIntervalMs);
    void this.drain();
    log.info('InboxWorker started');
  }

  /** Immediately wake up the worker when a new event arrives */
  notify() {
    if (this.running) {
      void this.drain();
    }
  }

  async drain(): Promise<number> {
    if (this.processing) return 0;
    this.processing = true;
    let processed = 0;

    try {
      while (this.running) {
        const event = this.db.claimNextPendingEvent();
        if (!event) break;
        log.debug('Processing inbox event', { id: event.id, type: event.source_type, title: event.title });
        try {
          await this.harness.handleEvent(event);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.db.markEventStatus(event.id, 'failed', msg);
          log.error('Unhandled error in harness', { id: event.id, error: msg });
        }
        processed++;
      }
    } finally {
      this.processing = false;
    }
    return processed;
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    log.info('InboxWorker stopped');
  }
}

import type { AgentDatabase } from '../db/index.js';
import type { AgentHarness } from '../core/harness.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('inbox-worker');

const INTERACTIVE_IM_SOURCES = new Set(['feishu_message', 'wechat_message', 'telegram_message']);
const FAST_CONTROL_CMD = /^(?:approve|reject|同意|批准|通过|拒绝|不同意|\/new|新开对话|换个话题|\/stop|停|停止|算了|取消|别查了|不用了)(?:\s+.*)?$/i;

/**
 * Sequential consumer of `event_inbox` with:
 * - Short debounce & message coalescing for bursty IM chats (Feishu / WeChat / Telegram)
 * - Interrupt preemption when user sends `/stop` / `停` / `取消` while a run is in-flight
 */
export class InboxWorker {
  private running = false;
  private processing = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: AgentDatabase,
    private readonly harness: AgentHarness,
    private readonly pollIntervalMs = 2000,
    private readonly debounceMs = Number(process.env.IM_DEBOUNCE_MS ?? 1500)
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

  /** Immediately wake up the worker (and abort in-flight LLM run if user sent an interrupt command) */
  notify() {
    if (!this.running) return;
    if (this.processing && this.db.hasPendingInterruptCommand()) {
      const aborted = this.harness.interruptAllActiveRuns();
      if (aborted > 0) {
        log.info('Preempted active LLM run due to user interrupt command', { aborted });
      }
    }
    void this.drain();
  }

  async drain(): Promise<number> {
    if (this.processing) return 0;
    this.processing = true;
    let processed = 0;

    try {
      while (this.running) {
        const event = this.db.claimNextPendingEvent();
        if (!event) break;

        // Debounce + Coalesce bursty IM messages (skip for fast control/approval commands)
        let effectiveEvent = event;
        if (
          INTERACTIVE_IM_SOURCES.has(event.source_type) &&
          !FAST_CONTROL_CMD.test(event.content.trim())
        ) {
          if (this.debounceMs > 0) {
            const ageMs = Date.now() - Date.parse(event.created_at);
            const waitMs = Math.max(0, Math.min(this.debounceMs, this.debounceMs - (Number.isFinite(ageMs) ? ageMs : 0)));
            if (waitMs > 0) {
              await new Promise((r) => setTimeout(r, waitMs));
            }
          }
          const queued = this.db.claimQueuedInteractiveMessages(
            event.source_type,
            event.session_id ?? null
          );
          if (queued.length > 0) {
            const merged = [event.content.trim(), ...queued.map((q) => q.content.trim())]
              .filter(Boolean)
              .join('\n');
            effectiveEvent = { ...event, content: merged };
            log.info('Coalesced bursty IM messages into single LLM turn', {
              leadId: event.id,
              coalescedCount: queued.length + 1,
              sourceType: event.source_type,
            });
          }
        }

        log.debug('Processing inbox event', {
          id: effectiveEvent.id,
          type: effectiveEvent.source_type,
          title: effectiveEvent.title,
        });
        try {
          await this.harness.handleEvent(effectiveEvent);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.db.markEventStatus(effectiveEvent.id, 'failed', msg);
          log.error('Unhandled error in harness', { id: effectiveEvent.id, error: msg });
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

import { CronExpressionParser } from 'cron-parser';
import type { AgentDatabase } from '../db/index.js';
import type { SourcesConfig } from '../config/index.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('timer-daemon');

/**
 * Anthropic Always-On Timers Primitive:
 * Scans due cron & agent self-set timers and drops `timer_fired` events into `event_inbox`.
 */
export class TimerDaemon {
  private interval: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: AgentDatabase,
    private readonly onEventEnqueued: () => void,
    private readonly tickMs = 15_000
  ) {}

  registerSystemDigests(sources: SourcesConfig) {
    for (const [key, digest] of Object.entries(sources.digests)) {
      if (!digest.enabled) continue;
      const nextFire = CronExpressionParser.parse(digest.cron).next().toISOString();
      if (!nextFire) continue;
      this.db.upsertTimer({
        name: `digest:${key}`,
        kind: 'cron',
        cronExpr: digest.cron,
        fireAt: nextFire,
        payload: { action: 'digest', title: digest.title },
        createdBy: 'system',
      });
      log.info(`Registered digest timer: digest:${key} -> next fire ${nextFire}`);
    }
  }

  start() {
    if (this.interval) return;
    this.interval = setInterval(() => {
      this.tick();
    }, this.tickMs);
    this.tick();
    log.info('TimerDaemon started');
  }

  tick(nowIso = new Date().toISOString()): number {
    const due = this.db.getDueTimers(nowIso);
    if (due.length === 0) return 0;

    for (const timer of due) {
      const idempotencyKey = `timer:${timer.name}:${timer.fire_at}`;
      this.db.enqueueEvent({
        idempotencyKey,
        sourceType: 'timer_fired',
        sourceId: timer.name,
        title: timer.name,
        content: timer.payload,
        occurredAt: nowIso,
      });

      if (timer.kind === 'cron' && timer.cron_expr) {
        const nextFire = CronExpressionParser.parse(timer.cron_expr, {
          currentDate: new Date(nowIso),
        })
          .next()
          .toISOString();
        this.db.advanceTimer(timer.id, nextFire ?? null);
      } else {
        this.db.advanceTimer(timer.id, null);
      }

      log.info(`Timer fired: ${timer.name}`);
    }

    this.onEventEnqueued();
    return due.length;
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    log.info('TimerDaemon stopped');
  }
}

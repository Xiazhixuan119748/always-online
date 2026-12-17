import type { AgentDatabase } from '../../db/index.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('connector-caldav');

export interface CalendarEvent {
  uid: string;
  summary: string;
  description: string;
  location: string;
  startTime: Date;
}

/**
 * Lightweight RFC 5545 ICS parser (works with Apple iCloud, Google Calendar private ICS,
 * Feishu Calendar ICS subscription links, and CalDAV exports without heavy dependencies).
 */
export function parseIcsEvents(icsText: string): CalendarEvent[] {
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '');
  const blocks = unfolded.split('BEGIN:VEVENT').slice(1);
  const events: CalendarEvent[] = [];

  for (const rawBlock of blocks) {
    const block = rawBlock.split('END:VEVENT')[0] ?? '';
    const lines = block.split(/\r?\n/);

    let uid = '';
    let summary = '';
    let description = '';
    let location = '';
    let dtstart = '';

    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const key = line.slice(0, idx).split(';')[0].toUpperCase();
      const value = line.slice(idx + 1).trim();

      if (key === 'UID') uid = value;
      else if (key === 'SUMMARY') summary = value.replace(/\\n/g, '\n').replace(/\\,/g, ',');
      else if (key === 'DESCRIPTION') description = value.replace(/\\n/g, '\n').replace(/\\,/g, ',');
      else if (key === 'LOCATION') location = value.replace(/\\,/g, ',');
      else if (key === 'DTSTART') dtstart = value;
    }

    const startTime = parseIcsDate(dtstart);
    if (!uid || !summary || !startTime) continue;

    events.push({ uid, summary, description, location, startTime });
  }

  return events;
}

function parseIcsDate(raw: string): Date | null {
  if (!raw) return null;
  // Format: YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS or YYYYMMDD
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00', s = '00', z] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? 'Z' : ''}`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function pollCalendarFeeds(
  feeds: Array<{ id: string; name: string; icsUrl: string; remindBeforeMinutes: number }>,
  db: AgentDatabase,
  now = new Date()
): Promise<number> {
  let added = 0;

  for (const feed of feeds) {
    const healthId = `calendar:${feed.id}`;
    try {
      const res = await fetch(feed.icsUrl, {
        headers: { 'User-Agent': 'AlwaysOnPersonalAgent/0.1' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const ics = await res.text();
      const events = parseIcsEvents(ics);

      for (const ev of events) {
        const diffMinutes = (ev.startTime.getTime() - now.getTime()) / 60_000;
        // Enqueue upcoming events within the reminder window (e.g. 0 ~ 30 minutes before start)
        if (diffMinutes >= -5 && diffMinutes <= feed.remindBeforeMinutes) {
          const enq = db.enqueueEvent({
            idempotencyKey: `calendar:${feed.id}:${ev.uid}:${ev.startTime.toISOString()}`,
            sourceType: 'calendar',
            sourceId: feed.id,
            title: `📅 日程提醒：${ev.summary}`,
            content: [
              `开始时间：${ev.startTime.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
              ev.location ? `地点：${ev.location}` : '',
              ev.description ? `备注：${ev.description}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
            sender: feed.name,
            occurredAt: ev.startTime.toISOString(),
            priority: 'P0',
          });
          if (enq.inserted) added++;
        }
      }
      db.recordConnectorSuccess(healthId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failures = db.recordConnectorFailure(healthId, msg);
      log.warn(`Calendar poll failed: ${feed.name}`, { failures, error: msg });
      if (failures === 3) {
        db.enqueueOutbox({
          broadcast: true,
          urgency: 'immediate',
          title: `⚠️ Watchdog 告警：日历源连续失败`,
          body: `日历 **${feed.name}** 已连续 3 次拉取失败。\n错误：\`${msg}\``,
        });
      }
    }
  }

  return added;
}

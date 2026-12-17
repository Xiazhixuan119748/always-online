import Parser from 'rss-parser';
import crypto from 'node:crypto';
import type { AgentDatabase } from '../../db/index.js';
import type { SourcesConfig } from '../../config/index.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('connector-rss');
const parser = new Parser({ timeout: 15_000 });

export async function pollRssFeeds(
  feeds: SourcesConfig['connectors']['rss']['feeds'],
  db: AgentDatabase
): Promise<number> {
  let added = 0;

  for (const feed of feeds) {
    const healthId = `rss:${feed.id}`;
    try {
      const parsed = await parser.parseURL(feed.url);
      for (const item of (parsed.items ?? []).slice(0, 15)) {
        const title = item.title?.trim() || '(无标题)';
        const link = item.link?.trim();
        const guid = item.guid || link || crypto.createHash('sha256').update(title).digest('hex');
        const content = (item.contentSnippet || item.content || item.summary || '').trim();

        const res = db.enqueueEvent({
          idempotencyKey: `rss:${feed.id}:${guid}`,
          sourceType: 'rss',
          sourceId: feed.id,
          title,
          content: content || title,
          sender: feed.name,
          url: link,
          occurredAt: item.isoDate || new Date().toISOString(),
        });
        if (res.inserted) added++;
      }
      db.recordConnectorSuccess(healthId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failures = db.recordConnectorFailure(healthId, msg);
      log.warn(`RSS feed failed: ${feed.name}`, { failures, error: msg });
      if (failures === 3) {
        db.enqueueOutbox({
          broadcast: true,
          urgency: 'immediate',
          title: `⚠️ Watchdog 告警：RSS 源连续失败`,
          body: `数据源 **${feed.name}** (\`${feed.url}\`) 已连续 3 次拉取失败。\n最近错误：\`${msg}\``,
        });
      }
    }
  }

  return added;
}

import type { AgentDatabase } from '../../db/index.js';
import type { SourcesConfig } from '../../config/index.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('connector-github');

interface GitHubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  published_at: string;
}

export async function pollGitHub(
  config: SourcesConfig['connectors']['github'],
  token: string | undefined,
  db: AgentDatabase
): Promise<number> {
  let added = 0;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'AlwaysOnPersonalAgent/0.1',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  for (const repo of config.watchReleases) {
    const healthId = `github:release:${repo}`;
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=3`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const releases = (await res.json()) as GitHubRelease[];

      for (const rel of releases) {
        const enq = db.enqueueEvent({
          idempotencyKey: `github:release:${repo}:${rel.id}`,
          sourceType: 'github',
          sourceId: repo,
          title: `[Release] ${repo} ${rel.tag_name}${rel.name ? ` — ${rel.name}` : ''}`,
          content: (rel.body || '').slice(0, 3000),
          sender: repo,
          url: rel.html_url,
          occurredAt: rel.published_at || new Date().toISOString(),
        });
        if (enq.inserted) added++;
      }
      db.recordConnectorSuccess(healthId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failures = db.recordConnectorFailure(healthId, msg);
      log.warn(`GitHub release poll failed: ${repo}`, { failures, error: msg });
      if (failures === 3) {
        db.enqueueOutbox({
          broadcast: true,
          urgency: 'immediate',
          title: `⚠️ Watchdog 告警：GitHub 监控失败`,
          body: `仓库 **${repo}** 已连续 3 次拉取 Release 失败。\n错误：\`${msg}\``,
        });
      }
    }
  }

  return added;
}

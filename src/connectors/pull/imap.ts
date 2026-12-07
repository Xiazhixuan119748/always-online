import { ImapFlow } from 'imapflow';
import type { AgentDatabase } from '../../db/index.js';
import type { EnvConfig, SourcesConfig } from '../../config/index.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('connector-imap');

export async function pollImapEmails(
  env: EnvConfig,
  config: SourcesConfig['connectors']['imap'],
  db: AgentDatabase
): Promise<number> {
  if (!env.IMAP_HOST || !env.IMAP_USER || !env.IMAP_PASS) {
    return 0;
  }

  const healthId = `imap:${env.IMAP_USER}`;
  let added = 0;

  const client = new ImapFlow({
    host: env.IMAP_HOST,
    port: env.IMAP_PORT,
    secure: env.IMAP_PORT === 993,
    auth: {
      user: env.IMAP_USER,
      pass: env.IMAP_PASS,
    },
    logger: false,
  });

  try {
    await client.connect();
    const lock = await client.getMailboxLock(config.mailbox);
    try {
      const status = await client.status(config.mailbox, { messages: true });
      const total = status.messages ?? 0;
      if (total > 0) {
        const startSeq = Math.max(1, total - config.maxFetch + 1);
        for await (const msg of client.fetch(`${startSeq}:*`, {
          uid: true,
          envelope: true,
          source: true,
        })) {
          const subject = msg.envelope?.subject || '(无主题)';
          const from = msg.envelope?.from?.[0]?.address || 'unknown';
          const messageId = msg.envelope?.messageId || String(msg.uid);
          const rawText = msg.source ? msg.source.toString('utf-8').slice(0, 4000) : '';

          const res = db.enqueueEvent({
            idempotencyKey: `imap:${env.IMAP_USER}:${messageId}`,
            sourceType: 'email',
            sourceId: env.IMAP_USER,
            title: subject,
            content: rawText,
            sender: from,
            occurredAt: msg.envelope?.date?.toISOString() || new Date().toISOString(),
          });
          if (res.inserted) added++;
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
    db.recordConnectorSuccess(healthId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failures = db.recordConnectorFailure(healthId, msg);
    log.warn('IMAP poll failed', { failures, error: msg });
    if (failures === 3) {
      db.enqueueOutbox({
        urgency: 'immediate',
        title: `⚠️ Watchdog 告警：IMAP 邮箱连续拉取失败`,
        body: `邮箱 \`${env.IMAP_USER}\` 已连续 3 次连接/拉取失败。\n错误：\`${msg}\``,
      });
    }
  }

  return added;
}

import { ImapFlow } from 'imapflow';
import type { AgentDatabase } from '../../db/index.js';
import type { SourcesConfig } from '../../config/index.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('connector-imap');

export interface ImapCredentials {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export function getLiveImapCredentials(): ImapCredentials | null {
  const host = process.env.IMAP_HOST?.trim();
  const user = process.env.IMAP_USER?.trim();
  const pass = process.env.IMAP_PASS?.trim();
  const port = Number(process.env.IMAP_PORT || 993);
  if (!host || !user || !pass) return null;
  return { host, port, user, pass };
}

/**
 * Cleanly extracts readable text from raw RFC 822 / MIME email source
 * so the LLM receives clean Chinese/English body text instead of raw MIME headers.
 */
export function extractReadableEmailBody(rawSource: string): string {
  // Split headers from body
  const splitIdx = rawSource.search(/\r?\n\r?\n/);
  const body = splitIdx >= 0 ? rawSource.slice(splitIdx).trim() : rawSource;

  // Strip HTML tags, style/script blocks, and collapse excessive whitespace
  const cleaned = body
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/--[A-Za-z0-9_=-]{6,}--?/g, '\n')
    .replace(/Content-(?:Type|Transfer-Encoding|Disposition):[^\r\n]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return cleaned.slice(0, 3500);
}

/**
 * Verifies IMAP login credentials before marking an email account as connected.
 */
export async function verifyImapConnection(creds: ImapCredentials): Promise<void> {
  const client = new ImapFlow({
    host: creds.host,
    port: creds.port,
    secure: creds.port === 993,
    auth: { user: creds.user, pass: creds.pass },
    logger: false,
  });

  try {
    await client.connect();
    await client.logout();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`IMAP 登录验证失败，请检查邮箱地址与授权码是否正确（${msg}）`);
  }
}

export async function pollImapEmails(
  config: SourcesConfig['connectors']['imap'],
  db: AgentDatabase,
  overrideCreds?: ImapCredentials
): Promise<number> {
  const creds = overrideCreds ?? getLiveImapCredentials();
  if (!creds) return 0;

  const healthId = `imap:${creds.user}`;
  let added = 0;

  const client = new ImapFlow({
    host: creds.host,
    port: creds.port,
    secure: creds.port === 993,
    auth: {
      user: creds.user,
      pass: creds.pass,
    },
    logger: false,
  });

  try {
    await client.connect();
    const lock = await client.getMailboxLock(config.mailbox || 'INBOX');
    try {
      const status = await client.status(config.mailbox || 'INBOX', { messages: true });
      const total = status.messages ?? 0;
      if (total > 0) {
        const maxFetch = config.maxFetch || 15;
        const startSeq = Math.max(1, total - maxFetch + 1);
        for await (const msg of client.fetch(`${startSeq}:*`, {
          uid: true,
          envelope: true,
          source: true,
        })) {
          const subject = msg.envelope?.subject || '(无主题)';
          const fromObj = msg.envelope?.from?.[0];
          const from = fromObj?.name
            ? `${fromObj.name} <${fromObj.address || ''}>`
            : fromObj?.address || 'unknown';
          const messageId = msg.envelope?.messageId || String(msg.uid);
          const rawText = msg.source ? msg.source.toString('utf-8') : '';
          const cleanBody = extractReadableEmailBody(rawText) || subject;

          const res = db.enqueueEvent({
            idempotencyKey: `imap:${creds.user}:${messageId}`,
            sourceType: 'email',
            sourceId: creds.user,
            title: subject,
            content: cleanBody,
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
        broadcast: true,
        urgency: 'immediate',
        title: `⚠️ Watchdog 告警：IMAP 邮箱连续拉取失败`,
        body: `邮箱 \`${creds.user}\` 已连续 3 次连接/拉取失败。\n错误：\`${msg}\``,
      });
    }
  }

  return added;
}

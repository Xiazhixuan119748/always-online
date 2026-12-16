import type { InboxEvent } from '../db/index.js';

export type AutoReplyMode = 'auto' | 'approval' | 'skip';

export interface AutoReplyPolicyDecision {
  mode: AutoReplyMode;
  senderEmail: string | null;
  messageId: string | null;
  reason: string;
}

const NO_REPLY_PATTERNS = [
  /^no-?reply@/i,
  /^do-?not-?reply@/i,
  /^mailer-daemon@/i,
  /^postmaster@/i,
  /^bounce[s]?@/i,
  /^notification[s]?@/i,
  /^system@/i,
  /@agent\.qq\.com$/i, // Prevent agent-to-agent infinite reply loops
];

export function extractEmailAddress(sender: string | null | undefined): string | null {
  if (!sender) return null;
  const angleMatch = sender.match(/<([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>/);
  if (angleMatch) return angleMatch[1].trim().toLowerCase();
  const plainMatch = sender.match(/([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)/);
  return plainMatch ? plainMatch[1].trim().toLowerCase() : null;
}

export function parseWhitelist(raw?: string): string[] {
  const source = raw ?? process.env.AGENT_MAIL_AUTO_REPLY_WHITELIST ?? '';
  return source
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isWhitelistedSender(email: string, whitelist: string[]): boolean {
  const lower = email.toLowerCase();
  return whitelist.some((entry) => {
    if (entry.startsWith('*@')) {
      return lower.endsWith(entry.slice(1)); // e.g. "*@company.com" -> "@company.com"
    }
    if (entry.startsWith('@')) {
      return lower.endsWith(entry);
    }
    return lower === entry;
  });
}

export function isBlockedAutomatedSender(email: string, ownAccountEmail?: string | null): boolean {
  const lower = email.toLowerCase();
  if (ownAccountEmail && lower === ownAccountEmail.trim().toLowerCase()) {
    return true;
  }
  return NO_REPLY_PATTERNS.some((re) => re.test(lower));
}

/**
 * Policy engine for QQ Agent Mail auto-reply:
 * - Blocks self-loops, sent-folder echoes, automated no-reply addresses, and agent-to-agent ping-pong.
 * - Trusted whitelist senders -> `auto` (immediate send without HITL approval).
 * - Other human senders -> `approval` (draft reply + broadcast HITL approval to Feishu/WeChat).
 */
export function evaluateAgentMailAutoReplyPolicy(
  event: Pick<InboxEvent, 'idempotency_key' | 'source_type' | 'source_id' | 'sender' | 'raw_meta'>,
  opts?: { enabled?: boolean; whitelist?: string[] }
): AutoReplyPolicyDecision {
  const enabled =
    opts?.enabled ??
    (process.env.AGENT_MAIL_AUTO_REPLY_ENABLED ?? 'true').toLowerCase() !== 'false';
  if (!enabled) {
    return { mode: 'skip', senderEmail: null, messageId: null, reason: '邮箱自动回复开关已关闭' };
  }

  if (event.source_type !== 'email' || !event.idempotency_key.startsWith('agent-mail:')) {
    return { mode: 'skip', senderEmail: null, messageId: null, reason: '非 QQ Agent Mail 来信' };
  }

  let meta: { messageId?: string; dir?: string } = {};
  try {
    if (event.raw_meta) meta = JSON.parse(event.raw_meta) as { messageId?: string; dir?: string };
  } catch {
    // ignore malformed meta
  }

  const dir = String(meta.dir ?? '').toLowerCase();
  if (dir === 'sent' || dir === 'outbox' || dir === 'draft') {
    return { mode: 'skip', senderEmail: null, messageId: meta.messageId ?? null, reason: '忽略已发/草稿箱邮件' };
  }

  const senderEmail = extractEmailAddress(event.sender);
  const messageId = meta.messageId ?? event.idempotency_key.replace(/^agent-mail:/, '');
  if (!senderEmail) {
    return { mode: 'skip', senderEmail: null, messageId, reason: '无法解析有效发件人邮箱' };
  }

  if (isBlockedAutomatedSender(senderEmail, event.source_id)) {
    return {
      mode: 'skip',
      senderEmail,
      messageId,
      reason: `防回环拦截：忽略系统/自动通知/自身邮箱 (${senderEmail})`,
    };
  }

  const whitelist = opts?.whitelist ?? parseWhitelist();
  if (isWhitelistedSender(senderEmail, whitelist)) {
    return {
      mode: 'auto',
      senderEmail,
      messageId,
      reason: `发件人 ${senderEmail} 在信任白名单内，允许免审批自动回复`,
    };
  }

  return {
    mode: 'approval',
    senderEmail,
    messageId,
    reason: `发件人 ${senderEmail} 不在白名单内，起草回复后走飞书/微信审批发送`,
  };
}

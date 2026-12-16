import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentDatabase } from '../db/index.js';
import { createLogger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);
const log = createLogger('agent-mail');

let activeProc: ChildProcess | null = null;
let loginState: 'idle' | 'pending' | 'connected' | 'error' = 'idle';
let lastError: string | null = null;
let cachedAddress: string | null = null;

export function resolveAgentlyBin(): string {
  const candidates = [
    path.join(os.homedir(), '.aeloon', 'node-runtime', 'bin', 'agently-cli'),
    path.join(os.homedir(), '.local', 'bin', 'agently-cli'),
    '/usr/local/bin/agently-cli',
    '/opt/homebrew/bin/agently-cli',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'agently-cli';
}

export async function getAgentMailStatus(): Promise<{
  status: 'idle' | 'pending' | 'connected' | 'error';
  connected: boolean;
  email: string | null;
  error: string | null;
}> {
  if (loginState === 'pending') {
    return { status: 'pending', connected: false, email: null, error: null };
  }

  try {
    const bin = resolveAgentlyBin();
    const { stdout } = await execFileAsync(bin, ['+me'], {
      timeout: 8000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    const emailMatch = stdout.match(/[a-zA-Z0-9._%+-]+@agent\.qq\.com/i)
      || stdout.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (emailMatch) {
      cachedAddress = emailMatch[0];
      loginState = 'connected';
      lastError = null;
      return { status: 'connected', connected: true, email: cachedAddress, error: null };
    }
  } catch {
    // not logged in yet
  }

  return {
    status: loginState === 'error' ? 'error' : 'idle',
    connected: false,
    email: null,
    error: lastError,
  };
}

/**
 * Starts `agently-cli auth login` in the background, capturing the raw unmodified OAuth URL
 * so the frontend can open it directly, and tracks completion automatically.
 */
export async function startAgentMailLogin(onAuthorized?: () => void): Promise<{ authUrl: string }> {
  if (activeProc && !activeProc.killed) {
    activeProc.kill();
    activeProc = null;
  }
  loginState = 'pending';
  lastError = null;

  const bin = resolveAgentlyBin();

  return new Promise((resolve, reject) => {
    const proc = spawn(bin, ['auth', 'login'], {
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeProc = proc;

    let settled = false;
    let combined = '';

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        loginState = 'error';
        lastError = '获取 QQ Agent Mail 授权链接超时';
        reject(new Error(lastError));
      }
    }, 20_000);

    const inspectChunk = (chunk: Buffer) => {
      combined += chunk.toString('utf-8');
      // Keep the raw URL strictly unmodified (opaque string)
      const match = combined.match(/https?:\/\/[^\s"'<>]+/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        log.info('Captured Agent Mail OAuth URL');
        resolve({ authUrl: match[0] });
      }
    };

    proc.stdout.on('data', inspectChunk);
    proc.stderr.on('data', inspectChunk);

    proc.on('error', (err) => {
      loginState = 'error';
      lastError = err.message;
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });

    proc.on('exit', (code) => {
      if (activeProc === proc) activeProc = null;
      if (code === 0) {
        loginState = 'connected';
        lastError = null;
        log.info('Agent Mail OAuth login completed');
        onAuthorized?.();
      } else {
        loginState = 'error';
        lastError = `agently-cli 退出 (code=${code})`;
        log.warn('Agent Mail login exited with error', { code });
      }
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`agently-cli 退出 (code=${code}): ${combined.slice(-300)}`));
      }
    });
  });
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeAgentMailMessage(
  msg: Record<string, unknown>,
  accountEmail: string
): {
  idempotencyKey: string;
  sourceType: 'email';
  sourceId: string;
  title: string;
  content: string;
  sender: string;
  occurredAt: string;
  rawMeta: Record<string, unknown>;
} | null {
  const id = String(msg.message_id ?? msg.id ?? msg.msg_id ?? msg.messageId ?? '').trim();
  if (!id) return null;

  const subject = String(msg.subject ?? msg.title ?? '(无主题)');
  let sender = 'unknown';
  const rawFrom = msg.from ?? msg.sender;
  if (typeof rawFrom === 'string' && rawFrom.trim()) {
    sender = rawFrom.trim();
  } else if (rawFrom && typeof rawFrom === 'object') {
    const f = rawFrom as { name?: unknown; email?: unknown };
    const name = typeof f.name === 'string' ? f.name.trim() : '';
    const email = typeof f.email === 'string' ? f.email.trim() : '';
    sender = name && email && name !== email ? `${name} <${email}>` : email || name || 'unknown';
  }

  const rawBody = typeof msg.body === 'string' ? msg.body : '';
  const bodyFormat = String(msg.body_format ?? '').toUpperCase();
  const cleanBody = rawBody
    ? bodyFormat === 'HTML' || /<[a-z][\s\S]*>/i.test(rawBody)
      ? stripHtmlToText(rawBody)
      : rawBody.trim()
    : '';
  const content = cleanBody || String(msg.snippet ?? msg.preview ?? subject);

  const rawDate = msg.created_at ?? msg.date;
  const occurredAt = typeof rawDate === 'string' ? rawDate : new Date().toISOString();

  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];

  return {
    idempotencyKey: `agent-mail:${id}`,
    sourceType: 'email',
    sourceId: accountEmail || 'agent-mail',
    title: subject,
    content: content.slice(0, 4000),
    sender,
    occurredAt,
    rawMeta: {
      messageId: id,
      rfcMessageId: msg.rfc_message_id ?? undefined,
      hasAttachments: Boolean(msg.has_attachments ?? attachments.length > 0),
      attachments,
      dir: msg.dir ?? undefined,
    },
  };
}

/**
 * Polls recent messages from QQ Agent Mail (`agently-cli message +list --limit 10`)
 * and idempotently writes new emails into `event_inbox`.
 */
export async function pollAgentMailInbox(db: AgentDatabase): Promise<number> {
  const st = await getAgentMailStatus();
  if (!st.connected) return 0;

  const bin = resolveAgentlyBin();
  let added = 0;

  try {
    const { stdout } = await execFileAsync(bin, ['message', '+list', '--limit', '10'], {
      timeout: 15_000,
      env: { ...process.env, NO_COLOR: '1' },
    });

    let items: Array<Record<string, unknown>> = [];
    const trimmed = stdout.trim();
    // Strip trailing CLI hint lines (e.g. "tip: agently-cli message +read --id ...")
    const jsonStart = trimmed.search(/[{[]/);
    const jsonEnd = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
    if (jsonStart >= 0 && jsonEnd > jsonStart) {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as unknown;
      if (Array.isArray(parsed)) {
        items = parsed as Array<Record<string, unknown>>;
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const dataField = obj.data;
        const nested =
          dataField && typeof dataField === 'object' && !Array.isArray(dataField)
            ? (dataField as Record<string, unknown>)
            : null;
        const arr =
          obj.messages ??
          obj.items ??
          (Array.isArray(dataField) ? dataField : undefined) ??
          nested?.data ??
          nested?.messages ??
          nested?.items ??
          [];
        if (Array.isArray(arr)) items = arr as Array<Record<string, unknown>>;
      }
    }

    for (const msg of items) {
      const normalized = normalizeAgentMailMessage(msg, st.email || 'agent-mail');
      if (!normalized) continue;
      const enq = db.enqueueEvent(normalized);
      if (enq.inserted) added++;
    }
    db.recordConnectorSuccess('agent-mail');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.recordConnectorFailure('agent-mail', msg);
    log.warn('Agent Mail poll failed', { error: msg });
  }

  return added;
}

/**
 * Real-time push listener powered by `agently-cli message +watch` (NDJSON streaming).
 * Eliminates polling latency and API quota overhead, automatically reconnecting
 * with exponential backoff after laptop sleep or transient network drops.
 */
export class AgentMailWatcher {
  private proc: ChildProcess | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private backoffMs = 3_000;
  private accountEmail = 'agent-mail';

  constructor(
    private readonly db: AgentDatabase,
    private readonly onNewEvents: () => void
  ) {}

  isActive(): boolean {
    return !this.stopped && this.proc !== null && !this.proc.killed;
  }

  async start(): Promise<void> {
    this.stopped = false;
    const st = await getAgentMailStatus();
    if (!st.connected) {
      log.info('Agent Mail not connected, skipping +watch startup');
      this.stopped = true;
      return;
    }
    this.accountEmail = st.email || 'agent-mail';
    this.spawnWatcher();
  }

  private spawnWatcher() {
    if (this.stopped) return;
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
      this.proc = null;
    }

    const bin = resolveAgentlyBin();
    const proc = spawn(bin, ['message', '+watch'], {
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    log.info(`QQ Agent Mail real-time push watcher started (${this.accountEmail})`);

    let buffer = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const msgObj =
            parsed.message && typeof parsed.message === 'object'
              ? (parsed.message as Record<string, unknown>)
              : parsed;
          const normalized = normalizeAgentMailMessage(msgObj, this.accountEmail);
          if (!normalized) continue;

          const enq = this.db.enqueueEvent(normalized);
          this.db.recordConnectorSuccess('agent-mail');
          this.backoffMs = 3_000;
          if (enq.inserted) {
            log.info(`QQ Agent Mail +watch pushed new email: "${normalized.title}" from ${normalized.sender}`);
            this.onNewEvents();
          }
        } catch (err) {
          log.warn('Failed to parse +watch NDJSON line', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-400);
    });

    proc.on('error', (err) => {
      log.warn('QQ Agent Mail +watch process error', { error: err.message });
      this.db.recordConnectorFailure('agent-mail', err.message);
    });

    proc.on('exit', (code, signal) => {
      if (this.proc === proc) this.proc = null;
      if (this.stopped) return;

      const reason = `agently-cli message +watch exited (code=${code}, signal=${signal})${stderrTail ? ': ' + stderrTail.trim() : ''}`;
      log.warn(`${reason}; reconnecting in ${Math.round(this.backoffMs / 1000)}s`);
      this.db.recordConnectorFailure('agent-mail', reason);

      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.start();
      }, delay);
    });
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
      this.proc = null;
      log.info('QQ Agent Mail real-time push watcher stopped');
    }
  }
}

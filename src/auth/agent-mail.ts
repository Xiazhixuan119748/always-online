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
      const id = String(msg.message_id ?? msg.id ?? msg.msg_id ?? msg.messageId ?? '');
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
      const snippet = String(msg.snippet ?? msg.body ?? msg.preview ?? subject);
      const rawDate = msg.created_at ?? msg.date;
      const date = typeof rawDate === 'string' ? rawDate : new Date().toISOString();
      if (!id) continue;

      const enq = db.enqueueEvent({
        idempotencyKey: `agent-mail:${id}`,
        sourceType: 'email',
        sourceId: st.email || 'agent-mail',
        title: subject,
        content: snippet.slice(0, 3000),
        sender,
        occurredAt: date,
      });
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

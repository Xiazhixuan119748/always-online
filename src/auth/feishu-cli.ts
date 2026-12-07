import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createLogger } from '../utils/logger.js';

const log = createLogger('feishu-cli-auth');

let activeProc: ChildProcess | null = null;
let cliState: 'idle' | 'pending' | 'connected' | 'error' = 'idle';
let lastError: string | null = null;

function hasLarkCliConfig(): boolean {
  const candidates = [
    path.join(os.homedir(), '.lark-cli', 'config.json'),
    path.join(os.homedir(), '.config', 'lark-cli', 'config.json'),
    path.join(os.homedir(), '.larksuite', 'cli', 'config.json'),
  ];
  return candidates.some((p) => {
    if (!fs.existsSync(p)) return false;
    try {
      return fs.readFileSync(p, 'utf-8').trim().length > 10;
    } catch {
      return false;
    }
  });
}

export function getFeishuCliStatus(): {
  status: 'idle' | 'pending' | 'connected' | 'error';
  connected: boolean;
  error: string | null;
} {
  if (cliState === 'connected' || (cliState !== 'pending' && hasLarkCliConfig())) {
    return { status: 'connected', connected: true, error: null };
  }
  return { status: cliState, connected: false, error: lastError };
}

/**
 * Triggers Feishu official `@larksuite/cli` one-click CLI app creation/selection flow
 * (`lark-cli config init --new`), capturing the official Feishu Open Platform URL
 * and tracking process completion so the UI can auto-close once authorized.
 */
export async function startFeishuCliQuickCreate(): Promise<{ authUrl: string }> {
  if (activeProc && !activeProc.killed) {
    activeProc.kill();
    activeProc = null;
  }
  cliState = 'pending';
  lastError = null;

  return new Promise((resolve, reject) => {
    const proc = spawn('npx', ['-y', '@larksuite/cli', 'config', 'init', '--new'], {
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeProc = proc;

    let settled = false;
    let combined = '';

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        cliState = 'error';
        lastError = '拉起飞书 CLI 授权链接超时';
        reject(new Error('拉起飞书 CLI 授权链接超时，请确认本机网络可访问 npm 与 open.feishu.cn'));
      }
    }, 25_000);

    const inspectChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      combined += text;
      const match = combined.match(
        /https:\/\/(?:open|accounts)\.(?:feishu|larkoffice)\.(?:cn|com)[^\s"'<>]+/
      );
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        log.info('Captured Feishu CLI quick-create URL');
        resolve({ authUrl: match[0] });
      }
    };

    proc.stdout.on('data', inspectChunk);
    proc.stderr.on('data', inspectChunk);

    proc.on('error', (err) => {
      cliState = 'error';
      lastError = err.message;
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });

    proc.on('exit', (code) => {
      if (activeProc === proc) activeProc = null;
      if (code === 0 || hasLarkCliConfig()) {
        cliState = 'connected';
        lastError = null;
        log.info('Feishu CLI authorization completed successfully');
      } else {
        cliState = 'error';
        lastError = `lark-cli 退出 (code=${code})`;
        log.warn('Feishu CLI exited with error', { code });
      }
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`lark-cli 退出 (code=${code}): ${combined.slice(-300)}`));
      }
    });
  });
}

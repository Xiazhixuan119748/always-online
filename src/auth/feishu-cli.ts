import { spawn, type ChildProcess } from 'node:child_process';
import { createLogger } from '../utils/logger.js';

const log = createLogger('feishu-cli-auth');

let activeProc: ChildProcess | null = null;

/**
 * Triggers Feishu official `@larksuite/cli` one-click CLI app creation/selection flow
 * (`lark-cli config init --new`), capturing the official Feishu Open Platform URL
 * (e.g. `https://open.feishu.cn/page/cli?user_code=...`) so the browser can jump straight to it.
 */
export async function startFeishuCliQuickCreate(): Promise<{ authUrl: string }> {
  if (activeProc && !activeProc.killed) {
    activeProc.kill();
    activeProc = null;
  }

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
        reject(new Error('拉起飞书 CLI 授权链接超时，请确认本机网络可访问 npm 与 open.feishu.cn'));
      }
    }, 25_000);

    const inspectChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      combined += text;
      const match = combined.match(/https:\/\/(?:open|accounts)\.(?:feishu|larkoffice)\.(?:cn|com)[^\s"'<>]+/);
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
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });

    proc.on('exit', (code) => {
      if (activeProc === proc) activeProc = null;
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`lark-cli 退出 (code=${code}): ${combined.slice(-300)}`));
      }
    });
  });
}

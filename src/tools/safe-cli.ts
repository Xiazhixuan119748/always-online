import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { resolveAgentlyBin } from '../auth/agent-mail.js';

const execFileAsync = promisify(execFile);

export type AllowedCliTool = 'douyin-open-cli' | 'lark-cli' | 'agently-cli';

const WRITE_KEYWORDS = new Set([
  'publish',
  'post',
  'send',
  'create',
  'delete',
  'del',
  'remove',
  'rm',
  'trash',
  'forward',
  'update',
  'edit',
  'reply',
  'comment',
  'logout',
  'revoke',
  'write',
  'set',
  'upload',
  'add',
  'modify',
]);

export interface SafeCliClassification {
  allowed: boolean;
  isWrite: boolean;
  reason: string;
}

/**
 * Classifies a CLI invocation against strict binary allowlist and read/write policy.
 * - Only `douyin-open-cli` and `lark-cli` are permitted.
 * - Read-only commands execute in `auto` mode.
 * - Mutating/write commands MUST go through Deferred Tool Call approval.
 */
export function classifyCliCommand(tool: string, args: string[]): SafeCliClassification {
  if (tool !== 'douyin-open-cli' && tool !== 'lark-cli' && tool !== 'agently-cli') {
    return {
      allowed: false,
      isWrite: true,
      reason: `工具 "${tool}" 不在安全白名单中（仅允许 douyin-open-cli / lark-cli / agently-cli）`,
    };
  }

  for (const arg of args) {
    if (/[;&|`$<>]/.test(arg)) {
      return {
        allowed: false,
        isWrite: true,
        reason: `参数包含不允许的 Shell 控制字符: ${arg}`,
      };
    }
  }

  const normalized = args.map((a) => a.toLowerCase().trim().replace(/^\+/, ''));

  // Help/usage inspection flags (e.g. `lark-cli docs +create --help`) are strictly read-only
  if (normalized.includes('--help') || normalized.includes('-h') || normalized[0] === 'help') {
    return {
      allowed: true,
      isWrite: false,
      reason: '只读帮助查询命令（--help / -h），自动放行',
    };
  }

  const hitWrite = normalized.find((token) =>
    WRITE_KEYWORDS.has(token) ||
    token.startsWith('--delete') ||
    token.startsWith('--force') ||
    token.startsWith('--publish')
  );

  if (hitWrite) {
    return {
      allowed: true,
      isWrite: true,
      reason: `检测到写入/变更操作 "${hitWrite}"，需用户审批后执行`,
    };
  }

  return {
    allowed: true,
    isWrite: false,
    reason: '只读查询命令，自动放行',
  };
}

export async function executeAllowedCli(
  tool: AllowedCliTool,
  args: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  let command: string;
  let finalArgs: string[];

  if (tool === 'douyin-open-cli') {
    const localBin = path.join(os.homedir(), '.local', 'bin', 'douyin-open-cli');
    if (!fs.existsSync(localBin)) {
      throw new Error('本机尚未安装 ~/.local/bin/douyin-open-cli');
    }
    command = localBin;
    finalArgs = args;
  } else if (tool === 'agently-cli') {
    command = resolveAgentlyBin();
    finalArgs = args;
  } else {
    // lark-cli via npx (or global binary if installed)
    command = 'npx';
    finalArgs = ['-y', '@larksuite/cli', ...args];
  }

  try {
    const { stdout, stderr } = await execFileAsync(command, finalArgs, {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1' },
    });

    // If user already approved an `agently-cli` write command via our Deferred Approval card
    // and agently-cli returns a two-step `confirmation_token`, automatically complete it.
    if (
      tool === 'agently-cli' &&
      !args.includes('--confirmation-token') &&
      !args.includes('--confirmed')
    ) {
      try {
        const parsed = JSON.parse(stdout.trim()) as {
          ok?: boolean;
          data?: { confirmation_required?: boolean; confirmation_token?: string };
        };
        const token = parsed?.data?.confirmation_token;
        if (parsed?.data?.confirmation_required && token) {
          const second = await execFileAsync(
            command,
            [...finalArgs, '--confirmation-token', token],
            {
              timeout: 20_000,
              maxBuffer: 1024 * 1024,
              env: { ...process.env, NO_COLOR: '1' },
            }
          );
          return {
            stdout: second.stdout.trim().slice(0, 6000),
            stderr: second.stderr.trim().slice(0, 2000),
            exitCode: 0,
          };
        }
      } catch {
        // non-JSON stdout; return original output
      }
    }

    return {
      stdout: stdout.trim().slice(0, 6000),
      stderr: stderr.trim().slice(0, 2000),
      exitCode: 0,
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: String(e.stdout ?? '').trim().slice(0, 4000),
      stderr: String(e.stderr ?? e.message ?? 'CLI execution failed').trim().slice(0, 2000),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

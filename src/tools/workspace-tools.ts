import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_WORKSPACE_DIR = path.resolve(process.cwd(), 'workspace');

export function getWorkspaceDir(): string {
  const dir = process.env.WORKSPACE_DIR
    ? path.resolve(process.env.WORKSPACE_DIR)
    : DEFAULT_WORKSPACE_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Strictly confine file paths inside workspaceDir using path.relative()
 * (immune to ../ traversal and sibling prefix-collision attacks).
 */
export function resolveWorkspacePath(workspaceDir: string, relPath = ''): string {
  const root = path.resolve(workspaceDir);
  const cleaned = relPath.replace(/^\/+/, '');
  const full = path.resolve(root, cleaned);
  const relative = path.relative(root, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`路径越界：仅允许访问工作区目录内的文件 (${relPath})`);
  }
  return full;
}

export function listWorkspaceFiles(workspaceDir: string, subDir = ''): string[] {
  const start = resolveWorkspacePath(workspaceDir, subDir);
  if (!fs.existsSync(start)) return [];
  const results: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || results.length >= 100) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(workspaceDir, full);
      if (entry.isDirectory()) {
        results.push(`${rel}/`);
        walk(full, depth + 1);
      } else {
        results.push(rel);
      }
    }
  };
  walk(start, 0);
  return results.sort();
}

export function readWorkspaceFile(workspaceDir: string, relPath: string): string {
  const full = resolveWorkspacePath(workspaceDir, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`工作区文件不存在：${relPath}`);
  }
  const stat = fs.statSync(full);
  if (stat.isDirectory()) {
    throw new Error(`目标路径是目录，请使用 workspace_list 查看：${relPath}`);
  }
  const raw = fs.readFileSync(full, 'utf-8');
  return raw.length > 16_000 ? `${raw.slice(0, 16_000)}\n\n...[已截断，总长 ${raw.length} 字符]` : raw;
}

export function writeWorkspaceFile(
  workspaceDir: string,
  relPath: string,
  content: string
): { path: string; bytes: number } {
  const full = resolveWorkspacePath(workspaceDir, relPath);
  const dir = path.dirname(full);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(full, content, 'utf-8');
  return { path: path.relative(workspaceDir, full), bytes: Buffer.byteLength(content, 'utf-8') };
}

const HARD_BLOCKED_SHELL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+\/(?:\s|$|\*)/i, reason: '禁止根目录递归删除' },
  { pattern: /\b(?:sudo|su|mkfs|fdisk|shutdown|reboot|halt|poweroff)\b/i, reason: '禁止提权或系统级破坏命令' },
  { pattern: /\bdd\s+if=/i, reason: '禁止底层磁盘写入命令 dd' },
  { pattern: /:\(\)\s*\{/, reason: '检测到 Fork 炸弹模式' },
  { pattern: /(?:^|[\s/'"])\.env(?:\b|$)/i, reason: '禁止通过 Shell 读取 .env 密钥文件' },
  { pattern: /~\/\.ssh|\/etc\/shadow|\/etc\/passwd|id_rsa/i, reason: '禁止访问敏感系统凭证路径' },
];

export interface ShellPolicyCheck {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

/**
 * Policy gate for general shell/script execution inside workspace/:
 * - Catastrophic & secret-exfiltration patterns are hard-blocked.
 * - All other commands require explicit HITL approval before running.
 */
export function classifyShellCommand(command: string): ShellPolicyCheck {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, requiresApproval: true, reason: '命令不能为空' };
  }
  for (const rule of HARD_BLOCKED_SHELL_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, requiresApproval: true, reason: `安全策略拦截：${rule.reason}` };
    }
  }
  return {
    allowed: true,
    requiresApproval: true,
    reason: '通用 Shell/脚本执行需用户审批后在隔离工作区运行',
  };
}

/**
 * Build a sanitized environment for child shell processes so `.env` secrets
 * (API keys, tokens, passwords) are never exposed to arbitrary scripts.
 */
function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  const secretKeyPattern = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE)/i;
  for (const [k, v] of Object.entries(process.env)) {
    if (!secretKeyPattern.test(k)) {
      safe[k] = v;
    }
  }
  safe.NO_COLOR = '1';
  return safe;
}

export async function executeWorkspaceShell(
  workspaceDir: string,
  command: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const check = classifyShellCommand(command);
  if (!check.allowed) {
    throw new Error(check.reason);
  }
  if (!fs.existsSync(workspaceDir)) {
    fs.mkdirSync(workspaceDir, { recursive: true });
  }
  const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/zsh';
  const shellArgs = process.platform === 'win32' ? ['/c', command] : ['-lc', command];

  try {
    const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
      cwd: workspaceDir,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: buildSanitizedEnv(),
    });
    return {
      stdout: stdout.trim().slice(0, 8000),
      stderr: stderr.trim().slice(0, 3000),
      exitCode: 0,
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: String(e.stdout ?? '').trim().slice(0, 6000),
      stderr: String(e.stderr ?? e.message ?? 'Shell execution failed').trim().slice(0, 3000),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Zero-API-key web search via Bing RSS feed.
 * Pure read-only tool, auto-allowed.
 */
export async function searchWeb(query: string, limit = 6): Promise<WebSearchResult[]> {
  const q = query.trim();
  if (!q) return [];
  const safeLimit = Math.max(1, Math.min(10, Math.floor(limit)));
  const url = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}`;

  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; AlwaysOnlineAgent/1.0)',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Web search HTTP ${res.status}`);
  }

  const xml = await res.text();
  const items: WebSearchResult[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(xml)) !== null && items.length < safeLimit) {
    const block = match[1];
    const title = decodeXmlEntities(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const link = decodeXmlEntities(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '');
    const desc = decodeXmlEntities(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? '');
    if (title && link) {
      items.push({ title, url: link, snippet: desc.slice(0, 260) });
    }
  }
  return items;
}

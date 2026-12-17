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
  /** True when the command is provably read-only and confined to the workspace: runs with no popup. */
  autoApprove?: boolean;
  reason: string;
}

/**
 * Commands that can only read files / print text / make directories. Deliberately excludes anything that
 * can execute other programs or reach the network: sed (`e`), awk (`system`), find (`-exec`), xargs,
 * env, curl/wget, python, node, sh, tee, cp/mv/rm ...
 */
const SAFE_READONLY_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'sort', 'uniq', 'cut', 'tr',
  'echo', 'pwd', 'date', 'diff', 'nl', 'tac', 'basename', 'dirname', 'mkdir',
]);

type ShellToken = { kind: 'word'; value: string } | { kind: 'op'; value: string };

/**
 * Tiny shell tokenizer that understands ONLY plain words, quotes, pipes, && || ; and > >>.
 * Anything that could expand or execute (variables, command substitution, subshells, here-docs,
 * input redirection, backslashes, background jobs, newlines) makes it return null => not auto-approvable.
 */
function tokenizeSimpleShell(command: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let word = '';
  let hasWord = false;
  let quote: '"' | "'" | null = null;

  const flush = () => {
    if (hasWord) tokens.push({ kind: 'word', value: word });
    word = '';
    hasWord = false;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\n' || ch === '\r' || ch === '\0' || ch === '\\') return null;

    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && (ch === '$' || ch === '`')) return null;
      word += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
      continue;
    }
    if ('$`(){}<!#'.includes(ch)) return null;

    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }

    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '>>') {
      flush();
      tokens.push({ kind: 'op', value: two });
      i++;
      continue;
    }
    if (ch === '&') return null; // background job / fd duplication
    if (ch === '|' || ch === ';' || ch === '>') {
      flush();
      tokens.push({ kind: 'op', value: ch });
      continue;
    }

    word += ch;
    hasWord = true;
  }
  if (quote) return null; // unterminated quote
  flush();
  return tokens;
}

/** A path-ish argument must stay inside the (relative) workspace: no absolute, ~, .. or --opt=/abs forms. */
function isConfinedArg(arg: string): boolean {
  if (arg.startsWith('/') || arg.startsWith('~')) return false;
  if (arg.includes('..')) return false;
  if (/=[/~]/.test(arg)) return false;
  return true;
}

/**
 * Refuse auto-approval if the workspace contains any symlink (an approved script could have planted one
 * pointing at /app/data or a secret) or is too big to verify cheaply.
 */
function workspaceIsSymlinkFree(workspaceDir: string, maxEntries = 3000): boolean {
  if (!fs.existsSync(workspaceDir)) return true;
  let seen = 0;
  const stack = [workspaceDir];
  while (stack.length) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (++seen > maxEntries) return false;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return true;
}

/**
 * True only when EVERY part of the command is a whitelisted read-only utility working on relative
 * workspace paths. This is a whitelist parse, not a blacklist: when in doubt it returns false and the
 * command simply goes through the normal approval popup.
 */
export function isSafeReadOnlyShell(command: string, workspaceDir: string): boolean {
  const tokens = tokenizeSimpleShell(command.trim());
  if (!tokens || tokens.length === 0) return false;

  let expectCommand = true;
  let expectRedirectTarget = false;
  let current = '';

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (tok.value === '>' || tok.value === '>>') {
        if (expectCommand || expectRedirectTarget) return false;
        expectRedirectTarget = true;
      } else {
        // control operator (&& || ; |) must follow a complete command
        if (expectCommand || expectRedirectTarget) return false;
        expectCommand = true;
      }
      continue;
    }

    const word = tok.value;
    if (expectRedirectTarget) {
      if (!word || word.startsWith('-') || !isConfinedArg(word)) return false;
      expectRedirectTarget = false;
      continue;
    }
    if (expectCommand) {
      if (!SAFE_READONLY_COMMANDS.has(word)) return false;
      current = word;
      expectCommand = false;
      continue;
    }

    // argument of `current`
    if (!isConfinedArg(word)) return false;
    if (/compress-program|--to-file|--files0-from=/.test(word)) return false;
    if (current === 'date' && !/^(\+.*|-u|--utc)$/.test(word)) return false;
  }

  if (expectCommand || expectRedirectTarget) return false; // dangling operator
  return workspaceIsSymlinkFree(workspaceDir);
}

/**
 * Policy gate for general shell/script execution inside workspace/ (3 tiers):
 * 1. Catastrophic & secret-exfiltration patterns are hard-blocked.
 * 2. Provably read-only workspace commands run immediately (no popup) when `workspaceDir` is given.
 * 3. Everything else (scripts, network, writes beyond the workspace) needs explicit user approval.
 */
export function classifyShellCommand(
  command: string,
  opts?: { workspaceDir?: string }
): ShellPolicyCheck {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, requiresApproval: true, reason: '命令不能为空' };
  }
  for (const rule of HARD_BLOCKED_SHELL_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, requiresApproval: true, reason: `安全策略拦截：${rule.reason}` };
    }
  }
  if (opts?.workspaceDir && isSafeReadOnlyShell(trimmed, opts.workspaceDir)) {
    return {
      allowed: true,
      requiresApproval: false,
      autoApprove: true,
      reason: '只读命令，仅限隔离工作区，自动执行',
    };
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

/** Pick a shell that actually exists on this host (Alpine containers have /bin/sh only). */
export function resolveShellBinary(exists: (p: string) => boolean = fs.existsSync): string {
  if (process.platform === 'win32') return 'cmd.exe';
  for (const candidate of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (exists(candidate)) return candidate;
  }
  return '/bin/sh';
}

/** Turn a bare non-zero exit into something the agent (and the user) can act on. */
function explainShellFailure(command: string, stderr: string, exitCode: number): string {
  if (stderr.trim()) return stderr;
  const m = command.match(/(?:^|[;&|]\s*)(python3?|pip3?|curl|wget|git|ffmpeg)\b/);
  return m
    ? `命令失败（exitCode=${exitCode}），且没有任何输出。很可能是运行环境里没有安装 ${m[1]}（容器为精简镜像，只预装了 node）。请改用 node 脚本，或让用户在镜像中安装。`
    : `命令失败（exitCode=${exitCode}），且没有任何输出。`;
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
  const shellBin = resolveShellBinary();
  // `-l` (login shell) is a zsh/bash nicety; plain POSIX sh/busybox only needs -c
  const shellArgs = process.platform === 'win32' ? ['/c', command] : [shellBin.endsWith('/sh') ? '-c' : '-lc', command];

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
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const rawErr = String(e.stderr ?? '').trim() || (typeof e.code === 'string' ? String(e.message ?? '') : '');
    return {
      stdout: String(e.stdout ?? '').trim().slice(0, 6000),
      stderr: explainShellFailure(command, rawErr, exitCode).slice(0, 3000),
      exitCode,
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

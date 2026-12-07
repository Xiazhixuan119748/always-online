import fs from 'node:fs';
import path from 'node:path';

/**
 * Decoupled, human-readable file-based Memory store (inspired by Claude Code Auto-Memory).
 * Keeps sessions ephemeral while persisting preferences, soul, and topic notes on disk.
 */
export class MemoryStore {
  constructor(private readonly memoryDir: string) {
    if (!fs.existsSync(memoryDir)) {
      fs.mkdirSync(memoryDir, { recursive: true });
    }
    const topicsDir = path.join(memoryDir, 'TOPICS');
    if (!fs.existsSync(topicsDir)) {
      fs.mkdirSync(topicsDir, { recursive: true });
    }
  }

  private resolveSafe(relPath: string): string {
    const normalized = relPath.replace(/^\/+/, '');
    const full = path.resolve(this.memoryDir, normalized);
    if (!full.startsWith(path.resolve(this.memoryDir))) {
      throw new Error(`Invalid memory path outside memoryDir: ${relPath}`);
    }
    return full;
  }

  readFile(relPath: string): string | null {
    const full = this.resolveSafe(relPath);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, 'utf-8');
  }

  writeFile(relPath: string, content: string, mode: 'overwrite' | 'append' = 'overwrite'): string {
    const full = this.resolveSafe(relPath);
    const dir = path.dirname(full);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (mode === 'append' && fs.existsSync(full)) {
      fs.appendFileSync(full, `\n${content.trim()}\n`, 'utf-8');
    } else {
      fs.writeFileSync(full, content, 'utf-8');
    }
    return relPath;
  }

  listFiles(subDir = ''): string[] {
    const start = this.resolveSafe(subDir);
    if (!fs.existsSync(start)) return [];
    const results: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.md')) {
          results.push(path.relative(this.memoryDir, full));
        }
      }
    };
    walk(start);
    return results.sort();
  }

  getCoreContext(): string {
    const soul = this.readFile('SOUL.md') ?? '';
    const profile = this.readFile('PROFILE.md') ?? '';
    const allFiles = this.listFiles();
    const topicFiles = allFiles.filter((f) => f !== 'SOUL.md' && f !== 'PROFILE.md');

    return [
      soul.trim(),
      '',
      profile.trim(),
      '',
      topicFiles.length > 0
        ? `## 可按需读取的主题记忆文件\n${topicFiles.map((f) => `- ${f}`).join('\n')}`
        : '## 主题记忆文件\n（暂无，可使用 write_memory 在 TOPICS/ 下创建）',
    ]
      .join('\n')
      .trim();
  }
}

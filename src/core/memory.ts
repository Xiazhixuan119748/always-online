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

  private normalizeRelPath(relPath: string): string {
    return relPath
      .trim()
      .replace(/^(\.\/|\/)+/, '')
      .replace(/^(memory\/)+/i, '');
  }

  private resolveSafe(relPath: string): string {
    const normalized = this.normalizeRelPath(relPath);
    const root = path.resolve(this.memoryDir);
    const full = path.resolve(root, normalized);
    const relative = path.relative(root, full);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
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
    const normalized = this.normalizeRelPath(relPath);
    const full = this.resolveSafe(normalized);
    const dir = path.dirname(full);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (mode === 'append' && fs.existsSync(full)) {
      fs.appendFileSync(full, `\n${content.trim()}\n`, 'utf-8');
    } else {
      fs.writeFileSync(full, content, 'utf-8');
    }
    return normalized;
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

  /**
   * Full-text keyword search across all persisted Markdown memory files.
   * Solves implicit cross-file recall when the query keyword is in file body rather than filename.
   */
  searchMemory(
    query: string,
    limit = 5
  ): Array<{ path: string; score: number; snippet: string }> {
    const cleaned = query.trim().toLowerCase();
    if (!cleaned) return [];
    const terms = cleaned.split(/\s+/).filter(Boolean);
    const files = this.listFiles();
    const hits: Array<{ path: string; score: number; snippet: string }> = [];

    for (const relPath of files) {
      const content = this.readFile(relPath);
      if (!content) continue;
      const lowerPath = relPath.toLowerCase();
      const lowerContent = content.toLowerCase();

      let score = 0;
      if (lowerPath.includes(cleaned)) score += 10;
      if (lowerContent.includes(cleaned)) score += 8;

      for (const term of terms) {
        if (lowerPath.includes(term)) score += 3;
        if (lowerContent.includes(term)) score += 2;
      }

      if (score > 0) {
        const idx = lowerContent.indexOf(cleaned);
        const termIdx = idx >= 0 ? idx : lowerContent.indexOf(terms[0] ?? '');
        const start = Math.max(0, termIdx - 60);
        const end = Math.min(content.length, (termIdx >= 0 ? termIdx : 0) + 140);
        const snippet = content.slice(start, end).replace(/\s+/g, ' ').trim();
        hits.push({ path: relPath, score, snippet });
      }
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

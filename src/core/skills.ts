import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export interface SkillMeta {
  name: string;
  description: string;
  filePath: string;
}

/**
 * Progressive Agent Skills (SKILL.md) loader aligned with anthropics/skills.
 * Only lightweight metadata (name + description) is injected into system prompts;
 * full instructions are loaded on demand via the `load_skill` tool.
 */
export class SkillRegistry {
  private skills = new Map<string, SkillMeta>();

  constructor(private readonly skillsDir: string) {
    this.reload();
  }

  reload() {
    this.skills.clear();
    if (!fs.existsSync(this.skillsDir)) return;

    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(this.skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;

      const raw = fs.readFileSync(skillFile, 'utf-8');
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      let name = entry.name;
      let description = '';
      if (match) {
        try {
          const parsed = YAML.parse(match[1]) as { name?: string; description?: string };
          if (parsed?.name) name = parsed.name;
          if (parsed?.description) description = parsed.description;
        } catch {
          // ignore malformed frontmatter
        }
      }
      this.skills.set(name, { name, description, filePath: skillFile });
    }
  }

  list(): SkillMeta[] {
    return Array.from(this.skills.values());
  }

  loadSkillContent(name: string): string | null {
    const meta = this.skills.get(name);
    if (!meta || !fs.existsSync(meta.filePath)) return null;
    return fs.readFileSync(meta.filePath, 'utf-8');
  }

  getIndexPrompt(): string {
    const list = this.list();
    if (list.length === 0) return '';
    return [
      '## 可用 Agent Skills（按需调用 load_skill 读取完整规范）',
      ...list.map((s) => `- **${s.name}**: ${s.description}`),
    ].join('\n');
  }
}

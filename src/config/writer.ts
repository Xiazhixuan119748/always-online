import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { loadConfig, type AppConfig } from './index.js';

export interface ConnectionsView {
  feishu: {
    configured: boolean;
    appId: string;
    hasSecret: boolean;
    defaultChatId: string;
  };
  telegram: {
    configured: boolean;
    hasToken: boolean;
    chatId: string;
  };
  imap: {
    enabled: boolean;
    host: string;
    port: number;
    user: string;
    hasPass: boolean;
    intervalMinutes: number;
  };
  rss: {
    enabled: boolean;
    intervalMinutes: number;
    feeds: Array<{ id: string; name: string; url: string }>;
  };
  github: {
    enabled: boolean;
    hasToken: boolean;
    watchReleases: string[];
  };
  calendar: {
    enabled: boolean;
    feeds: Array<{ id: string; name: string; icsUrl: string; remindBeforeMinutes: number }>;
  };
  ingest: {
    port: number;
    token: string;
  };
}

export interface ConnectionsUpdate {
  composioApiKey?: string;
  kuaidi100Key?: string;
  smartModel?: string;
  feishu?: { appId?: string; appSecret?: string; defaultChatId?: string };
  oauthClients?: {
    googleClientId?: string;
    googleClientSecret?: string;
    githubClientId?: string;
    githubClientSecret?: string;
    microsoftClientId?: string;
    microsoftClientSecret?: string;
  };
  telegram?: { botToken?: string; chatId?: string };
  imap?: { enabled?: boolean; host?: string; port?: number; user?: string; pass?: string };
  rss?: { enabled?: boolean; feeds?: Array<{ id: string; name: string; url: string }> };
  github?: { enabled?: boolean; token?: string; watchReleases?: string[] };
  calendar?: {
    enabled?: boolean;
    feeds?: Array<{ id: string; name: string; icsUrl: string; remindBeforeMinutes?: number }>;
  };
}

export function getConnectionsView(cwd = process.cwd()): ConnectionsView {
  const cfg: AppConfig = loadConfig(cwd);
  return {
    feishu: {
      configured: Boolean(cfg.env.FEISHU_APP_ID && cfg.env.FEISHU_APP_SECRET),
      appId: cfg.env.FEISHU_APP_ID ?? '',
      hasSecret: Boolean(cfg.env.FEISHU_APP_SECRET),
      defaultChatId: cfg.env.FEISHU_DEFAULT_CHAT_ID ?? '',
    },
    telegram: {
      configured: Boolean(cfg.env.TELEGRAM_BOT_TOKEN),
      hasToken: Boolean(cfg.env.TELEGRAM_BOT_TOKEN),
      chatId: cfg.env.TELEGRAM_CHAT_ID ?? '',
    },
    imap: {
      enabled: cfg.sources.connectors.imap.enabled,
      host: cfg.env.IMAP_HOST ?? '',
      port: cfg.env.IMAP_PORT,
      user: cfg.env.IMAP_USER ?? '',
      hasPass: Boolean(cfg.env.IMAP_PASS),
      intervalMinutes: cfg.sources.connectors.imap.intervalMinutes,
    },
    rss: {
      enabled: cfg.sources.connectors.rss.enabled,
      intervalMinutes: cfg.sources.connectors.rss.intervalMinutes,
      feeds: cfg.sources.connectors.rss.feeds,
    },
    github: {
      enabled: cfg.sources.connectors.github.enabled,
      hasToken: Boolean(cfg.env.GITHUB_TOKEN),
      watchReleases: cfg.sources.connectors.github.watchReleases,
    },
    calendar: {
      enabled: cfg.sources.connectors.calendar.enabled,
      feeds: cfg.sources.connectors.calendar.feeds,
    },
    ingest: {
      port: cfg.env.INGEST_PORT,
      token: cfg.env.INGEST_TOKEN,
    },
  };
}

function updateEnvFile(envPath: string, updates: Record<string, string>) {
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const remaining = new Map(Object.entries(updates));

  const nextLines = lines.map((line) => {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && remaining.has(m[1])) {
      const val = remaining.get(m[1])!;
      remaining.delete(m[1]);
      return `${m[1]}=${val}`;
    }
    return line;
  });

  for (const [k, v] of remaining.entries()) {
    nextLines.push(`${k}=${v}`);
  }

  fs.writeFileSync(envPath, nextLines.join('\n').replace(/\n*$/, '\n'), 'utf-8');
  for (const [k, v] of Object.entries(updates)) {
    process.env[k] = v;
  }
}

export function saveConnectionsUpdate(update: ConnectionsUpdate, cwd = process.cwd()) {
  const envPath = path.resolve(cwd, '.env');
  const envUpdates: Record<string, string> = {};

  if (update.composioApiKey) {
    envUpdates.COMPOSIO_API_KEY = update.composioApiKey.trim();
  }
  if (update.kuaidi100Key) {
    envUpdates.KUAIDI100_KEY = update.kuaidi100Key.trim();
  }
  if (update.smartModel) {
    envUpdates.LLM_SMART_MODEL = update.smartModel.trim();
  }
  if (update.feishu) {
    if (update.feishu.appId !== undefined) envUpdates.FEISHU_APP_ID = update.feishu.appId.trim();
    if (update.feishu.appSecret) envUpdates.FEISHU_APP_SECRET = update.feishu.appSecret.trim();
    if (update.feishu.defaultChatId !== undefined) {
      envUpdates.FEISHU_DEFAULT_CHAT_ID = update.feishu.defaultChatId.trim();
    }
  }
  if (update.telegram) {
    if (update.telegram.botToken) envUpdates.TELEGRAM_BOT_TOKEN = update.telegram.botToken.trim();
    if (update.telegram.chatId !== undefined) {
      envUpdates.TELEGRAM_CHAT_ID = update.telegram.chatId.trim();
    }
  }
  if (update.imap) {
    if (update.imap.host !== undefined) envUpdates.IMAP_HOST = update.imap.host.trim();
    if (update.imap.port !== undefined) envUpdates.IMAP_PORT = String(update.imap.port);
    if (update.imap.user !== undefined) envUpdates.IMAP_USER = update.imap.user.trim();
    if (update.imap.pass) envUpdates.IMAP_PASS = update.imap.pass.trim();
  }
  if (update.github?.token) {
    envUpdates.GITHUB_TOKEN = update.github.token.trim();
  }
  if (update.oauthClients) {
    const oc = update.oauthClients;
    if (oc.googleClientId !== undefined) envUpdates.GOOGLE_CLIENT_ID = oc.googleClientId.trim();
    if (oc.googleClientSecret) envUpdates.GOOGLE_CLIENT_SECRET = oc.googleClientSecret.trim();
    if (oc.githubClientId !== undefined) envUpdates.GITHUB_CLIENT_ID = oc.githubClientId.trim();
    if (oc.githubClientSecret) envUpdates.GITHUB_CLIENT_SECRET = oc.githubClientSecret.trim();
    if (oc.microsoftClientId !== undefined) envUpdates.MICROSOFT_CLIENT_ID = oc.microsoftClientId.trim();
    if (oc.microsoftClientSecret) envUpdates.MICROSOFT_CLIENT_SECRET = oc.microsoftClientSecret.trim();
  }

  if (Object.keys(envUpdates).length > 0) {
    updateEnvFile(envPath, envUpdates);
  }

  // Update config/sources.yaml
  const cfg = loadConfig(cwd);
  const yamlPath = cfg.env.CONFIG_PATH;
  const rawYaml = fs.existsSync(yamlPath)
    ? (YAML.parse(fs.readFileSync(yamlPath, 'utf-8')) as Record<string, unknown>) ?? {}
    : {};
  const connectors = (rawYaml.connectors as Record<string, Record<string, unknown>>) ?? {};
  rawYaml.connectors = connectors;

  if (update.imap?.enabled !== undefined) {
    connectors.imap = { ...(connectors.imap ?? {}), enabled: update.imap.enabled };
  }
  if (update.rss) {
    connectors.rss = {
      ...(connectors.rss ?? {}),
      ...(update.rss.enabled !== undefined ? { enabled: update.rss.enabled } : {}),
      ...(update.rss.feeds !== undefined ? { feeds: update.rss.feeds } : {}),
    };
  }
  if (update.github) {
    connectors.github = {
      ...(connectors.github ?? {}),
      ...(update.github.enabled !== undefined ? { enabled: update.github.enabled } : {}),
      ...(update.github.watchReleases !== undefined
        ? { watchReleases: update.github.watchReleases }
        : {}),
    };
  }
  if (update.calendar) {
    connectors.calendar = {
      ...(connectors.calendar ?? {}),
      ...(update.calendar.enabled !== undefined ? { enabled: update.calendar.enabled } : {}),
      ...(update.calendar.feeds !== undefined
        ? {
            feeds: update.calendar.feeds.map((f) => ({
              ...f,
              remindBeforeMinutes: f.remindBeforeMinutes ?? 30,
            })),
          }
        : {}),
    };
  }

  fs.writeFileSync(yamlPath, YAML.stringify(rawYaml), 'utf-8');
}

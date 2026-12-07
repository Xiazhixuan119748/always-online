import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import YAML from 'yaml';
import { z } from 'zod';

dotenv.config();

const EnvSchema = z.object({
  LLM_PROVIDER: z
    .enum(['anthropic', 'openai', 'google', 'deepseek', 'openrouter'])
    .default('anthropic'),
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  LLM_FAST_MODEL: z.string().default('claude-3-5-haiku-latest'),
  LLM_SMART_MODEL: z.string().default('claude-sonnet-4-20250514'),

  FEISHU_APP_ID: z.string().optional(),
  FEISHU_APP_SECRET: z.string().optional(),
  FEISHU_DEFAULT_CHAT_ID: z.string().optional(),

  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),

  INGEST_PORT: z.coerce.number().int().positive().default(3789),
  INGEST_HOST: z.string().default('0.0.0.0'),
  INGEST_TOKEN: z.string().default('dev-local-token'),

  GITHUB_TOKEN: z.string().optional(),
  COMPOSIO_API_KEY: z.string().optional(),
  COMPOSIO_USER_ID: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_CLIENT_ID: z.string().optional(),
  MICROSOFT_CLIENT_SECRET: z.string().optional(),
  IMAP_HOST: z.string().optional(),
  IMAP_PORT: z.coerce.number().int().positive().default(993),
  IMAP_USER: z.string().optional(),
  IMAP_PASS: z.string().optional(),

  DATA_DIR: z.string().default('./data'),
  MEMORY_DIR: z.string().default('./memory'),
  SKILLS_DIR: z.string().default('./skills'),
  CONFIG_PATH: z.string().default('./config/sources.yaml'),
  TZ: z.string().default('Asia/Shanghai'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

const SourcesConfigSchema = z.object({
  quietHours: z
    .object({
      enabled: z.boolean().default(true),
      start: z.string().default('23:00'),
      end: z.string().default('08:00'),
      timezone: z.string().default('Asia/Shanghai'),
    })
    .default({}),
  digests: z
    .record(
      z.object({
        enabled: z.boolean().default(false),
        cron: z.string(),
        title: z.string(),
      })
    )
    .default({}),
  connectors: z
    .object({
      rss: z
        .object({
          enabled: z.boolean().default(false),
          intervalMinutes: z.number().int().positive().default(30),
          feeds: z
            .array(
              z.object({
                id: z.string(),
                name: z.string(),
                url: z.string().url(),
              })
            )
            .default([]),
        })
        .default({}),
      github: z
        .object({
          enabled: z.boolean().default(false),
          intervalMinutes: z.number().int().positive().default(60),
          watchReleases: z.array(z.string()).default([]),
          watchNotifications: z.boolean().default(false),
        })
        .default({}),
      imap: z
        .object({
          enabled: z.boolean().default(false),
          intervalMinutes: z.number().int().positive().default(15),
          mailbox: z.string().default('INBOX'),
          maxFetch: z.number().int().positive().default(20),
        })
        .default({}),
      calendar: z
        .object({
          enabled: z.boolean().default(false),
          intervalMinutes: z.number().int().positive().default(10),
          feeds: z
            .array(
              z.object({
                id: z.string(),
                name: z.string(),
                icsUrl: z.string().url(),
                remindBeforeMinutes: z.number().int().positive().default(30),
              })
            )
            .default([]),
        })
        .default({}),
    })
    .default({}),
  mcpServers: z
    .array(
      z.object({
        name: z.string(),
        command: z.string(),
        args: z.array(z.string()).default([]),
        env: z.record(z.string()).optional(),
      })
    )
    .default([]),
});

export type EnvConfig = z.infer<typeof EnvSchema>;
export type SourcesConfig = z.infer<typeof SourcesConfigSchema>;

export interface AppConfig {
  env: EnvConfig;
  sources: SourcesConfig;
}

export function loadConfig(cwd = process.cwd()): AppConfig {
  const env = EnvSchema.parse(process.env);
  const resolvedConfigPath = path.resolve(cwd, env.CONFIG_PATH);

  let rawSources: unknown = {};
  if (fs.existsSync(resolvedConfigPath)) {
    const content = fs.readFileSync(resolvedConfigPath, 'utf-8');
    rawSources = YAML.parse(content) ?? {};
  }

  const sources = SourcesConfigSchema.parse(rawSources);

  return {
    env: {
      ...env,
      DATA_DIR: path.resolve(cwd, env.DATA_DIR),
      MEMORY_DIR: path.resolve(cwd, env.MEMORY_DIR),
      SKILLS_DIR: path.resolve(cwd, env.SKILLS_DIR),
      CONFIG_PATH: resolvedConfigPath,
    },
    sources,
  };
}

import type { AgentDatabase } from '../db/index.js';

export interface RuntimeSettings {
  autoReplyEnabled: boolean;
  autoReplyWhitelist: string;
  contextHighWatermarkTokens: number;
  contextLowWatermarkTokens: number;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  maxEventRetries: number;
}

const SETTINGS_CONFIG_ID = 'runtime-settings';

function isValidHHMM(v: unknown): v is string {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim());
}

export function getDefaultRuntimeSettings(): RuntimeSettings {
  const high = Math.max(4000, Number(process.env.CONTEXT_HIGH_WATERMARK_TOKENS || 48000));
  const low = Math.min(
    Math.floor(high * 0.6),
    Math.max(1000, Number(process.env.CONTEXT_LOW_WATERMARK_TOKENS || 16000))
  );
  return {
    autoReplyEnabled: (process.env.AGENT_MAIL_AUTO_REPLY_ENABLED ?? 'true').toLowerCase() !== 'false',
    autoReplyWhitelist: (process.env.AGENT_MAIL_AUTO_REPLY_WHITELIST ?? '').trim(),
    contextHighWatermarkTokens: high,
    contextLowWatermarkTokens: low,
    quietHoursEnabled: true,
    quietHoursStart: '23:00',
    quietHoursEnd: '08:00',
    maxEventRetries: Math.max(1, Math.min(10, Number(process.env.MAX_EVENT_RETRIES || 3))),
  };
}

export function syncSettingsToEnv(settings: RuntimeSettings) {
  process.env.AGENT_MAIL_AUTO_REPLY_ENABLED = settings.autoReplyEnabled ? 'true' : 'false';
  process.env.AGENT_MAIL_AUTO_REPLY_WHITELIST = settings.autoReplyWhitelist;
  process.env.CONTEXT_HIGH_WATERMARK_TOKENS = String(settings.contextHighWatermarkTokens);
  process.env.CONTEXT_LOW_WATERMARK_TOKENS = String(settings.contextLowWatermarkTokens);
  process.env.MAX_EVENT_RETRIES = String(settings.maxEventRetries);
}

export function loadRuntimeSettings(db: AgentDatabase): RuntimeSettings {
  const defaults = getDefaultRuntimeSettings();
  const row = db.listConnectorConfigs().find((r) => r.id === SETTINGS_CONFIG_ID);
  if (!row) return defaults;

  try {
    const parsed = JSON.parse(row.config_json) as Partial<RuntimeSettings>;
    const high = Math.max(
      4000,
      Math.min(200000, Math.floor(Number(parsed.contextHighWatermarkTokens ?? defaults.contextHighWatermarkTokens)))
    );
    const low = Math.min(
      Math.floor(high * 0.75),
      Math.max(1000, Math.floor(Number(parsed.contextLowWatermarkTokens ?? defaults.contextLowWatermarkTokens)))
    );
    const merged: RuntimeSettings = {
      autoReplyEnabled:
        typeof parsed.autoReplyEnabled === 'boolean'
          ? parsed.autoReplyEnabled
          : defaults.autoReplyEnabled,
      autoReplyWhitelist:
        typeof parsed.autoReplyWhitelist === 'string'
          ? parsed.autoReplyWhitelist.trim()
          : defaults.autoReplyWhitelist,
      contextHighWatermarkTokens: high,
      contextLowWatermarkTokens: low,
      quietHoursEnabled:
        typeof parsed.quietHoursEnabled === 'boolean'
          ? parsed.quietHoursEnabled
          : defaults.quietHoursEnabled,
      quietHoursStart: isValidHHMM(parsed.quietHoursStart)
        ? parsed.quietHoursStart.trim()
        : defaults.quietHoursStart,
      quietHoursEnd: isValidHHMM(parsed.quietHoursEnd)
        ? parsed.quietHoursEnd.trim()
        : defaults.quietHoursEnd,
      maxEventRetries: Math.max(
        1,
        Math.min(10, Math.floor(Number(parsed.maxEventRetries ?? defaults.maxEventRetries)))
      ),
    };
    return merged;
  } catch {
    return defaults;
  }
}

export function saveRuntimeSettings(
  db: AgentDatabase,
  patch: Partial<RuntimeSettings>
): RuntimeSettings {
  const current = loadRuntimeSettings(db);
  const high = Math.max(
    4000,
    Math.min(
      200000,
      Math.floor(Number(patch.contextHighWatermarkTokens ?? current.contextHighWatermarkTokens))
    )
  );
  const low = Math.min(
    Math.floor(high * 0.75),
    Math.max(
      1000,
      Math.floor(Number(patch.contextLowWatermarkTokens ?? current.contextLowWatermarkTokens))
    )
  );

  // Normalize newline/semicolon-separated emails into clean comma-separated list
  const rawWhitelist =
    typeof patch.autoReplyWhitelist === 'string'
      ? patch.autoReplyWhitelist
      : current.autoReplyWhitelist;
  const normalizedWhitelist = rawWhitelist
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');

  const next: RuntimeSettings = {
    autoReplyEnabled:
      typeof patch.autoReplyEnabled === 'boolean'
        ? patch.autoReplyEnabled
        : current.autoReplyEnabled,
    autoReplyWhitelist: normalizedWhitelist,
    contextHighWatermarkTokens: high,
    contextLowWatermarkTokens: low,
    quietHoursEnabled:
      typeof patch.quietHoursEnabled === 'boolean'
        ? patch.quietHoursEnabled
        : current.quietHoursEnabled,
    quietHoursStart: isValidHHMM(patch.quietHoursStart)
      ? patch.quietHoursStart.trim()
      : current.quietHoursStart,
    quietHoursEnd: isValidHHMM(patch.quietHoursEnd)
      ? patch.quietHoursEnd.trim()
      : current.quietHoursEnd,
    maxEventRetries: Math.max(
      1,
      Math.min(10, Math.floor(Number(patch.maxEventRetries ?? current.maxEventRetries)))
    ),
  };

  db.upsertConnectorConfig(SETTINGS_CONFIG_ID, next as unknown as Record<string, unknown>);
  syncSettingsToEnv(next);
  return next;
}

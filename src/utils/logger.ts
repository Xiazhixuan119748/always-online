export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const configuredLevel = (process.env.LOG_LEVEL as LogLevel) || 'info';
const minRank = LEVEL_RANK[configuredLevel] ?? LEVEL_RANK.info;

function format(level: LogLevel, scope: string, message: string, meta?: unknown): string {
  const ts = new Date().toISOString();
  const base = `[${ts}] [${level.toUpperCase()}] [${scope}] ${message}`;
  if (meta === undefined) return base;
  try {
    return `${base} ${typeof meta === 'string' ? meta : JSON.stringify(meta)}`;
  } catch {
    return `${base} [unserializable]`;
  }
}

export function createLogger(scope: string) {
  return {
    debug(msg: string, meta?: unknown) {
      if (LEVEL_RANK.debug >= minRank) console.debug(format('debug', scope, msg, meta));
    },
    info(msg: string, meta?: unknown) {
      if (LEVEL_RANK.info >= minRank) console.log(format('info', scope, msg, meta));
    },
    warn(msg: string, meta?: unknown) {
      if (LEVEL_RANK.warn >= minRank) console.warn(format('warn', scope, msg, meta));
    },
    error(msg: string, meta?: unknown) {
      if (LEVEL_RANK.error >= minRank) console.error(format('error', scope, msg, meta));
    },
  };
}

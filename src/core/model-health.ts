/**
 * Classify an LLM call failure so the agent can tell "the model is down / out of quota" (worth a broadcast
 * alert, once per outage) from "a tool or my own code failed" (not a model problem, never broadcast).
 */
export type ModelErrorKind = 'quota' | 'auth' | 'rate_limit' | 'timeout' | 'upstream' | 'other';

export interface ModelErrorInfo {
  kind: ModelErrorKind;
  label: string;
  hint: string;
  /** Minimum gap between two alerts of this kind for the same model. */
  cooldownMs: number;
}

const HOUR = 60 * 60 * 1000;

const INFO: Record<ModelErrorKind, Omit<ModelErrorInfo, 'kind'>> = {
  quota: {
    label: '额度用完或欠费',
    hint: '请在网页顶栏切换到其他模型，或到模型平台充值',
    cooldownMs: 6 * HOUR,
  },
  auth: {
    label: 'API Key 无效或无权限',
    hint: '请检查模型密钥配置是否过期、被停用',
    cooldownMs: 6 * HOUR,
  },
  rate_limit: {
    label: '触发限流',
    hint: '通常几分钟内会自动恢复，也可以在顶栏切换其他模型',
    cooldownMs: HOUR,
  },
  timeout: {
    label: '网络超时或连接失败',
    hint: '多半是网络或模型服务暂时不可达，恢复后会自动继续',
    cooldownMs: HOUR,
  },
  upstream: {
    label: '模型服务端故障',
    hint: '对方服务异常，恢复后会自动继续；也可以在顶栏切换其他模型',
    cooldownMs: HOUR,
  },
  other: { label: '处理出错', hint: '', cooldownMs: 0 },
};

function info(kind: ModelErrorKind): ModelErrorInfo {
  return { kind, ...INFO[kind] };
}

type ErrLike = { name?: string; message?: string; statusCode?: number; status?: number; lastError?: unknown };

export function classifyModelError(err: unknown): ModelErrorInfo {
  // AI SDK wraps repeated failures; the real cause is `lastError`
  const e = ((err as ErrLike)?.lastError ?? err) as ErrLike;
  const name = String(e?.name ?? '');
  const msg = (e instanceof Error ? e.message : String(e?.message ?? e ?? '')).toLowerCase();

  // A tool that failed (fetch_url timeout, shell error...) says nothing about the model's health
  if (/toolexecution|invalidtoolargument|nosuchtool/i.test(name) || /error executing tool/.test(msg)) {
    return info('other');
  }

  const status = Number(e?.statusCode ?? e?.status ?? 0) || 0;

  if (/quota|insufficient|exhausted|arrears|欠费|余额|billing|credit balance|payment required/.test(msg) || status === 402) {
    return info('quota');
  }
  if (status === 401 || status === 403 || /unauthorized|invalid[^a-z]*api[^a-z]*key|incorrect api key|authentication|forbidden|permission denied/.test(msg)) {
    return info('auth');
  }
  if (status === 429 || /rate.?limit|too many requests/.test(msg)) return info('rate_limit');
  if (status >= 500 || /bad gateway|service unavailable|temporarily unavailable|overloaded|internal.?error|no capacity|capacity/.test(msg)) {
    return info('upstream');
  }
  if (/timeout|timed out|aborted|etimedout|econnreset|econnrefused|enotfound|eai_again|fetch failed|socket hang up|network/.test(msg)) {
    return info('timeout');
  }
  return info('other');
}

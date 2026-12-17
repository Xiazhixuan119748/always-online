/**
 * Zero-Token topic relatedness heuristic.
 *
 * Used to decide whether a new proactive event (RSS, email, timer, ...) belongs to an existing
 * auto-created conversation or deserves a brand-new one. Deliberately pure keyword overlap:
 * no LLM call, so a sleeping agent stays at 0 Token.
 */

const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'not', 'you', 'your', 'has', 'have',
  'but', 'can', 'will', 'its', 'our', 'out', 'how', 'why', 'what', 'who', 'new', 'http', 'https', 'www', 'com',
]);

const ZH_STOP = new Set([
  '我们', '你们', '他们', '可以', '这个', '那个', '一个', '已经', '进行', '通过', '以及', '如果', '因为', '所以',
  '但是', '或者', '需要', '没有', '还是', '什么', '怎么', '时候', '用户', '提醒', '主动', '处理', '事件', '标题',
  '内容', '来源', '链接', '优先', '信息', '相关',
]);

/** Extract a bag of topic tokens: Latin words (>=3 chars) and CJK character bigrams. */
export function extractTopicTokens(text: string): Set<string> {
  const lower = (text || '').toLowerCase();
  const tokens = new Set<string>();

  for (const word of lower.match(/[a-z][a-z0-9.+#_-]{2,}/g) ?? []) {
    if (!EN_STOP.has(word)) tokens.add(word);
  }
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) {
      const bigram = run.slice(i, i + 2);
      if (!ZH_STOP.has(bigram)) tokens.add(bigram);
    }
  }
  // Numbers that look like identifiers (tracking numbers, pickup codes, ticket ids) are strong topic signals
  for (const num of lower.match(/\d{4,}/g) ?? []) tokens.add(num);

  return tokens;
}

export interface TopicOverlap {
  shared: number;
  /** shared / min(|a|, |b|) — robust when one side is much longer than the other */
  score: number;
}

export function topicOverlap(a: Set<string>, b: Set<string>): TopicOverlap {
  if (a.size === 0 || b.size === 0) return { shared: 0, score: 0 };
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const t of small) if (large.has(t)) shared++;
  return { shared, score: shared / small.size };
}

/** Two pieces of text are "the same conversation topic" when they share enough distinctive tokens. */
export function isTopicRelated(textA: string, textB: string): boolean {
  const { shared, score } = topicOverlap(extractTopicTokens(textA), extractTopicTokens(textB));
  return shared >= 3 && score >= 0.25;
}

/** Strip leading emoji / bracketed tags (【测试】 [P0] (Re)) / punctuation so a title starts with real words. */
export function cleanSessionTitle(raw: string, fallback = '新事件'): string {
  let s = (raw || '').trim();
  // Drop whole leading bracket groups, repeatedly: "🚨 [P0] 【紧急】 xxx" -> "xxx"
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(/^[^\p{L}\p{N}\[\u3010(（]+/u, '')
      .replace(/^(?:\[[^\]]{0,16}\]|【[^】]{0,16}】|\([^)]{0,16}\)|（[^）]{0,16}）)\s*/u, '');
    if (next === s) break;
    s = next;
  }
  const cleaned = s
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 24);
}

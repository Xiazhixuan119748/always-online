/**
 * Claude-style Agent loop governance:
 * 1. Task-profiled step budgets (chat vs digest vs autonomous deep-read/research).
 * 2. Doom-loop detector that trips when a model repeats the exact same tool+args call.
 */

export type RunProfile = 'chat' | 'digest' | 'autonomous';

export interface StepBudget {
  profile: RunProfile;
  maxSteps: number;
  label: string;
}

export function resolveStepBudget(opts: {
  sourceType?: string;
  autonomousMode?: boolean;
  isDigest?: boolean;
}): StepBudget {
  if (opts.isDigest || opts.sourceType === 'digest' || opts.sourceType === 'timer_digest') {
    return { profile: 'digest', maxSteps: 12, label: '定时简报' };
  }
  if (
    opts.autonomousMode ||
    opts.sourceType === 'approved_tool_result' ||
    opts.sourceType === 'rss' ||
    opts.sourceType === 'github'
  ) {
    return { profile: 'autonomous', maxSteps: 18, label: '深度调研/后台自主任务' };
  }
  return { profile: 'chat', maxSteps: 10, label: '实时问答' };
}

/**
 * Detects repetitive "doom loops" where the model invokes the exact same tool
 * with identical arguments repeatedly without making progress.
 */
export class DoomLoopGuard {
  private readonly counts = new Map<string, number>();

  constructor(private readonly maxIdenticalCalls = 3) {}

  record(toolName: string, args: unknown): { tripped: boolean; count: number; signature: string } {
    const signature = `${toolName}:${stableStringify(args)}`;
    const count = (this.counts.get(signature) ?? 0) + 1;
    this.counts.set(signature, count);
    return { tripped: count >= this.maxIdenticalCalls, count, signature };
  }
}

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const keys = Object.keys(val as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((val as Record<string, unknown>)[k])}`).join(',')}}`;
}

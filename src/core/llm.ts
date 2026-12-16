import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import type { LanguageModelV1 } from 'ai';
import type { EnvConfig } from '../config/index.js';

export type ModelTier = 'fast' | 'smart';

export class ModelRouter {
  private smartModelOverride: string | null = null;
  private fastModelOverride: string | null = null;

  constructor(private readonly env: EnvConfig) {}

  setSmartModel(model: string) {
    this.smartModelOverride = model.trim();
    process.env.LLM_SMART_MODEL = this.smartModelOverride;
  }

  setFastModel(model: string) {
    this.fastModelOverride = model.trim();
    process.env.LLM_FAST_MODEL = this.fastModelOverride;
  }

  isConfigured(): boolean {
    switch (this.env.LLM_PROVIDER) {
      case 'anthropic':
        return Boolean(this.env.ANTHROPIC_API_KEY);
      case 'openai':
        return Boolean(this.env.OPENAI_API_KEY);
      case 'google':
        return Boolean(this.env.GOOGLE_GENERATIVE_AI_API_KEY);
      case 'deepseek':
        return Boolean(this.env.DEEPSEEK_API_KEY);
      case 'openrouter':
        return Boolean(this.env.OPENROUTER_API_KEY);
      default:
        return false;
    }
  }

  getModelName(tier: ModelTier): string {
    if (tier === 'fast') return this.fastModelOverride || this.env.LLM_FAST_MODEL;
    return this.smartModelOverride || this.env.LLM_SMART_MODEL;
  }

  getFallbackModelName(failedModel: string): string | null {
    if (this.env.LLM_PROVIDER !== 'openai' || !this.env.OPENAI_BASE_URL) return null;
    const candidates = ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'];
    const next = candidates.find((m) => m !== failedModel);
    return next ?? null;
  }

  getModelByName(modelName: string): LanguageModelV1 {
    switch (this.env.LLM_PROVIDER) {
      case 'anthropic': {
        const provider = createAnthropic({ apiKey: this.env.ANTHROPIC_API_KEY });
        return provider(modelName);
      }
      case 'google': {
        const provider = createGoogleGenerativeAI({
          apiKey: this.env.GOOGLE_GENERATIVE_AI_API_KEY,
        });
        return provider(modelName);
      }
      case 'deepseek': {
        const provider = createOpenAI({
          apiKey: this.env.DEEPSEEK_API_KEY,
          baseURL: this.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1',
          compatibility: 'compatible',
        });
        return provider.chat(modelName);
      }
      case 'openrouter': {
        const provider = createOpenAI({
          apiKey: this.env.OPENROUTER_API_KEY,
          baseURL: this.env.OPENAI_BASE_URL || 'https://openrouter.ai/api/v1',
          compatibility: 'compatible',
        });
        return provider.chat(modelName);
      }
      case 'openai':
      default: {
        const provider = createOpenAI({
          apiKey: this.env.OPENAI_API_KEY,
          baseURL: this.env.OPENAI_BASE_URL || undefined,
          compatibility: this.env.OPENAI_BASE_URL ? 'compatible' : 'strict',
        });
        return provider.chat(modelName);
      }
    }
  }

  getModel(tier: ModelTier): LanguageModelV1 {
    return this.getModelByName(this.getModelName(tier));
  }
}

export function isTransientUpstreamError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /bad gateway|502|503|504|temporarily unavailable|rate limit|overloaded/i.test(msg);
}

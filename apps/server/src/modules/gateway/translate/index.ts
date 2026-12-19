import { anthropicTranslator } from './anthropic.ts';
import { googleTranslator } from './google.ts';
import { openAiTranslator } from './openai.ts';
import type { ProviderFamily } from '../types.ts';
import type { Translator } from './base.ts';

export * from './base.ts';
export { openAiTranslator, normalizeUsage } from './openai.ts';
export { anthropicTranslator } from './anthropic.ts';
export { googleTranslator } from './google.ts';

const REGISTRY: Record<ProviderFamily, Translator> = {
  openai: openAiTranslator,
  anthropic: anthropicTranslator,
  google: googleTranslator,
  // DashScope 的 compatible-mode 与 OpenAI 完全一致，直接复用
  dashscope: openAiTranslator,
};

export function translatorFor(family: ProviderFamily): Translator {
  return REGISTRY[family] ?? openAiTranslator;
}
import { z } from 'zod';
import { appError } from '../../http/errors.ts';

const ScopeRef = {
  projectId: z.string().trim().min(1).max(128).nullish(),
  connectionId: z.string().trim().min(1).max(128).nullish(),
};
export const MemorySearch = z.object({
  query: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(10).optional(),
  ...ScopeRef,
}).strict();
export const MemorySave = z.object({
  content: z.string().trim().min(1).max(4000),
  ...ScopeRef,
}).strict();
export const MemoryDestination = z.enum(['team', 'common', 'personal']);

export function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const input = schema.safeParse(value);
  if (!input.success) throw appError('VALIDATION_ERROR', '请检查输入参数', input.error.issues);
  return input.data;
}

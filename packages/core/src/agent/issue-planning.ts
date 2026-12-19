import { z } from 'zod';

export * from './issue-planning-model.ts';

const field = z.string().trim().min(1).max(8000);
export const IssuePlanSchema = z.object({
  size: z.enum(['local', 'single', 'module', 'flow', 'domain', 'product']),
  issues: z.array(z.object({
    title: field.max(500), development: field, tests: field, acceptance: field,
    candidate: z.number().int().positive().optional(), reason: z.string().trim().max(300).optional(),
    milestone: z.string().trim().max(120).default(''),
    dependsOn: z.array(z.number().int().min(1).max(15)).max(15).default([]),
  })).min(1).max(15),
});

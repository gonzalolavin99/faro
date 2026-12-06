import { z } from 'zod';
import { LIMITS } from './limits.js';

/**
 * Event schema v1.
 *
 * Validation rejects only *structurally* invalid events. Fields that can be safely shortened
 * (messages, stacks, breadcrumbs, tags…) are accepted at any length and then truncated by
 * `normalizeEvent()`, so a slightly-too-big error report is never lost.
 */

export const LEVELS = ['fatal', 'error', 'warning', 'info'] as const;
export const PLATFORMS = ['node', 'browser'] as const;
export const BREADCRUMB_CATEGORIES = ['navigation', 'click', 'console', 'http', 'custom'] as const;

const shortString = z.string().max(LIMITS.maxShortString);

export const levelSchema = z.enum(LEVELS);

export const frameSchema = z.object({
  file: z.string().max(LIMITS.maxUrlLength).optional(),
  function: z
    .string()
    .max(LIMITS.maxShortString * 5)
    .optional(),
  line: z.number().int().nonnegative().optional(),
  column: z.number().int().nonnegative().optional(),
  inApp: z.boolean().optional(),
  module: shortString.optional(),
});
export type Frame = z.output<typeof frameSchema>;

export interface ExceptionInfo {
  type: string;
  message: string;
  stack: Frame[];
  rawStack?: string | undefined;
  cause?: ExceptionInfo | undefined;
}

export const exceptionSchema: z.ZodType<ExceptionInfo> = z.lazy(() =>
  z.object({
    type: shortString.min(1),
    message: z.string(),
    stack: z.array(frameSchema),
    rawStack: z.string().optional(),
    cause: exceptionSchema.optional(),
  }),
);

const breadcrumbDataValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const breadcrumbSchema = z.object({
  timestamp: z.iso.datetime({ offset: true }),
  category: z.enum(BREADCRUMB_CATEGORIES),
  level: levelSchema.optional(),
  message: z.string().optional(),
  data: z.record(z.string().max(LIMITS.maxTagKeyLength * 2), breadcrumbDataValue).optional(),
});
export type Breadcrumb = z.output<typeof breadcrumbSchema>;

const nameVersion = z.object({ name: shortString.optional(), version: shortString.optional() });

export const contextSchema = z.object({
  runtime: nameVersion.optional(),
  os: nameVersion.optional(),
  browser: nameVersion.optional(),
  url: z.string().max(LIMITS.maxUrlLength).optional(),
  route: shortString.optional(),
});

export const eventSchema = z
  .object({
    v: z.literal(1),
    eventId: z.uuid(),
    timestamp: z.iso.datetime({ offset: true }),
    platform: z.enum(PLATFORMS),
    level: levelSchema,
    release: shortString.min(1).optional(),
    environment: shortString.min(1).optional(),
    exception: exceptionSchema.optional(),
    message: z.string().optional(),
    fingerprint: z
      .array(z.string().min(1).max(LIMITS.maxFingerprintPartLength))
      .min(1)
      .max(LIMITS.maxFingerprintParts)
      .optional(),
    breadcrumbs: z.array(breadcrumbSchema).optional(),
    context: contextSchema.optional(),
    user: z.object({ id: shortString.optional() }).optional(),
    tags: z.record(z.string(), z.string()).optional(),
    extra: z.record(z.string(), z.unknown()).optional(),
    sdk: z.object({ name: shortString.min(1), version: shortString.min(1) }),
  })
  .refine((e) => (e.exception === undefined) !== (e.message === undefined), {
    error: 'exactly one of `exception` or `message` is required',
    path: ['exception'],
  });

export type FaroEvent = z.output<typeof eventSchema>;
export type Level = (typeof LEVELS)[number];
export type Platform = (typeof PLATFORMS)[number];

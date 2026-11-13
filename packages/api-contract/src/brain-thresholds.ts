import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

const timestamp = Zod3DatetimeOffset;

const finite = z.number().finite();

/** One brain threshold as the user sees it. */
export const BrainThreshold = z.object({
  /** Threshold name: 1 to 40 ASCII letters. */
  name: z.string().min(1),
  value: finite,
  /** Lowest value the brain may tune the threshold to. */
  floor: finite,
  /** Highest value the brain may tune the threshold to. */
  ceiling: finite,
  /** True when the brain no longer tunes the threshold. */
  locked: z.boolean(),
  default_value: finite,
  /** Why the threshold has its current value. */
  reason: z.string(),
  /** RFC 3339 timestamp of the last change; null when the threshold still has its default. */
  updated_at: timestamp.nullable(),
});
/** Inferred type of {@link BrainThreshold}. */
export type BrainThreshold = z.infer<typeof BrainThreshold>;

/** Response of `GET /v1/me/brain/thresholds`. */
export const BrainThresholdList = z.object({ thresholds: z.array(BrainThreshold) });
/** Inferred type of {@link BrainThresholdList}. */
export type BrainThresholdList = z.infer<typeof BrainThresholdList>;

/** Body of `POST /v1/me/brain/thresholds/:name/lock`; without `value` the current value is locked. */
export const BrainThresholdLockRequest = z.object({ value: finite.optional() }).strict();
/** Inferred type of {@link BrainThresholdLockRequest}. */
export type BrainThresholdLockRequest = z.infer<typeof BrainThresholdLockRequest>;

/** One change to a threshold. */
export const BrainThresholdChange = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  old_value: finite,
  new_value: finite,
  reason: z.string(),
  /** What made the change: `tuned`, `locked` or `unlocked`. */
  kind: z.string(),
  /** RFC 3339 timestamp. */
  at: timestamp,
});
/** Inferred type of {@link BrainThresholdChange}. */
export type BrainThresholdChange = z.infer<typeof BrainThresholdChange>;

/** Response of `GET /v1/me/brain/thresholds/changes`, newest first. */
export const BrainThresholdChanges = z.object({ changes: z.array(BrainThresholdChange) });
/** Inferred type of {@link BrainThresholdChanges}. */
export type BrainThresholdChanges = z.infer<typeof BrainThresholdChanges>;

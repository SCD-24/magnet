import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

const timestamp = Zod3DatetimeOffset;

const finite = z.number().finite();

export const BrainThreshold = z.object({
  name: z.string().min(1),
  value: finite,
  floor: finite,
  ceiling: finite,
  locked: z.boolean(),
  default_value: finite,
  reason: z.string(),
  updated_at: timestamp.nullable(),
});
export type BrainThreshold = z.infer<typeof BrainThreshold>;

export const BrainThresholdList = z.object({ thresholds: z.array(BrainThreshold) });
export type BrainThresholdList = z.infer<typeof BrainThresholdList>;

export const BrainThresholdLockRequest = z.object({ value: finite.optional() }).strict();
export type BrainThresholdLockRequest = z.infer<typeof BrainThresholdLockRequest>;

export const BrainThresholdChange = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  old_value: finite,
  new_value: finite,
  reason: z.string(),
  kind: z.string(),
  at: timestamp,
});
export type BrainThresholdChange = z.infer<typeof BrainThresholdChange>;

export const BrainThresholdChanges = z.object({ changes: z.array(BrainThresholdChange) });
export type BrainThresholdChanges = z.infer<typeof BrainThresholdChanges>;
